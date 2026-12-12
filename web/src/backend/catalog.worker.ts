/// <reference lib="webworker" />
// "Servidor local" del modo directo: descarga los catálogos del proveedor,
// los procesa fuera del hilo principal, los guarda en IndexedDB y responde
// a las consultas de paginación y búsqueda.

import type { Kind } from '../api'
import { buildCatalog, filterItems, genreCounts, genresOf, homeRows, ratingCounts, similarItems, versionsOf, yearCounts, search, sortItems, toItem, type Catalog, type CItem } from './core'
import { imageUrl } from './images'

const TTL = 6 * 3600 * 1000

interface Creds {
  base: string
  username: string
  password: string
}

const ACTIONS: Record<Kind, [string, string]> = {
  live: ['get_live_categories', 'get_live_streams'],
  movie: ['get_vod_categories', 'get_vod_streams'],
  series: ['get_series_categories', 'get_series'],
}

const memory = new Map<string, Catalog>()
const inflight = new Map<string, Promise<Catalog>>()

// ---------- IndexedDB ----------

let dbp: Promise<IDBDatabase> | null = null
function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open('carlatv', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('catalogs')
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
  return dbp
}
async function idbGet(key: string): Promise<{ at: number; catalog: Catalog } | undefined> {
  try {
    const d = await db()
    return await new Promise((resolve) => {
      const r = d.transaction('catalogs').objectStore('catalogs').get(key)
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => resolve(undefined)
    })
  } catch {
    return undefined
  }
}
async function idbPut(key: string, catalog: Catalog) {
  try {
    const d = await db()
    d.transaction('catalogs', 'readwrite').objectStore('catalogs').put({ at: Date.now(), catalog }, key)
  } catch {
    /* sin espacio: seguimos sólo en memoria */
  }
}

// ---------- descarga ----------

async function apiGet(c: Creds, action: string) {
  const u = new URL(`${c.base}/player_api.php`)
  u.searchParams.set('username', c.username)
  u.searchParams.set('password', c.password)
  u.searchParams.set('action', action)
  let r: Response
  try {
    r = await fetch(u)
  } catch {
    throw new Error('No se pudo conectar con el servidor IPTV')
  }
  if (!r.ok) throw new Error(`El servidor IPTV respondió ${r.status}`)
  return r.json()
}

async function fetchCatalog(key: string, c: Creds, kind: Kind): Promise<Catalog> {
  const [cats, items] = await Promise.all(ACTIONS[kind].map((a) => apiGet(c, a)))
  const catalog = buildCatalog(kind, cats, items)
  memory.set(key, catalog)
  idbPut(key, catalog)
  return catalog
}

