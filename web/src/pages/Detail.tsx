import { useEffect, useState } from 'react'
import { api, cleanTitle, formatTime, parseDuration, prettyDuration, type Episode, type MovieInfo, type SeriesInfo } from '../api'
import { ErrorBox, Spinner, Thumb } from '../components/Cards'
import { Icon } from '../components/Icon'
import { useApp, type PlayRequest } from '../ctx'
import { back } from '../router'
import { itemKey, store, useStore } from '../store'

function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [n, setN] = useState(0)
  useEffect(() => {
    let off = false
    setData(null)
    setError(null)
    fn()
      .then((d) => !off && setData(d))
      .catch((e) => !off && setError(e.message))
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n])
  return { data, error, retry: () => setN((x) => x + 1) }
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

function Extra({ info }: { info: MovieInfo | SeriesInfo }) {
  return (
    <div className="detail-body">
      {info.plot && <p className="plot">{info.plot}</p>}
      {info.director && (
        <p className="muted small">
          <strong>Dirección:</strong> {info.director}
        </p>
      )}
      {info.cast && (
        <p className="muted small">
          <strong>Reparto:</strong> {info.cast}
        </p>
      )}
      {info.trailer && (
        <a className="btn ghost" href={`https://www.youtube.com/watch?v=${info.trailer}`} target="_blank" rel="noreferrer">
          <Icon name="external" size={16} /> Ver tráiler
        </a>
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
      aria-label="Favorito"
      onClick={() => store.toggleFavorite(pid, { kind, id, name, icon })}
    >
      <Icon name="heart" fill={fav} />
    </button>
  )
}

export function MovieDetail({ id }: { id: number }) {
  const { pid, play } = useApp()
  const { data, error, retry } = useLoad(() => api.movie(pid, id), [pid, id])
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
              <FavButton kind="movie" id={id} name={data.name ?? ''} icon={data.cover} />
            </div>
          </Hero>
          <Extra info={data} />
        </>
      )}
    </div>
  )
}

export function SeriesDetail({ id }: { id: number }) {
  const { pid, play } = useApp()
  const { data, error, retry } = useLoad(() => api.series(pid, id), [pid, id])
  const progress = useStore((s) => s.progress[pid])
  const watched = useStore((s) => s.watched[pid])
  const [season, setSeason] = useState<number | null>(null)

  const lastSeen = progress
    ? Object.values(progress)
        .filter((p) => p.series?.id === id)
        .sort((a, b) => b.updated - a.updated)[0]
    : undefined

  // ¿Por dónde seguir? El episodio empezado o, si el último se terminó, el siguiente sin ver.
  const all = data ? data.seasons.flatMap((x) => x.episodes.map((e, i) => ({ s: x.season, e, n: e.num ?? i + 1 }))) : []
  const seenAt = (epId: number) => watched?.[itemKey('series', epId)]?.at
  let lastW = -1
  all.forEach((x, i) => {
    const at = seenAt(x.e.id)
    if (at && (lastW < 0 || at > seenAt(all[lastW].e.id)!)) lastW = i
  })
  let target: { s: number; e: Episode; n: number; resume?: number; label: string } | null = null
  const resumeIdx = lastSeen ? all.findIndex((x) => x.e.id === lastSeen.id) : -1
  if (resumeIdx >= 0 && (lastW < 0 || lastSeen!.updated > seenAt(all[lastW].e.id)!)) {
    const x = all[resumeIdx]
    target = { ...x, resume: lastSeen!.position, label: `Continuar T${x.s} · E${x.n}` }
  } else if (lastW >= 0) {
    const nx = all.slice(lastW + 1).find((x) => !seenAt(x.e.id))
    if (nx) target = { ...nx, label: `Continuar T${nx.s} · E${nx.n}` }
    else if (all[0]) target = { ...all[0], label: 'Volver a verla' }
  } else if (all[0]) target = { ...all[0], label: `Reproducir T${all[0].s} · E${all[0].n}` }

  const current = season ?? target?.s ?? data?.seasons[0]?.season ?? null
  const seasonData = data?.seasons.find((s) => s.season === current)
  const seasonSeen = seasonData ? seasonData.episodes.filter((e) => seenAt(e.id)).length : 0

  const request = (s: number, ep: Episode, resume?: number): PlayRequest => {
    const list = data!.seasons.flatMap((x) => x.episodes.map((e) => ({ s: x.season, e })))
    const idx = list.findIndex((x) => x.e.id === ep.id)
    const nxt = list[idx + 1]
    const name = data!.name ?? ''
    const r: PlayRequest = {
      kind: 'series',
      id: ep.id,
      ext: ep.ext || 'mp4',
      title: cleanTitle(name).title,
      subtitle: `T${s} · E${ep.num ?? idx + 1}${ep.title ? ` · ${shortEpTitle(ep.title, name)}` : ''}`,
      icon: ep.image || data!.cover,
      duration: ep.duration_secs || parseDuration(ep.duration),
      resume,
      series: { id, name, icon: data!.cover, season: s },
    }
    if (nxt) r.next = { ...request(nxt.s, nxt.e), next: undefined }
    return r
  }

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
              <FavButton kind="series" id={id} name={data.name ?? ''} icon={data.cover} />
            </div>
          </Hero>
          <Extra info={data} />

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
                      for (const e of seasonData.episodes) store.setWatched(pid, 'series', e.id, on, id)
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
                        onClick={() => store.setWatched(pid, 'series', ep.id, !seen, id)}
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
        </>
      )}
    </div>
  )
}

/** Muchos paneles titulan "ES - Serie (2010) - S01E02 - Título": nos quedamos con lo útil. */
function shortEpTitle(t: string, series: string) {
  const parts = t.split(' - ').map((p) => p.trim())
  const m = parts.findIndex((p) => /^S\d+E\d+$/i.test(p))
  if (m >= 0) return parts.slice(m + 1).join(' - ') || parts[m]
  const clean = cleanTitle(series).title
  return t.replace(series, '').replace(clean, '').replace(/^[\s\-:|]+/, '') || t
}
