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
  /** TV en vivo: días de programas anteriores que guarda el proveedor */
  archive?: number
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
  /** el proveedor guarda la grabación (se puede ver después) */
  archive?: boolean
}

export interface Account {
  status: string | null
  exp_date: number | null
  max_connections: number | null
  active_cons: number | null
  message: string | null
}

export type SearchResult = Record<Kind, { total: number; items: Item[] }> & {
  /** géneros, notas y años de las películas y series encontradas (antes de filtrar) */
  facets?: import('./backend').Facets
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export { api } from './backend'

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
