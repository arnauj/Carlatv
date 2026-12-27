/// <reference lib="webworker" />
// "Servidor local" del modo directo: descarga los catálogos del proveedor,
// los procesa fuera del hilo principal, los guarda en IndexedDB y responde
// a las consultas de paginación y búsqueda.

import type { Kind } from '../api'
import { fetchJson } from '../net'
import { buildCatalog, filterItems, genreCounts, genresOf, homeRows, ratingCounts, similarItems, versionsOf, yearCounts, search, sortItems, toItem, type Catalog, type CItem } from './core'
import { imageUrl } from './images'

const TTL = 6 * 3600 * 1000
/** si falla la renovación en segundo plano, cuánto esperar para repetirla */
const RETRY = 10 * 60 * 1000
const VERSION = 'v4' // v4: archivo de TV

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

const memory = new Map<string, { catalog: Catalog; at: number; tried: number }>()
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
/** catálogos que ya están en IndexedDB (se pueden soltar de la memoria) */
const saved = new WeakSet<Catalog>()
let renewing = 0
async function idbPut(key: string, catalog: Catalog) {
  try {
    const d = await db()
    const t = d.transaction('catalogs', 'readwrite')
    t.objectStore('catalogs').put({ at: Date.now(), catalog }, key)
    t.oncomplete = () => saved.add(catalog)
  } catch {
    /* sin espacio: seguimos sólo en memoria */
  }
}

/** Borra catálogos: los de una lista, o los de formatos antiguos que solo ocupan sitio. */
async function idbDelete(match: (key: string) => boolean) {
  try {
    const st = (await db()).transaction('catalogs', 'readwrite').objectStore('catalogs')
    const r = st.getAllKeys()
    r.onsuccess = () => r.result.forEach((k) => match(String(k)) && st.delete(k))
  } catch {
    /* sin IndexedDB no hay nada que borrar */
  }
}
idbDelete((k) => !k.endsWith(`:${VERSION}`))

// ---------- descarga ----------

async function apiGet(c: Creds, action: string) {
  const u = new URL(`${c.base}/player_api.php`)
  u.searchParams.set('username', c.username)
  u.searchParams.set('password', c.password)
  u.searchParams.set('action', action)
  let r: Awaited<ReturnType<typeof fetchJson>>
  try {
    // hay paneles que tardan mucho en preparar la lista de películas
    r = await fetchJson(u, 120000, false)
  } catch (e) {
    throw new Error((e as Error).name === 'AbortError' ? 'El servidor IPTV tarda demasiado en responder' : 'No se pudo conectar con el servidor IPTV')
  }
  if (!r.ok) throw new Error(`El servidor IPTV respondió ${r.status}`)
  return r.json().catch(() => {
    throw new Error('La descarga del catálogo se cortó. Vuelve a intentarlo.')
  })
}

async function fetchCatalog(key: string, c: Creds, kind: Kind): Promise<Catalog> {
  const [cats, items] = await Promise.all(ACTIONS[kind].map((a) => apiGet(c, a)))
  const catalog = buildCatalog(kind, cats, items)
  if (!catalog.items.length) {
    // vacío o con un error del panel: no debe sustituir a un catálogo bueno
    const prev = memory.get(key)?.catalog ?? (await idbGet(key))?.catalog
    if (prev?.items.length) throw new Error('El servidor IPTV envió un catálogo vacío')
    // no se guarda: se volverá a pedir dentro de un rato
    memory.set(key, { catalog, at: 0, tried: Date.now() })
    return catalog
  }
  memory.set(key, { catalog, at: Date.now(), tried: 0 })
  idbPut(key, catalog)
  return catalog
}

/**
 * Renueva un catálogo caducado en segundo plano y avisa a la interfaz. Al volver
 * a la app el móvil puede no tener red todavía: lo reintentamos un par de veces.
 */
function renew(pid: string, key: string, c: Creds, kind: Kind, retries = 2) {
  renewing++
  fetchCatalog(key, c, kind).finally(() => renewing--).then(
    () => self.postMessage({ event: 'catalog', pid }),
    () => {
      // si la lista se ha borrado entretanto, no la volvemos a descargar
      if (retries > 0) setTimeout(() => memory.has(key) && renew(pid, key, c, kind, retries - 1), 30000)
    },
  )
}

async function catalog(pid: string, c: Creds, kind: Kind, refresh = false): Promise<Catalog> {
  const key = `${pid}:${kind}:${VERSION}`
  const mem = memory.get(key)
  if (!refresh && mem) {
    // caducado: lo usamos ya y lo renovamos en segundo plano
    const now = Date.now()
    if (now - mem.at > TTL && now - mem.tried > RETRY) {
      mem.tried = now
      renew(pid, key, c, kind)
    }
    return mem.catalog
  }
  if (inflight.has(key)) return inflight.get(key)!
  const p = (async () => {
    if (!refresh) {
      const cached = await idbGet(key)
      if (cached) {
        const stale = Date.now() - cached.at > TTL
        saved.add(cached.catalog)
        memory.set(key, { catalog: cached.catalog, at: cached.at, tried: stale ? Date.now() : 0 })
        if (stale) renew(pid, key, c, kind)
        return cached.catalog
      }
    }
    return fetchCatalog(key, c, kind)
  })().finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

// ---------- resultados recientes ----------

/**
 * Al desplazarse se piden páginas de la misma lista: guardamos la lista ya
 * filtrada y ordenada para no repetir el trabajo con decenas de miles de títulos.
 */
const views = new WeakMap<Catalog, Map<string, unknown>>()
function cachedView<T>(cat: Catalog, key: string, make: () => T): T {
  let m = views.get(cat)
  if (!m) views.set(cat, (m = new Map()))
  if (m.has(key)) return m.get(key) as T
  const v = make()
  if (m.size >= 6) m.delete(m.keys().next().value!)
  m.set(key, v)
  return v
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
  | { op: 'forget'; pid: string }
  | { op: 'canStop' }
  | { op: 'versions'; pid: string; creds: Creds; kind: Kind; id: number }

async function handle(m: Msg): Promise<unknown> {
  switch (m.op) {
    case 'categories': {
      const cat = await catalog(m.pid, m.creds, m.kind, m.refresh)
      return { total: cat.items.length, categories: cat.categories }
    }
    case 'items': {
      const cat = await catalog(m.pid, m.creds, m.kind)
      const key = JSON.stringify(['items', m.category, m.lang, m.q, m.sort, m.genres, m.ratings, m.years])
      const list = cachedView(cat, key, () => {
        const l = filterItems(cat, m.category, m.lang, m)
        return m.q?.trim() ? search(l, m.q) : sortItems(l, m.sort)
      })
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
    case 'canStop':
      return !renewing && !inflight.size && [...memory.values()].every((m) => !m.catalog.items.length || saved.has(m.catalog))
    case 'forget': {
      const mine = (k: string) => k.startsWith(`${m.pid}:`)
      for (const k of [...memory.keys()]) if (mine(k)) memory.delete(k)
      await idbDelete(mine)
      return null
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
