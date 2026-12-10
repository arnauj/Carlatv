// Cliente del servidor CarlaTV (Rust). Todas las rutas cuelgan de /api.

export type Kind = 'live' | 'movie' | 'series'

export interface Item {
  id: number
  kind: Kind
  name: string
  icon: string | null
  rating: number | null
  ext: string | null
  year: number | null
  added: number
}

export interface Category {
  id: string
  name: string
  count: number
}

export interface Page {
  total: number
  offset: number
  items: Item[]
}

export interface MovieInfo {
  id: number
  name: string | null
  plot: string | null
  cover: string | null
  backdrop: string | null
  genre: string | null
  director: string | null
  cast: string | null
  release: string | null
  duration: string | null
  duration_secs: number | null
  rating: number | null
  trailer: string | null
  ext: string | null
}

export interface Episode {
  id: number
  num: number | null
  title: string | null
  ext: string | null
  plot: string | null
  image: string | null
  duration: string | null
  duration_secs: number | null
}

export interface SeriesInfo extends Omit<MovieInfo, 'duration' | 'duration_secs' | 'ext'> {
  seasons: { season: number; episodes: Episode[] }[]
}

export interface EpgEntry {
  title: string | null
  description: string | null
  start: number | null
  end: number | null
}

export interface Account {
  status: string | null
  exp_date: number | null
  max_connections: number | null
  active_cons: number | null
  message: string | null
}

export type SearchResult = Record<Kind, { total: number; items: Item[] }>

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, init)
  } catch {
    throw new ApiError(0, 'No hay conexión con el servidor CarlaTV')
  }
  if (!res.ok) {
    let msg = `Error ${res.status}`
    try {
      const body = await res.json()
      if (body?.error) msg = body.error
    } catch {
      /* sin cuerpo */
    }
    throw new ApiError(res.status, msg)
  }
  if (res.status === 204) return undefined as T
  return res.json()
}

const qs = (o: Record<string, string | number | undefined | null>) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}

export const api = {
  health: () => req<{ ok: boolean; ffmpeg: boolean; auth_required: boolean; authed: boolean }>('/health'),
  login: (password: string) =>
    req<void>('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    }),
  register: (c: { url: string; username: string; password: string }) =>
    req<{ id: string; account: Account }>('/playlists', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(c),
    }),
  unregister: (pid: string) => req<void>(`/p/${pid}`, { method: 'DELETE' }),
  account: (pid: string) => req<Account>(`/p/${pid}/account`),
  categories: (pid: string, kind: Kind, refresh = false) =>
    req<{ total: number; categories: Category[] }>(`/p/${pid}/categories/${kind}${refresh ? '?refresh=true' : ''}`),
  items: (
    pid: string,
    kind: Kind,
    o: { category?: string; q?: string; sort?: string; offset?: number; limit?: number; lang?: string },
  ) => req<Page>(`/p/${pid}/items/${kind}${qs(o)}`),
  search: (pid: string, q: string, lang?: string, limit = 40) =>
    req<SearchResult>(`/p/${pid}/search${qs({ q, lang, limit })}`),
  movie: (pid: string, id: number) => req<MovieInfo>(`/p/${pid}/movie/${id}`),
  series: (pid: string, id: number) => req<SeriesInfo>(`/p/${pid}/series/${id}`),
  epg: (pid: string, id: number) => req<EpgEntry[]>(`/p/${pid}/epg/${id}`),
  transcode: (pid: string, b: { kind: Kind; id: number; ext: string; start: number }) =>
    req<{ url: string; start: number }>(`/p/${pid}/transcode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(b),
    }),
  stopTranscode: (pid: string) =>
    fetch(`/api/p/${pid}/transcode`, { method: 'DELETE', keepalive: true }).catch(() => {}),
  playUrl: (pid: string, kind: Kind, id: number, ext: string) => `/api/p/${pid}/play/${kind}/${id}.${ext}`,
}

// ---------- Utilidades de presentación ----------

/** "ES - Twin Peaks (1992)" → { title: "Twin Peaks", tag: "ES" } */
export function cleanTitle(name: string): { title: string; tag: string | null } {
  let title = name.trim()
  let tag: string | null = null
  const m = title.match(/^([A-Z0-9]{1,4}(?:[-|][A-Z0-9]{1,4}){0,3})\s*[-|:]\s+(.+)$/)
  if (m) {
    tag = m[1]
    title = m[2]
  }
  title = title
    .replace(/(\s*\((19|20)\d{2}\))+\s*$/, '')
    .replace(/\s*\((19|20)\d{2}\)(?=\s*\()/g, '')
    .trim()
  return { title: title || name, tag }
}

export function formatTime(secs: number): string {
  if (!isFinite(secs) || secs < 0) secs = 0
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  const s = Math.floor(secs % 60)
  const mm = h ? String(m).padStart(2, '0') : String(m)
  return `${h ? h + ':' : ''}${mm}:${String(s).padStart(2, '0')}`
}

export function parseDuration(d: string | null | undefined): number | null {
  if (!d) return null
  const p = d.split(':').map(Number)
  if (p.some(isNaN)) return null
  return p.reduce((acc, n) => acc * 60 + n, 0) || null
}

/** "02:15:00" → "2 h 15 min" */
export function prettyDuration(d: string | null | undefined): string | null {
  const s = parseDuration(d)
  if (!s) return null
  const h = Math.floor(s / 3600)
  const m = Math.round((s % 3600) / 60)
  return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`
}
