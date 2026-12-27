// Episodios: por dónde seguir una serie y cómo pedir su reproducción.
import { api, cleanTitle, parseDuration, type Episode, type SeriesInfo } from './api'
import type { PlayRequest } from './ctx'
import { itemKey, type Progress, type Watched } from './store'

export interface FlatEp {
  s: number
  e: Episode
  /** número del episodio en su temporada */
  n: number
}

export const flatEpisodes = (data: SeriesInfo): FlatEp[] =>
  data.seasons.flatMap((x) => x.episodes.map((e, i) => ({ s: x.season, e, n: e.num ?? i + 1 })))

export interface SeriesTarget extends FlatEp {
  resume?: number
  label: string
}

/** El episodio empezado o, si el último se terminó, el siguiente sin ver. */
export function planSeries(
  data: SeriesInfo,
  id: number,
  progress: Record<string, Progress> | undefined,
  watched: Record<string, Watched> | undefined,
): SeriesTarget | null {
  const all = flatEpisodes(data)
  if (!all.length) return null
  const seenAt = (epId: number) => watched?.[itemKey('series', epId)]?.at
  const lastSeen = progress
    ? Object.values(progress)
        .filter((p) => p.series?.id === id)
        .sort((a, b) => b.updated - a.updated)[0]
    : undefined
  let lastW = -1
  all.forEach((x, i) => {
    const at = seenAt(x.e.id)
    if (at && (lastW < 0 || at > seenAt(all[lastW].e.id)!)) lastW = i
  })
  const resumeIdx = lastSeen ? all.findIndex((x) => x.e.id === lastSeen.id) : -1
  if (resumeIdx >= 0 && (lastW < 0 || lastSeen!.updated > seenAt(all[lastW].e.id)!)) {
    const x = all[resumeIdx]
    return { ...x, resume: lastSeen!.position, label: `Continuar T${x.s} · E${x.n}` }
  }
  if (lastW >= 0) {
    const nx = all.slice(lastW + 1).find((x) => !seenAt(x.e.id))
    if (nx) return { ...nx, label: `Continuar T${nx.s} · E${nx.n}` }
    return { ...all[0], label: 'Volver a verla' }
  }
  return { ...all[0], label: `Reproducir T${all[0].s} · E${all[0].n}` }
}

export function episodeRequest(data: SeriesInfo, id: number, s: number, ep: Episode, resume?: number): PlayRequest {
  const list = flatEpisodes(data)
  const idx = list.findIndex((x) => x.e.id === ep.id)
  const nxt = list[idx + 1]
  const r = request(data, id, s, ep, idx, resume)
  if (nxt) r.next = request(data, id, nxt.s, nxt.e, idx + 1)
  return r
}

/** El episodio que sigue a `epId`: al encadenar varios, cada uno solo trae el inmediato. */
export async function nextEpisode(pid: string, series: number, epId: number): Promise<PlayRequest | undefined> {
  const data = await api.series(pid, series)
  const cur = flatEpisodes(data).find((x) => x.e.id === epId)
  return cur && episodeRequest(data, series, cur.s, cur.e).next
}

function request(data: SeriesInfo, id: number, s: number, ep: Episode, idx: number, resume?: number): PlayRequest {
  const name = data.name ?? ''
  return {
    kind: 'series',
    id: ep.id,
    ext: ep.ext || 'mp4',
    title: cleanTitle(name).title,
    subtitle: `T${s} · E${ep.num ?? idx + 1}${ep.title ? ` · ${shortEpTitle(ep.title, name)}` : ''}`,
    icon: ep.image || data.cover,
    duration: ep.duration_secs || parseDuration(ep.duration),
    resume,
    series: { id, name, icon: data.cover, season: s },
  }
}

/** Muchos paneles titulan "ES - Serie (2010) - S01E02 - Título": nos quedamos con lo útil. */
export function shortEpTitle(t: string, series: string) {
  const parts = t.split(' - ').map((p) => p.trim())
  const m = parts.findIndex((p) => /^S\d+E\d+$/i.test(p))
  if (m >= 0) return parts.slice(m + 1).join(' - ') || parts[m]
  const clean = cleanTitle(series).title
  return t.replace(series, '').replace(clean, '').replace(/^[\s\-:|]+/, '') || t
}
