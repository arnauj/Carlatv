import { useEffect, useState } from 'react'
import { api, cleanTitle, type Account, type Item } from '../api'
import { CATALOG_EVENT, type HomeRow } from '../backend'
import { ActionSheet, ChannelTile, ErrorBox, PosterCard, RankCard, Row, SkeletonRow } from '../components/Cards'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { go } from '../router'
import { getState, store, useStore, type Progress, type SavedItem } from '../store'
import { episodeRequest, planSeries } from '../seriesPlan'
import { checkFollows } from '../follows'
import { Reminders } from '../components/Reminders'

const EMPTY: SavedItem[] = []

const asItem = (s: SavedItem): Item => ({ id: s.id, kind: s.kind, name: s.name, icon: s.icon, ext: s.ext ?? null, rating: null, year: null, added: 0 })

/** Aviso cuando a la cuenta le queda una semana o menos. */
function expiryText(a: Account | null | undefined): string | null {
  if (!a?.exp_date) return null
  const end = a.exp_date * 1000
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0)
  if (end <= Date.now()) return 'Tu cuenta ha caducado'
  const days = Math.round((day(end) - day(Date.now())) / 86400000)
  if (days > 7) return null
  return days <= 0 ? 'Tu cuenta caduca hoy' : days === 1 ? 'Tu cuenta caduca mañana' : `Tu cuenta caduca en ${days} días`
}

const EXPIRY_KEY = 'carlatv:expiry'
function ExpiryNotice({ check }: { check: number }) {
  const { pid, account: first } = useApp()
  const [renewed, setRenewed] = useState<{ pid: string; account: Account } | null>(null)
  const [closed, setClosed] = useState(() => localStorage.getItem(EXPIRY_KEY))
  const account = renewed?.pid === pid ? renewed.account : first
  const text = expiryText(account)
  const warned = !!text

  // con el aviso puesto, al volver a la app miramos si ya se ha renovado
  useEffect(() => {
    if (!check || !warned) return
    let off = false
    api.account(pid).then((account) => !off && setRenewed({ pid, account }), () => {})
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, check])

  const id = `${pid}:${text}`
  if (!text || !account?.exp_date || closed === id) return null
  return (
    <div className="fresh-banner" role="status" style={{ cursor: 'default' }}>
      <Icon name="bell" size={20} />
      <span>
        <strong>{text}</strong>
        <span className="muted small">
          {new Date(account.exp_date * 1000).toLocaleString('es', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })} · Renuévala con tu proveedor
        </span>
      </span>
      <button
        className="icon-btn small"
        aria-label="Cerrar aviso"
        onClick={() => {
          localStorage.setItem(EXPIRY_KEY, id)
          setClosed(id)
        }}
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}

