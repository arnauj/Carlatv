// Enviar a un televisor con CarlaTV abierto (Android TV, Google TV, Fire TV...).
//
// Los televisores Android no reciben AirPlay y una web de iPhone no puede usar
// Chromecast, así que hacemos nuestro propio «enviar a la tele»: la tele abre
// CarlaTV en su navegador (#/receptor) y muestra un código; el móvil le manda
// por sala.php (junto a la app en el hosting) qué ver y hace de mando.
// La tele descarga el vídeo ella misma, con la conexión de casa.

import type { PlayRequest } from './ctx'
import type { Playlist } from './store'

const api = (q: string) => new URL(`sala.php?${q}`, location.href).href

async function call<T>(q: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(api(q), {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'text/plain' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    signal,
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(j.error || `Error ${r.status}`), { status: r.status })
  return j as T
}

// ---------- ¿está el relé junto a la app? ----------
let avail: Promise<boolean> | null = null
export function tvLinkAvailable(): Promise<boolean> {
  avail ??= call<{ sala?: number }>('a=ping')
    .then((j) => j.sala === 1)
    .catch(() => false)
  return avail
}

// ---------- mensajes ----------
export type TvMsg =
  | { type: 'pair'; playlist: Pick<Playlist, 'name' | 'url' | 'username' | 'password'> }
  | { type: 'play'; req: PlayRequest & { src?: string | null; alt?: string } }
  | { type: 'cmd'; cmd: 'toggle' | 'play' | 'pause' | 'seek' | 'stop'; t?: number }

export interface TvStatus {
  /** qué se está viendo (kind:id) */
  key: string | null
  title?: string
  pos: number
  dur: number
  paused: boolean
  waiting: boolean
  error?: string | null
  at?: number
}

// ---------- lado del móvil ----------
export interface LinkedTv {
  code: string
  name: string
}
const LINK_KEY = 'carlatv:tv'
export function linkedTv(): LinkedTv | null {
  try {
    return JSON.parse(localStorage.getItem(LINK_KEY) || 'null')
  } catch {
    return null
  }
}
export function forgetTv() {
  localStorage.removeItem(LINK_KEY)
}

export async function tvState(code: string) {
  return call<{ name: string; online: boolean; status: TvStatus | null }>(`a=state&c=${code}`)
}

export async function sendTv(code: string, msg: TvMsg) {
  return call<{ seq: number }>(`a=send&c=${code}`, msg)
}

const pairMsg = (p: Playlist): TvMsg => ({ type: 'pair', playlist: { name: p.name, url: p.url, username: p.username, password: p.password } })

/** Vincula la tele del código y le pasa la lista (una vez). */
export async function pairTv(code: string, playlist: Playlist): Promise<LinkedTv> {
  code = code.replace(/\D/g, '')
  if (code.length !== 6) throw new Error('El código de la tele tiene 6 cifras.')
  const st = await tvState(code)
  if (!st.online) throw new Error('La tele no responde. Comprueba que tiene CarlaTV abierto en la pantalla del código.')
  await sendTv(code, pairMsg(playlist))
  const tv = { code, name: st.name }
  localStorage.setItem(LINK_KEY, JSON.stringify(tv))
  return tv
}

/**
 * Manda un vídeo a la tele. Antes le pasa la lista de la que sale: los números
 * de canal y de película son de cada lista, y la tele podría tener otra activa.
 */
export async function playOnTv(code: string, playlist: Playlist, req: Extract<TvMsg, { type: 'play' }>['req']) {
  await sendTv(code, pairMsg(playlist))
  await sendTv(code, { type: 'play', req })
}

/** Lo que se manda a la tele (sin la lista de canales, que puede ser enorme). */
export function slimRequest(r: PlayRequest, resume?: number): PlayRequest {
  const { channels, next, ...rest } = r
  return {
    ...rest,
    resume: resume && resume > 5 ? resume : undefined,
    next: next ? { ...next, next: undefined, channels: undefined } : undefined,
    channels: channels && channels.length <= 400 ? channels : undefined,
  }
}

// ---------- lado de la tele ----------
const RX_KEY = 'carlatv:receiver'
interface RxSession {
  code: string
  token: string
}

export const tvName = () =>
  /AFT|Fire ?TV/i.test(navigator.userAgent) ? 'Fire TV' : /Android/i.test(navigator.userAgent) ? 'Android TV' : 'Televisor'

async function session(fresh = false): Promise<RxSession> {
  if (!fresh) {
    try {
      const s = JSON.parse(localStorage.getItem(RX_KEY) || 'null') as RxSession | null
      if (s?.code && s.token) return s
    } catch {
      /* nueva */
    }
  }
  const s = await call<RxSession>('a=new', { name: tvName() })
  localStorage.setItem(RX_KEY, JSON.stringify(s))
  return s
}

/**
 * Escucha órdenes del móvil. Devuelve una función para parar.
 * onCode: código a mostrar en pantalla; onMsg: cada orden recibida.
 */
export function startReceiver(onCode: (code: string) => void, onMsg: (m: TvMsg) => void, onError: (e: string | null) => void) {
  let stopped = false
  const ctl = new AbortController()
  let current: RxSession | null = null
  ;(async () => {
    let after = 0
    let fails = 0
    let fresh = false
    while (!stopped) {
      try {
        if (!current) {
          current = await session(fresh)
          fresh = false
          onCode(current.code)
          after = 0
        }
        const r = await call<{ msgs: (TvMsg & { seq: number })[]; last: number }>(
          `a=poll&c=${current.code}&k=${current.token}&after=${after}`,
          undefined,
          ctl.signal,
        )
        // la primera vez descartamos órdenes antiguas, salvo el emparejamiento
        const first = after === 0
        for (const m of r.msgs) if (!first || m.type === 'pair' || Date.now() / 1000 - ((m as { at?: number }).at ?? 0) < 30) onMsg(m)
        after = Math.max(after, r.last)
        fails = 0
        onError(null)
      } catch (e) {
        if (stopped) return
        if ((e as { status?: number }).status === 404) {
          // sala caducada: otra nueva (con otro código)
          current = null
          fresh = true
          continue
        }
        fails++
        if (fails > 2) onError('Sin conexión con CarlaTV. Reintentando…')
        await new Promise((ok) => setTimeout(ok, Math.min(15000, 1000 * fails)))
      }
    }
  })()
  return {
    stop() {
      stopped = true
      ctl.abort()
    },
    /** publica el estado para el mando del móvil */
    status(st: TvStatus) {
      if (!current) return
      call(`a=status&c=${current.code}&k=${current.token}`, st).catch(() => {})
    },
  }
}

// ---------- mando ↔ reproductor de la tele ----------
// El reproductor de la tele escucha estas órdenes y publica su estado.
export const REMOTE_EVENT = 'carlatv:remote'
export const STATUS_EVENT = 'carlatv:status'
export let isReceiver = false
export const setReceiver = (on: boolean) => (isReceiver = on)
