import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, cleanTitle, formatTime, parseDuration, prettyDuration, type Episode, type Item, type MovieInfo, type SeriesInfo } from '../api'
import { ErrorBox, PosterCard, Row, Spinner, Thumb } from '../components/Cards'
import { castPhotos, initials, splitCast, youtubeId } from '../people'
import { seenSeries } from '../follows'
import { Icon } from '../components/Icon'
import { useSheet } from '../components/useSheet'
import { useApp } from '../ctx'
import { back, go } from '../router'
import { itemKey, store, useStore } from '../store'
import { episodeRequest, planSeries, shortEpTitle } from '../seriesPlan'

/** Fichas vistas hace poco: volver atrás es inmediato. */
const recent = new Map<string, { at: number; data: unknown }>()
const RECENT_MS = 10 * 60 * 1000
function recall<T>(key: string): T | null {
  const c = recent.get(key)
  return c && Date.now() - c.at < RECENT_MS ? (c.data as T) : null
}
function keep(key: string, data: unknown) {
  recent.delete(key)
  recent.set(key, { at: Date.now(), data })
  if (recent.size > 40) recent.delete(recent.keys().next().value!)
}

/** `key` identifica la ficha; el componente se monta de nuevo al cambiar de título. */
function useLoad<T>(key: string, fn: () => Promise<T>) {
  const [data, setData] = useState<T | null>(() => recall<T>(key))
  const [error, setError] = useState<string | null>(null)
  const [n, setN] = useState(0)
  useEffect(() => {
    if (recall(key)) return
    let off = false
    fn()
      .then((d) => {
        keep(key, d)
        if (!off) setData(d)
      })
      .catch((e) => !off && setError(e.message))
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, n])
  const retry = () => {
    setError(null)
    setN((x) => x + 1)
  }
  return { data, error, retry }
}

function Hero({ info, children }: { info: MovieInfo | SeriesInfo; children: React.ReactNode }) {
  const { title, tag } = cleanTitle(info.name ?? '')
  const year = info.release?.slice(0, 4)
  return (
    <div className="hero">
      {(info.backdrop || info.cover) && (
        <div className="hero-bg" style={{ backgroundImage: `url("${info.backdrop || info.cover}")` }} />
      )}
      <div className="hero-content">
        <div className="hero-poster">
          <Thumb src={info.cover} alt={info.name ?? ''} />
        </div>
        <div className="hero-text">
          <h1>{title}</h1>
          <div className="meta">
            {tag && <span className="badge tag static">{tag}</span>}
            {year && <span>{year}</span>}
            {'duration' in info && prettyDuration(info.duration) && <span>{prettyDuration(info.duration)}</span>}
            {info.rating ? (
              <span className="rating-inline">
                <Icon name="star" size={13} fill /> {info.rating.toFixed(1)}
              </span>
            ) : null}
          </div>
          {info.genre && <p className="muted small">{info.genre}</p>}
          {children}
        </div>
      </div>
    </div>
  )
}

function Cast({ cast }: { cast: string | null }) {
  const names = splitCast(cast)
  const [photos, setPhotos] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!names.length) return
    let off = false
    castPhotos(names).then((p) => !off && setPhotos(p))
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cast])
  if (!names.length) return null
  return (
    <section className="row cast-row">
      <div className="row-head">
        <h2>Reparto</h2>
      </div>
      <div className="row-scroll">
        {names.map((n) => (
          <a
            key={n}
            className="person"
            href={`https://es.wikipedia.org/w/index.php?search=${encodeURIComponent(n)}`}
            target="_blank"
            rel="noreferrer"
          >
            <span className="person-photo">
              {photos[n] ? <img src={photos[n]} alt="" loading="lazy" /> : <span>{initials(n)}</span>}
            </span>
            <span className="person-name">{n}</span>
          </a>
        ))}
      </div>
    </section>
  )
}

function Trailer({ id, onClose }: { id: string; onClose: () => void }) {
  useSheet(onClose)
  return createPortal(
    <div className="trailer-backdrop" onClick={onClose}>
      <div className="trailer-box" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Tráiler">
        <button className="icon-btn glass trailer-close" onClick={onClose} aria-label="Cerrar">
          <Icon name="close" />
        </button>
        <iframe
          src={`https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1&rel=0`}
          title="Tráiler"
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
        />
      </div>
    </div>,
    document.body,
  )
}

export function TrailerButton({ trailer }: { trailer: string | null }) {
  const [open, setOpen] = useState(false)
  const id = youtubeId(trailer)
  if (!id) return null
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>
        <Icon name="play" size={16} fill /> Tráiler
      </button>
      {open && <Trailer id={id} onClose={() => setOpen(false)} />}
    </>
  )
}

