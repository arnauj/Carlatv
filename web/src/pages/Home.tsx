import { useEffect, useState } from 'react'
import { api, cleanTitle, type Item } from '../api'
import type { GenreCount, HomeRow } from '../backend'
import { ActionSheet, ChannelCard, PosterCard, RankCard, Row, SkeletonRow } from '../components/Cards'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { go } from '../router'
import { getState, NO_FILTERS, store, useStore, type Progress, type SavedItem } from '../store'
import { episodeRequest, planSeries } from '../seriesPlan'

const EMPTY: SavedItem[] = []

const asItem = (s: SavedItem): Item => ({ id: s.id, kind: s.kind, name: s.name, icon: s.icon, ext: s.ext ?? null, rating: null, year: null, added: 0 })

export function Home({ visible }: { visible: boolean }) {
  const { pid, playlist, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const favorites = useStore((s) => s.favorites[pid] ?? EMPTY)
  const progressMap = useStore((s) => s.progress[pid])
  const watchedMap = useStore((s) => s.watched[pid])
  const hiddenMap = useStore((s) => s.hidden[pid])
  const [movies, setMovies] = useState<Item[]>([])
  const [series, setSeries] = useState<Item[]>([])
  const [extra, setExtra] = useState<HomeRow[] | null>(null)
  const [genreKind, setGenreKind] = useState<'movie' | 'series'>('movie')
  const [genres, setGenres] = useState<GenreCount[] | null>(null)
  useEffect(() => {
    if (!visible) return
    let off = false
    api
      .genres(pid, genreKind, undefined, lang || undefined)
      .then((g) => !off && setGenres(g))
      .catch(() => !off && setGenres([]))
    return () => {
      off = true
    }
  }, [visible, pid, genreKind, lang])
  const openGenre = (id: string) => {
    store.setCat(pid, genreKind, null)
    store.setFilters(genreKind, { ...NO_FILTERS, genres: [id] })
    go({ name: genreKind === 'movie' ? 'movies' : 'series' })
  }
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!visible) return
    Promise.allSettled([
      api.items(pid, 'movie', { sort: 'added', limit: 20, lang: lang || undefined }).then((p) => setMovies(p.items)),
      api.items(pid, 'series', { sort: 'added', limit: 20, lang: lang || undefined }).then((p) => setSeries(p.items)),
    ]).then(() => setLoading(false))
    // top 10 y novedades por plataforma: necesitan los catálogos completos
    api.home(pid, lang || undefined).then(setExtra, () => setExtra([]))
  }, [pid, lang, visible])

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
  const favVod = favorites.filter((f) => f.kind !== 'live')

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

      {genres && genres.length > 0 && (
        <section className="genre-strip">
          <div className="genre-head">
            <h2>Explorar por género</h2>
            <div className="seg">
              <button className={genreKind === 'movie' ? 'on' : ''} onClick={() => setGenreKind('movie')}>
                Películas
              </button>
              <button className={genreKind === 'series' ? 'on' : ''} onClick={() => setGenreKind('series')}>
                Series
              </button>
            </div>
          </div>
          <div className="chips">
            {genres.map((g) => (
              <button key={g.id} className="chip" onClick={() => openGenre(g.id)}>
                {g.label}
              </button>
            ))}
          </div>
        </section>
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
              <ChannelCard item={asItem(f)} onClick={() => openSaved(f)} />
            </div>
          ))}
        </Row>
      )}

      {favVod.length > 0 && (
        <Row title="Mi lista">
          {favVod.map((f) => (
            <PosterCard key={`${f.kind}${f.id}`} item={asItem(f)} onClick={() => openSaved(f)} />
          ))}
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
