// Dos formas de obtener los datos, con la misma interfaz:
//  * DirectBackend: el navegador habla directamente con el proveedor IPTV.
//    No necesita servidor: es lo que se usa en GitHub Pages.
//  * ServerBackend: a través del servidor CarlaTV en Rust (opcional), que
//    añade el modo compatible (ffmpeg) y evita bloqueos de contenido mixto.

import type { Account, Category, EpgEntry, Item, Kind, MovieInfo, Page, SearchResult, SeriesInfo } from '../api'
import type { HomeRow } from './core'
export type { HomeRow } from './core'

/** Evento de window: se ha renovado un catálogo, solo o a mano (detail = id de la lista). */
export const CATALOG_EVENT = 'carlatv:catalog'

export interface Creds {
  url: string
  username: string
  password: string
}

export interface ItemsQuery {
  category?: string
  q?: string
  sort?: string
  offset?: number
  limit?: number
  lang?: string
  genres?: string[]
  ratings?: number[]
  years?: number[]
}

export interface GenreCount {
  id: string
  label: string
  count: number
}

/** Filtros y orden de la búsqueda (solo afectan a películas y series). */
export interface SearchOpts {
  genres?: string[]
  ratings?: number[]
  years?: number[]
  /** '' = por relevancia */
  sort?: string
}

export interface Facets {
  genres: GenreCount[]
  ratings: { band: number; count: number }[]
  years: { year: number; count: number }[]
}

export interface Backend {
  mode: 'direct' | 'server'
  /** ¿Puede re-empaquetar vídeo (ffmpeg)? */
  canTranscode: boolean
  register(c: Creds): Promise<{ id: string; account: Account }>
  /** Abre una lista ya usada en este dispositivo sin esperar al proveedor (null = hay que registrarla). */
  resume?(c: Creds): Promise<string | null>
  /** Borra lo guardado de una lista eliminada. */
  forget?(pid: string): void
  account(pid: string): Promise<Account>
  categories(pid: string, kind: Kind, refresh?: boolean): Promise<{ total: number; categories: Category[] }>
  items(pid: string, kind: Kind, q: ItemsQuery): Promise<Page>
  search(pid: string, q: string, lang?: string, limit?: number, opts?: SearchOpts): Promise<SearchResult>
  movie(pid: string, id: number): Promise<MovieInfo>
  series(pid: string, id: number): Promise<SeriesInfo>
  epg(pid: string, id: number): Promise<EpgEntry[]>
  /** Guía completa de un canal (días anteriores y siguientes) */
  guide(pid: string, id: number): Promise<EpgEntry[]>
  /** URL de un programa ya emitido (canales con archivo). `noRelay`: la del proveedor, para otros reproductores */
  timeshiftUrl(pid: string, id: number, start: number, minutes: number, noRelay?: boolean): string | null
  /** Parecidas: mismos géneros y años cercanos */
  similar(pid: string, kind: Kind, id: number, genre: string | null, year: number | null, lang?: string): Promise<Item[]>
  /** Otras versiones del mismo título (4K, VOSE, otra sección…) */
  versions(pid: string, kind: Kind, id: number): Promise<Item[]>
  /** Elementos del catálogo por id (los que sigan existiendo) */
  byIds(pid: string, kind: Kind, ids: number[]): Promise<Item[]>
  /** Géneros disponibles (con cuántos títulos) */
  genres(pid: string, kind: Kind, category?: string, lang?: string): Promise<Facets>
  /** Carruseles extra de Inicio (top 10, novedades por plataforma) */
  home(pid: string, lang?: string): Promise<HomeRow[]>
  playUrl(pid: string, kind: Kind, id: number, ext: string): string
  transcode(pid: string, b: { kind: Kind; id: number; ext: string; start: number }): Promise<{ url: string; start: number }>
  stopTranscode(pid: string): void
  /** Suelta de la memoria lo que no hace falta mientras se ve un vídeo. */
  freeMemory?(): Promise<void>
  /** Comprueba si una URL de reproducción devuelve un error con mensaje (sólo servidor). */
  diagnose?(src: string): Promise<string | null>
}

let current: Backend | null = null

export function setBackend(b: Backend) {
  current = b
}

const cur = () => {
  if (!current) throw new Error('backend sin inicializar')
  return current
}

/** Fachada que delega en el backend activo. */
export const api: Backend = {
  get mode() {
    return cur().mode
  },
  get canTranscode() {
    return cur().canTranscode
  },
  register: (c) => cur().register(c),
  resume: (c) => cur().resume?.(c) ?? Promise.resolve(null),
  forget: (pid) => cur().forget?.(pid),
  account: (pid) => cur().account(pid),
  categories: async (pid, k, refresh) => {
    const r = await cur().categories(pid, k, refresh)
    // actualizado a mano: que lo muestren también las pantallas ya abiertas
    if (refresh) window.dispatchEvent(new CustomEvent(CATALOG_EVENT, { detail: pid }))
    return r
  },
  items: (pid, k, q) => cur().items(pid, k, q),
  search: (pid, q, l, n, o) => cur().search(pid, q, l, n, o),
  movie: (pid, id) => cur().movie(pid, id),
  series: (pid, id) => cur().series(pid, id),
  epg: (pid, id) => cur().epg(pid, id),
  guide: (pid, id) => cur().guide(pid, id),
  timeshiftUrl: (pid, id, s, m, n) => cur().timeshiftUrl(pid, id, s, m, n),
  similar: (pid, k, id, g, y, l) => cur().similar(pid, k, id, g, y, l),
  byIds: (pid, k, ids) => cur().byIds(pid, k, ids),
  versions: (pid, k, id) => cur().versions(pid, k, id),
  home: (pid, l) => cur().home(pid, l),
  genres: (pid, k, c, l) => cur().genres(pid, k, c, l),
  playUrl: (pid, k, id, e) => cur().playUrl(pid, k, id, e),
  transcode: (pid, b) => cur().transcode(pid, b),
  stopTranscode: (pid) => cur().stopTranscode(pid),
  freeMemory: () => cur().freeMemory?.() ?? Promise.resolve(),
  diagnose: (src) => cur().diagnose?.(src) ?? Promise.resolve(null),
}

/** Normaliza la URL del proveedor como hace el servidor Rust. */
export function normalizeServerUrl(raw: string): string {
  let u = raw.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`
  try {
    const p = new URL(u)
    return `${p.protocol}//${p.host}`
  } catch {
    return u
  }
}

/** Enlace M3U del proveedor (…/get.php?username=…&password=…) → datos de acceso; null si no lo es. */
export function parseM3uLink(text: string): Creds | null {
  const link = text.trim().match(/^(?:https?:\/\/)?[^\s/]+\/\S*\?\S+$/i)?.[0]
  if (!link) return null
  try {
    const u = new URL(/^https?:\/\//i.test(link) ? link : `http://${link}`)
    const username = u.searchParams.get('username')
    const password = u.searchParams.get('password')
    return username && password ? { url: `${u.protocol}//${u.host}`, username, password } : null
  } catch {
    return null
  }
}

/** Mismo identificador que calcula el servidor (sha256 de url|usuario|clave). */
export async function playlistId(c: Creds): Promise<string> {
  const s = `${normalizeServerUrl(c.url)}|${c.username.trim()}|${c.password.trim()}`
  if (crypto?.subtle) {
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
    return [...new Uint8Array(h).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('')
  }
  let h = 5381
  for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i)
  return (h >>> 0).toString(16)
}