async function catalog(pid: string, c: Creds, kind: Kind, refresh = false): Promise<Catalog> {
  const key = `${pid}:${kind}:v4` // v4: archivo de TV
  if (!refresh && memory.has(key)) return memory.get(key)!
  if (inflight.has(key)) return inflight.get(key)!
  const p = (async () => {
    if (!refresh) {
      const cached = await idbGet(key)
      if (cached) {
        memory.set(key, cached.catalog)
        // caducado: lo usamos ya y lo renovamos en segundo plano
        if (Date.now() - cached.at > TTL) fetchCatalog(key, c, kind).catch(() => {})
        return cached.catalog
      }
    }
    return fetchCatalog(key, c, kind)
  })().finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

// ---------- RPC ----------

type Msg =
  | { op: 'categories'; pid: string; creds: Creds; kind: Kind; refresh?: boolean }
  | {
      op: 'items'
      pid: string
      creds: Creds
      kind: Kind
      category?: string
      lang?: string
      q?: string
      sort?: string
      offset?: number
      limit?: number
      genres?: string[]
      ratings?: number[]
      years?: number[]
    }
  | { op: 'genres'; pid: string; creds: Creds; kind: Kind; category?: string; lang?: string }
  | {
      op: 'search'
      pid: string
      creds: Creds
      q: string
      lang?: string
      limit?: number
      genres?: string[]
      ratings?: number[]
      years?: number[]
      sort?: string
    }
  | { op: 'home'; pid: string; creds: Creds; lang?: string }
  | { op: 'similar'; pid: string; creds: Creds; kind: Kind; id: number; genre: string | null; year: number | null; lang?: string }
  | { op: 'byIds'; pid: string; creds: Creds; kind: Kind; ids: number[] }
  | { op: 'versions'; pid: string; creds: Creds; kind: Kind; id: number }

async function handle(m: Msg): Promise<unknown> {
  switch (m.op) {
    case 'categories': {
      const cat = await catalog(m.pid, m.creds, m.kind, m.refresh)
      return { total: cat.items.length, categories: cat.categories }
    }
    case 'items': {
      const cat = await catalog(m.pid, m.creds, m.kind)
      let list = filterItems(cat, m.category, m.lang, m)
      list = m.q?.trim() ? search(list, m.q) : sortItems(list, m.sort)
      const offset = m.offset ?? 0
      const limit = Math.min(300, m.limit ?? 60)
      return {
        total: list.length,
        offset,
        items: list.slice(offset, offset + limit).map((i) => toItem(i, m.kind, imageUrl)),
      }
    }
    case 'genres': {
      const cat = await catalog(m.pid, m.creds, m.kind)
      const list = filterItems(cat, m.category, m.lang)
      return { genres: genreCounts(list), ratings: ratingCounts(list), years: yearCounts(list) }
    }
    case 'home': {
      const [mv, sr] = await Promise.all([catalog(m.pid, m.creds, 'movie'), catalog(m.pid, m.creds, 'series')])
      return homeRows(mv, sr, m.lang, imageUrl)
    }
    case 'similar': {
      const cat = await catalog(m.pid, m.creds, m.kind)
      return similarItems(cat, m.id, genresOf(m.genre), m.year, m.lang).map((i) => toItem(i, m.kind, imageUrl))
    }
    case 'versions': {
      const cat = await catalog(m.pid, m.creds, m.kind)
      return versionsOf(cat, m.id).map((i) => toItem(i, m.kind, imageUrl))
    }
    case 'byIds': {
      const cat = await catalog(m.pid, m.creds, m.kind)
      const want = new Set(m.ids)
      return cat.items.filter((i) => want.has(i.id)).map((i) => toItem(i, m.kind, imageUrl))
    }
    case 'search': {
      const kinds: Kind[] = ['live', 'movie', 'series']
      const cats = await Promise.all(kinds.map((k) => catalog(m.pid, m.creds, k)))
      const out: Record<string, unknown> = {}
      const filtering = !!(m.genres?.length || m.ratings?.length || m.years?.length)
      const found: CItem[] = []
      kinds.forEach((k, i) => {
        let hits = search(filterItems(cats[i], null, m.lang), m.q)
        if (k !== 'live') found.push(...hits)
        // los canales no tienen género, nota ni año: con filtros no se muestran
        if (k === 'live' && filtering) hits = []
        if (k !== 'live' && filtering) {
          const keep = new Set(filterItems({ ...cats[i], items: hits }, null, null, m))
          hits = hits.filter((h) => keep.has(h))
        }
        if (k !== 'live' && m.sort) hits = sortItems(hits, m.sort)
        out[k] = { total: hits.length, items: hits.slice(0, m.limit ?? 40).map((it) => toItem(it, k, imageUrl)) }
      })
      out.facets = { genres: genreCounts(found), ratings: ratingCounts(found), years: yearCounts(found) }
      return out
    }
  }
}

self.onmessage = async (e: MessageEvent<{ id: number; msg: Msg }>) => {
  const { id, msg } = e.data
  try {
    self.postMessage({ id, ok: true, data: await handle(msg) })
  } catch (err) {
    self.postMessage({ id, ok: false, error: (err as Error).message })
  }
}