function Similar({ kind, id, info }: { kind: 'movie' | 'series'; id: number; info: MovieInfo | SeriesInfo }) {
  const { pid } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const [items, setItems] = useState<Item[] | null>(null)
  const year = Number(info.release?.slice(0, 4)) || null
  useEffect(() => {
    let off = false
    api
      .similar(pid, kind, id, info.genre, year, lang || undefined)
      .then((l) => !off && setItems(l))
      .catch(() => !off && setItems([]))
    return () => {
      off = true
    }
  }, [pid, kind, id, info.genre, year, lang])
  if (!items?.length) return null
  return (
    <Row title="Más como esta">
      {items.map((m) => (
        <PosterCard key={m.id} item={m} onClick={() => go(kind === 'series' ? { name: 'show', id: m.id } : { name: 'movie', id: m.id })} />
      ))}
    </Row>
  )
}

function Extra({ info }: { info: MovieInfo | SeriesInfo }) {
  return (
    <div className="detail-body">
      {info.plot && <p className="plot">{info.plot}</p>}
      {info.director && (
        <p className="muted small">
          <strong>Dirección:</strong> {info.director}
        </p>
      )}
    </div>
  )
}

function FavButton({ kind, id, name, icon }: { kind: 'movie' | 'series'; id: number; name: string; icon: string | null }) {
  const { pid } = useApp()
  const fav = useStore((s) => !!s.favorites[pid]?.some((f) => f.kind === kind && f.id === id))
  return (
    <button
      className={`icon-btn glass ${fav ? 'accent' : ''}`}
      aria-label={fav ? 'Quitar de Mi lista' : 'Añadir a Mi lista'}
      aria-pressed={fav}
      onClick={() => store.toggleFavorite(pid, { kind, id, name, icon })}
    >
      <Icon name="heart" fill={fav} />
    </button>
  )
}

export function MovieDetail({ id }: { id: number }) {
  const { pid, play } = useApp()
  const { data, error, retry } = useLoad(`movie:${pid}:${id}`, () => api.movie(pid, id))
  const saved = useStore((s) => s.progress[pid]?.[itemKey('movie', id)])

  return (
    <div className="view detail">
      <button className="icon-btn glass floating-back" onClick={back} aria-label="Atrás">
        <Icon name="back" />
      </button>
      {error && <ErrorBox message={error} onRetry={retry} />}
      {!data && !error && <Spinner />}
      {data && (
        <>
          <Hero info={data}>
            <div className="hero-actions">
              <button
                className="btn primary"
                onClick={() =>
                  play({
                    kind: 'movie',
                    id,
                    ext: data.ext || 'mp4',
                    title: data.name ?? '',
                    icon: data.cover,
                    duration: data.duration_secs || parseDuration(data.duration),
                    resume: saved?.position,
                  })
                }
              >
                <Icon name="play" size={18} fill /> {saved ? `Continuar (${formatTime(saved.position)})` : 'Reproducir'}
              </button>
              {saved && (
                <button
                  className="btn"
                  onClick={() =>
                    play({
                      kind: 'movie',
                      id,
                      ext: data.ext || 'mp4',
                      title: data.name ?? '',
                      icon: data.cover,
                      duration: data.duration_secs || parseDuration(data.duration),
                    })
                  }
                >
                  Desde el principio
                </button>
              )}
              <TrailerButton trailer={data.trailer} />
              <FavButton kind="movie" id={id} name={data.name ?? ''} icon={data.cover} />
            </div>
          </Hero>
          <Extra info={data} />
          <Cast cast={data.cast} />
          <Similar kind="movie" id={id} info={data} />
        </>
      )}
    </div>
  )
}

