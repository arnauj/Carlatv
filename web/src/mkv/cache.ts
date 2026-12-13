// Cabecera e índice (Cues) de cada .mkv ya abierto, guardados en el móvil.
// Al reanudar no hace falta volver a leerlos del proveedor: se salta
// directamente al punto guardado.
import type { MkvInfo } from './demux'

interface Entry {
  at: number
  info: MkvInfo
  cues: [number, number][]
}

const MAX = 80
let dbp: Promise<IDBDatabase> | null = null
function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open('carlatv-mkv', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('heads')
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
  return dbp
}

/** Clave sin usuario ni contraseña: servidor + tipo + id. */
export function cacheKey(url: string): string {
  try {
    const u = new URL(url)
    const m = u.pathname.match(/^\/(movie|series)\/[^/]+\/[^/]+\/(\d+\.\w+)$/)
    return m ? `${u.host}/${m[1]}/${m[2]}` : `${u.host}${u.pathname}`
  } catch {
    return url
  }
}

export async function getHead(url: string): Promise<Entry | undefined> {
  try {
    const d = await db()
    return await new Promise((resolve) => {
      const r = d.transaction('heads').objectStore('heads').get(cacheKey(url))
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => resolve(undefined)
    })
  } catch {
    return undefined
  }
}

export async function putHead(url: string, info: MkvInfo, cues: [number, number][]) {
  try {
    const d = await db()
    const st = d.transaction('heads', 'readwrite').objectStore('heads')
    st.put({ at: Date.now(), info, cues } satisfies Entry, cacheKey(url))
    // las más antiguas fuera
    const all = st.getAllKeys()
    all.onsuccess = () => {
      const keys = all.result
      if (keys.length <= MAX) return
      const t = d.transaction('heads', 'readwrite').objectStore('heads')
      const rq = t.getAll()
      rq.onsuccess = () => {
        const items = (rq.result as Entry[]).map((e, i) => [e.at, keys[i]] as const).sort((a, b) => a[0] - b[0])
        for (const [, k] of items.slice(0, items.length - MAX)) t.delete(k)
      }
    }
  } catch {
    /* sin espacio: da igual */
  }
}

export async function dropHead(url: string) {
  try {
    const d = await db()
    d.transaction('heads', 'readwrite').objectStore('heads').delete(cacheKey(url))
  } catch {
    /* nada */
  }
}

// El proveedor rechaza pedir por partes en su dirección principal (Safari manda
// antes una comprobación OPTIONS): lo recordamos para no volver a probarlo.
const NO_RANGE = 'carlatv:norange'
export function rangeRefused(url: string): boolean {
  try {
    return (localStorage.getItem(NO_RANGE) ?? '').split(' ').includes(new URL(url).host)
  } catch {
    return false
  }
}
export function markRangeRefused(url: string, refused: boolean) {
  try {
    const host = new URL(url).host
    const set = new Set((localStorage.getItem(NO_RANGE) ?? '').split(' ').filter(Boolean))
    if (refused) set.add(host)
    else set.delete(host)
    localStorage.setItem(NO_RANGE, [...set].join(' '))
  } catch {
    /* nada */
  }
}

// El proveedor redirige cada petición a su servidor de vídeo con un enlace
// temporal (token) y cuenta ese enlace como la única conexión permitida. Si al
// volver a abrir pidiéramos otro, chocaría con el anterior, que el proveedor
// tarda mucho en dar por cerrado. Guardamos el último enlace de cada vídeo para
// reutilizarlo: para el proveedor es la misma conexión.
const FINAL = 'carlatv:final'
const FINAL_TTL = 8 * 3600 * 1000
type Finals = Record<string, { u: string; t: number }>
function finals(): Finals {
  try {
    return JSON.parse(localStorage.getItem(FINAL) || '{}') as Finals
  } catch {
    return {}
  }
}
export function rememberFinal(orig: string, final: string) {
  if (!final || final === orig) return
  try {
    const f = finals()
    f[orig] = { u: final, t: Date.now() }
    const keep = Object.entries(f)
      .filter(([, v]) => Date.now() - v.t < FINAL_TTL)
      .sort((a, b) => b[1].t - a[1].t)
      .slice(0, 20)
    localStorage.setItem(FINAL, JSON.stringify(Object.fromEntries(keep)))
  } catch {
    /* nada */
  }
}
export function cachedFinal(orig: string): string | null {
  const v = finals()[orig]
  return v && Date.now() - v.t < FINAL_TTL ? v.u : null
}
export function forgetFinal(orig: string) {
  try {
    const f = finals()
    delete f[orig]
    localStorage.setItem(FINAL, JSON.stringify(f))
  } catch {
    /* nada */
  }
}
