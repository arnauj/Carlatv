import { useEffect, useState } from 'react'
import { api, type Item } from '../api'
import type { HomeRow } from '../backend'
import { ChannelCard, PosterCard, RankCard, Row, Spinner } from '../components/Cards'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { go } from '../router'
import { store, useStore, type Progress, type SavedItem } from '../store'

const EMPTY: SavedItem[] = []

const asItem = (s: SavedItem): Item => ({ id: s.id, kind: s.kind, name: s.name, icon: s.icon, ext: s.ext ?? null, rating: null, year: null, added: 0 })

export function Home({ visible }: { visible: boolean }) {
  const { pid, playlist, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const favorites = useStore((s) => s.favorites[pid] ?? EMPTY)
  const progressMap = useStore((s) => s.progress[pid])
  const [movies, setMovies] = useState<Item[]>([])
  const [series, setSeries] = useState<Item[]>([])
  const [extra, setExtra] = useState<HomeRow[]>([])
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

  // "Continuar viendo": una entrada por serie (el último episodio)
  const continueList: Progress[] = []
  const seen = new Set<string>()
  for (const p of Object.values(progressMap ?? {}).sort((a, b) => b.updated - a.updated)) {
    const k = p.series ? `s${p.series.id}` : `${p.kind}${p.id}`
    if (seen.has(k)) continue
    seen.add(k)
    continueList.push(p)
  }

  const openSaved = (s: SavedItem) => {
    if (s.kind === 'live') play({ kind: 'live', id: s.id, ext: 'm3u8', title: s.name, icon: s.icon })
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

      {continueList.length > 0 && (
        <Row title="Continuar viendo">
          {continueList.slice(0, 20).map((p) => {
            const it: Item = p.series
              ? { ...asItem(p), kind: 'series', id: p.series.id, name: p.series.name, icon: p.series.icon }
              : asItem(p)
            return (
              <PosterCard
                key={`${p.kind}${p.id}`}
                item={it}
                progress={p.duration ? p.position / p.duration : undefined}
                onClick={() => {
                  if (p.series) go({ name: 'show', id: p.series.id })
                  else
                    play({ kind: p.kind, id: p.id, ext: p.ext || 'mp4', title: p.name, icon: p.icon, resume: p.position, duration: p.duration || null })
                }}
              />
            )
          })}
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

      {extra.map((r) =>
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

      {loading && movies.length === 0 && <Spinner label="Preparando el catálogo…" />}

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