export function SeriesDetail({ id }: { id: number }) {
  const { pid, play } = useApp()
  const { data, error, retry } = useLoad(`series:${pid}:${id}`, () => api.series(pid, id))
  const progress = useStore((s) => s.progress[pid])
  const watched = useStore((s) => s.watched[pid])
  const [season, setSeason] = useState<number | null>(null)
  const isFav = useStore((s) => !!s.favorites[pid]?.some((f) => f.kind === 'series' && f.id === id))
  // seguida: lo nuevo ya está visto
  useEffect(() => {
    if (data && isFav) seenSeries(pid, data, id, data.cover)
  }, [data, isFav, pid, id])

  const seenAt = (epId: number) => watched?.[itemKey('series', epId)]?.at
  const target = data ? planSeries(data, id, progress, watched) : null

  const current = season ?? target?.s ?? data?.seasons[0]?.season ?? null
  const seasonData = data?.seasons.find((s) => s.season === current)
  const seasonSeen = seasonData ? seasonData.episodes.filter((e) => seenAt(e.id)).length : 0

  const request = (s: number, ep: Episode, resume?: number) => episodeRequest(data!, id, s, ep, resume)

  return (
    <div className="view detail">
      <button className="icon-btn glass floating-back" onClick={back} aria-label="Atrás">
        <Icon name="back" />
      </button>
      {error && <ErrorBox message={error} onRetry={retry} />}
      {!data && !error && <Spinner />}
      {data && (
        <>
          <Hero info={data}>
            <div className="hero-actions">
              {target && (
                <button className="btn primary" onClick={() => play(request(target.s, target.e, target.resume))}>
                  <Icon name="play" size={18} fill /> {target.label}
                </button>
              )}
              <TrailerButton trailer={data.trailer} />
              <FavButton kind="series" id={id} name={data.name ?? ''} icon={data.cover} />
            </div>
            {isFav && <p className="muted small follow-note"><Icon name="bell" size={14} /> En Mi lista: te avisaremos en Inicio cuando haya episodios nuevos.</p>}
          </Hero>
          <Extra info={data} />
          <Cast cast={data.cast} />

          {data.seasons.length === 0 && <p className="muted center pad">Esta serie no tiene episodios.</p>}
          {data.seasons.length > 0 && (
            <div className="seasons">
              <div className="chips">
                {data.seasons.map((s) => (
                  <button
                    key={s.season}
                    className={`chip ${s.season === current ? 'on' : ''}`}
                    onClick={() => setSeason(s.season)}
                  >
                    Temporada {s.season}
                  </button>
                ))}
              </div>
              {seasonData && seasonData.episodes.length > 0 && (
                <div className="season-meta">
                  <span className="muted small">
                    {seasonSeen === seasonData.episodes.length
                      ? 'Temporada vista'
                      : `${seasonSeen} de ${seasonData.episodes.length} episodios vistos`}
                  </span>
                  <button
                    className="link small"
                    onClick={() => {
                      const on = seasonSeen < seasonData.episodes.length
                      for (const e of seasonData.episodes) store.setWatched(pid, 'series', e.id, on, { id, name: data.name ?? '', icon: data.cover })
                    }}
                  >
                    {seasonSeen < seasonData.episodes.length ? 'Marcar temporada como vista' : 'Desmarcar temporada'}
                  </button>
                </div>
              )}
              <div className="episodes">
                {seasonData?.episodes.map((ep, i) => {
                  const p = progress?.[itemKey('series', ep.id)]
                  const seen = !!seenAt(ep.id)
                  const isNext = target?.e.id === ep.id
                  return (
                    <div key={ep.id} className={`episode ${seen ? 'seen' : ''} ${isNext ? 'next' : ''}`}>
                      <button className="episode-main" onClick={() => play(request(seasonData.season, ep, p?.position))}>
                        <div className="episode-thumb">
                          <Thumb src={ep.image || data.cover} alt={ep.title ?? ''} />
                          <span className="episode-play">
                            <Icon name="play" size={18} fill />
                          </span>
                          {p && p.duration > 0 && (
                            <div className="progress">
                              <div style={{ width: `${(p.position / p.duration) * 100}%` }} />
                            </div>
                          )}
                        </div>
                        <div className="episode-text">
                          <strong>
                            {ep.num ?? i + 1}. {ep.title ? shortEpTitle(ep.title, data.name ?? '') : `Episodio ${ep.num ?? i + 1}`}
                          </strong>
                          <span className="muted small">
                            {[
                              prettyDuration(ep.duration),
                              seen ? 'Visto' : p && p.duration > 0 ? `Quedan ${Math.max(1, Math.round((p.duration - p.position) / 60))} min` : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          {ep.plot && <p className="muted small clamp">{ep.plot}</p>}
                        </div>
                      </button>
                      <button
                        className={`ep-watch ${seen ? 'on' : ''}`}
                        onClick={() => store.setWatched(pid, 'series', ep.id, !seen, { id, name: data.name ?? '', icon: data.cover })}
                        aria-label={seen ? 'Marcar como no visto' : 'Marcar como visto'}
                        aria-pressed={seen}
                      >
                        <Icon name="check" size={16} />
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
          <Similar kind="series" id={id} info={data} />
        </>
      )}
    </div>
  )
}