export function Home({ visible }: { visible: boolean }) {
  const { pid, playlist, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const favorites = useStore((s) => s.favorites[pid] ?? EMPTY)
  const progressMap = useStore((s) => s.progress[pid])
  const watchedMap = useStore((s) => s.watched[pid])
  const hiddenMap = useStore((s) => s.hidden[pid])
  const follows = useStore((s) => s.follows[pid])
  const [movies, setMovies] = useState<Item[]>([])
  const [series, setSeries] = useState<Item[]>([])
  const [extra, setExtra] = useState<HomeRow[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!visible) return
    // al cambiar de lista o idioma, las respuestas anteriores ya no valen
    let off = false
    Promise.allSettled([
      api.items(pid, 'movie', { sort: 'added', limit: 20, lang: lang || undefined }).then((p) => !off && setMovies(p.items)),
      api.items(pid, 'series', { sort: 'added', limit: 20, lang: lang || undefined }).then((p) => !off && setSeries(p.items)),
    ]).then((rs) => {
      if (off) return
      setLoading(false)
      const bad = rs.filter((r) => r.status === 'rejected')
      setError(bad.length === rs.length ? (bad[0].reason as Error).message : null)
    })
    // top 10 y novedades por plataforma: necesitan los catálogos completos
    api.home(pid, lang || undefined).then((r) => !off && setExtra(r), () => !off && setExtra([]))
    // series de «Mi lista»: ¿hay episodios nuevos?
    const t = setTimeout(() => checkFollows(pid), 4000)
    return () => {
      off = true
      clearTimeout(t)
    }
  }, [pid, lang, visible, attempt])

  // La app instalada no se recarga al volver a ella: refrescamos Inicio al
  // recuperarla y cuando termina de renovarse el catálogo en segundo plano.
  useEffect(() => {
    // viendo un vídeo no: cargaría el catálogo entero en memoria. Se hace al cerrarlo
    let pending = 0
    const reload = () => {
      clearInterval(pending)
      pending = 0
      if (!document.querySelector('.player')) return setAttempt((n) => n + 1)
      pending = window.setInterval(() => !document.querySelector('.player') && reload(), 2000)
    }
    const onShow = () => document.visibilityState === 'visible' && reload()
    const onCatalog = (e: Event) => (e as CustomEvent<string>).detail === pid && reload()
    document.addEventListener('visibilitychange', onShow)
    window.addEventListener(CATALOG_EVENT, onCatalog)
    return () => {
      clearInterval(pending)
      document.removeEventListener('visibilitychange', onShow)
      window.removeEventListener(CATALOG_EVENT, onCatalog)
    }
  }, [pid])

  const openItem = (m: Item) => go(m.kind === 'series' ? { name: 'show', id: m.id } : { name: 'movie', id: m.id })

  // «Continuar viendo»: una entrada por serie (lo último que se vio de ella)
  type Cont = { key: string; updated: number; item: Item; sub?: string; progress?: number; p?: Progress; series?: number }
  const conts = new Map<string, Cont>()
  for (const p of Object.values(progressMap ?? {})) {
    const key = p.series ? `s${p.series.id}` : `${p.kind}:${p.id}`
    if ((conts.get(key)?.updated ?? 0) >= p.updated) continue
    conts.set(key, {
      key,
      updated: p.updated,
      item: p.series ? { ...asItem(p), kind: 'series', id: p.series.id, name: p.series.name, icon: p.series.icon } : asItem(p),
      sub: p.series ? (p.sub?.match(/^T\d+ · E\d+/)?.[0] ?? 'Continuar') : undefined,
      progress: p.duration ? p.position / p.duration : undefined,
      p,
      series: p.series?.id,
    })
  }
  // series cuyo último episodio se terminó: seguir con el siguiente
  for (const w of Object.values(watchedMap ?? {})) {
    if (!w.series || !w.seriesName) continue
    const key = `s${w.series}`
    if ((conts.get(key)?.updated ?? 0) >= w.at) continue
    conts.set(key, {
      key,
      updated: w.at,
      item: { id: w.series, kind: 'series', name: w.seriesName, icon: w.seriesIcon ?? null, ext: null, rating: null, year: null, added: 0 },
      sub: 'Siguiente episodio',
      series: w.series,
    })
  }
  const continueList = [...conts.values()]
    .filter((c) => (hiddenMap?.[c.key] ?? 0) < c.updated)
    .sort((a, b) => b.updated - a.updated)
    .slice(0, 20)

  const [busy, setBusy] = useState<string | null>(null)
  const [menu, setMenu] = useState<Cont | null>(null)
  const openCont = async (c: Cont) => {
    if (!c.series) {
      const p = c.p!
      return play({ kind: p.kind, id: p.id, ext: p.ext || 'mp4', title: p.name, icon: p.icon, resume: p.position, duration: p.duration || null })
    }
    // directamente al episodio que toca
    setBusy(c.key)
    try {
      const info = await api.series(pid, c.series)
      const st = getState()
      const t = planSeries(info, c.series, st.progress[pid], st.watched[pid])
      if (t) play(episodeRequest(info, c.series, t.s, t.e, t.resume))
      else go({ name: 'show', id: c.series })
    } catch {
      go({ name: 'show', id: c.series })
    } finally {
      setBusy(null)
    }
  }

  const openSaved = (s: SavedItem) => {
    if (s.kind === 'live')
      play({
        kind: 'live',
        id: s.id,
        ext: 'm3u8',
        title: s.name,
        icon: s.icon,
        channels: favorites.filter((f) => f.kind === 'live').map((f) => ({ id: f.id, name: f.name, icon: f.icon })),
      })
    else if (s.kind === 'movie') go({ name: 'movie', id: s.id })
    else go({ name: 'show', id: s.id })
  }

  const favLive = favorites.filter((f) => f.kind === 'live')
  const freshOf = (f: SavedItem) => (f.kind === 'series' ? (follows?.[f.id]?.fresh ?? 0) : 0)
  // las series con episodios nuevos, primero
  const favVod = favorites
    .filter((f) => f.kind !== 'live')
    .map((f, i) => ({ f, i, n: freshOf(f), at: follows?.[f.id]?.freshAt ?? 0 }))
    .sort((a, b) => (b.n ? 1 : 0) - (a.n ? 1 : 0) || b.at - a.at || a.i - b.i)
    .map((x) => x.f)
  const fresh = favVod.filter((f) => freshOf(f) > 0)

  return (
    <div className="view" style={{ display: visible ? undefined : 'none' }}>
      <header className="page-head home-head">
        <div>
          <p className="muted small">Lista</p>
          <h1 className="with-icon">
            {playlist.name}
          </h1>
        </div>
        <button className="icon-btn glass" onClick={() => go({ name: 'settings' })} aria-label="Ajustes">
          <Icon name="settings" />
        </button>
      </header>

      <nav className="quick">
        <button onClick={() => go({ name: 'live' })}>
          <Icon name="tv" size={26} /> TV en vivo
        </button>
        <button onClick={() => go({ name: 'movies' })}>
          <Icon name="film" size={26} /> Películas
        </button>
        <button onClick={() => go({ name: 'series' })}>
          <Icon name="layers" size={26} /> Series
        </button>
      </nav>

      <ExpiryNotice check={attempt} />

      <Reminders />

      {fresh.length > 0 && (
        <button className="fresh-banner" onClick={() => go({ name: 'show', id: fresh[0].id })}>
          <Icon name="bell" size={20} />
          <span>
            <strong>{fresh.length === 1 ? 'Episodios nuevos' : `Episodios nuevos en ${fresh.length} series`}</strong>
            <span className="muted small">
              {fresh
                .slice(0, 3)
                .map((f) => `${cleanTitle(f.name).title} (${freshOf(f)})`)
                .join(' · ')}
              {fresh.length > 3 ? '…' : ''}
            </span>
          </span>
          <Icon name="chevronRight" size={18} />
        </button>
      )}

      {continueList.length > 0 && (
        <Row title="Continuar viendo">
          {continueList.map((c) => (
            <PosterCard
              key={c.key}
              item={c.item}
              sub={c.sub}
              progress={c.progress}
              busy={busy === c.key}
              onClick={() => openCont(c)}
              onMenu={() => setMenu(c)}
            />
          ))}
        </Row>
      )}

      {favLive.length > 0 && (
        <Row title="Canales favoritos">
          {favLive.map((f) => (
            <div className="row-channel" key={f.id}>
              <ChannelTile item={asItem(f)} onClick={() => openSaved(f)} />
            </div>
          ))}
        </Row>
      )}

      {favVod.length > 0 && (
        <Row title="Mi lista">
          {favVod.map((f) => {
            const n = freshOf(f)
            return (
              <PosterCard
                key={`${f.kind}${f.id}`}
                item={asItem(f)}
                sub={n ? `● ${n} ${n === 1 ? 'episodio nuevo' : 'episodios nuevos'}` : undefined}
                fresh={n > 0}
                onClick={() => openSaved(f)}
              />
            )
          })}
        </Row>
      )}

      {movies.length > 0 && (
        <Row
          title="Películas añadidas recientemente"
          action={
            <button className="link" onClick={() => { store.setSettings({ sortMovies: 'added' }); go({ name: 'movies' }) }}>
              Ver todo <Icon name="chevronRight" size={16} />
            </button>
          }
        >
          {movies.map((m) => (
            <PosterCard key={m.id} item={m} onClick={() => go({ name: 'movie', id: m.id })} />
          ))}
        </Row>
      )}

      {series.length > 0 && (
        <Row
          title="Series actualizadas"
          action={
            <button className="link" onClick={() => { store.setSettings({ sortSeries: 'added' }); go({ name: 'series' }) }}>
              Ver todo <Icon name="chevronRight" size={16} />
            </button>
          }
        >
          {series.map((m) => (
            <PosterCard key={m.id} item={m} onClick={() => go({ name: 'show', id: m.id })} />
          ))}
        </Row>
      )}

      {extra?.map((r) =>
        r.ranked ? (
          <Row key={r.key} title={r.title}>
            {r.items.map((m, i) => (
              <RankCard key={`${m.kind}${m.id}`} item={m} rank={i + 1} onClick={() => openItem(m)} />
            ))}
          </Row>
        ) : (
          <Row key={r.key} title={r.title}>
            {r.items.map((m) => (
              <PosterCard key={`${m.kind}${m.id}`} item={m} onClick={() => openItem(m)} />
            ))}
          </Row>
        ),
      )}

      {loading && movies.length === 0 && (
        <>
          <SkeletonRow title="Películas añadidas recientemente" />
          <SkeletonRow title="Series actualizadas" />
        </>
      )}
      {!loading && extra === null && <SkeletonRow />}
      {error && !movies.length && !series.length && (
        <ErrorBox
          message={error}
          onRetry={() => {
            setError(null)
            setLoading(true)
            setAttempt((n) => n + 1)
          }}
        />
      )}

      {menu && (
        <ActionSheet
          title={cleanTitle(menu.item.name).title}
          onClose={() => setMenu(null)}
          actions={[
            ...(menu.series ? [{ label: 'Ver ficha de la serie', onClick: () => go({ name: 'show', id: menu.series! }) }] : []),
            ...(menu.p && !menu.series ? [{ label: 'Ver ficha', onClick: () => go({ name: 'movie', id: menu.p!.id }) }] : []),
            ...(menu.p && !menu.series ? [{ label: 'Marcar como vista', onClick: () => store.setWatched(pid, menu.p!.kind, menu.p!.id, true) }] : []),
            { label: 'Quitar de Continuar viendo', danger: true, onClick: () => store.hideContinue(pid, menu.key) },
          ]}
        />
      )}

      {!lang && (
        <div className="hint">
          <Icon name="globe" size={20} />
          <p>
            Tu lista tiene contenido en muchos idiomas. En <a href="#/ajustes">Ajustes</a> puedes elegir uno (por
            ejemplo <b>ES</b>) para ver solo esas categorías.
          </p>
        </div>
      )}
    </div>
  )
}
