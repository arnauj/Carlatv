// Qué se está viendo, por si la app se cierra o se recarga a mitad (el iPhone lo
// hace cuando se queda sin memoria): al arrancar de nuevo seguimos ahí en vez de
// volver al inicio. Si la cierras tú, la próxima vez se abre normal.
//
// sessionStorage sobrevive a una recarga; localStorage, además, a que el sistema
// cierre la app entera. Para salir de la app primero hay que ocultarla: si la
// última señal es de la app a la vista, no la has cerrado tú.
import type { PlayRequest } from './ctx'
import { cuts, logCut, markKilled } from './playlog'

const KEY = 'carlatv:playing'
const LEFT = 'carlatv:left'
const MAX_AGE = 5 * 60 * 1000
/** tras un cierre completo se tarda más en volver a abrirla */
const MAX_AGE_CLOSED = 15 * 60 * 1000

interface Beat {
  pid: string
  at: number
  hidden: boolean
  paused: boolean
  info?: string
  req: PlayRequest
}

const quiet = (f: () => void) => {
  try {
    f()
  } catch {
    /* sin almacenamiento: no pasa nada */
  }
}
const read = (s: Storage): Beat | null => {
  try {
    return JSON.parse(s.getItem(KEY) ?? 'null') as Beat | null
  } catch {
    return null
  }
}

/** con la app instalada solo hay una abierta: lo guardado no puede ser de otra pestaña */
const installed = () =>
  (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches

// una recarga normal avisa antes de irse; si el sistema cierra la página, no
window.addEventListener('pagehide', () => quiet(() => sessionStorage.setItem(LEFT, '1')))
window.addEventListener('pageshow', () => {
  // (al volver con la página aún viva, sigue abierta)
  quiet(() => document.querySelector('.player') && sessionStorage.removeItem(LEFT))
})
document.addEventListener('visibilitychange', () => {
  if (!document.querySelector('.player')) return
  quiet(() => {
    const b = read(localStorage)
    if (b) localStorage.setItem(KEY, JSON.stringify({ ...b, at: Date.now(), hidden: document.hidden }))
  })
})

export function rememberPlaying(pid: string, req: PlayRequest, now: { position?: number; paused: boolean; info?: string }) {
  // la lista de canales puede ser enorme: solo hace falta para cambiar de canal
  const channels = req.channels && req.channels.length <= 300 ? req.channels : undefined
  const beat: Beat = { pid, at: Date.now(), hidden: document.hidden, paused: now.paused, info: now.info, req: { ...req, channels, resume: now.position ?? req.resume } }
  const text = JSON.stringify(beat)
  quiet(() => {
    sessionStorage.removeItem(LEFT)
    sessionStorage.setItem(KEY, text)
  })
  if (installed()) quiet(() => localStorage.setItem(KEY, text))
}

export function forgetPlaying() {
  quiet(() => sessionStorage.removeItem(KEY))
  if (installed()) quiet(() => localStorage.removeItem(KEY))
}

/** Lo que se estaba viendo antes de la recarga o el cierre (una sola vez). */
export function takeInterrupted(pid: string): PlayRequest | null {
  const same = read(sessionStorage)
  const closed = !same && installed() ? read(localStorage) : null
  let left = false
  quiet(() => (left = !!sessionStorage.getItem(LEFT)))
  const b = same ?? closed
  forgetPlaying()
  if (!b?.req || b.pid !== pid) return null
  const age = Date.now() - b.at
  // si se acaba de cerrar otra vez nada más volver, no insistimos con el mismo vídeo
  const last = cuts()[0]
  const again = !!last?.why.startsWith('El sistema cerró') && b.at - last.at < 60000
  const log = (why: string) => logCut(b.req.subtitle ?? b.req.title, b.req.resume ?? 0, b.info ? `${why} (${b.info})` : why, b.at)
  if (same) {
    if (age >= MAX_AGE) return null
    log(left ? 'La página se recargó' : 'El sistema cerró la página (memoria) y se volvió a abrir')
    if (!left) markKilled()
    if (!left && again) return null
    return { ...b.req, interrupted: left ? 'reload' : 'crash' }
  }
  if (b.hidden) {
    if (!b.paused) log('La app se cerró en segundo plano (el sistema, o tú)')
    return null
  }
  log('El sistema cerró la app entera mientras la usabas')
  markKilled()
  return age < MAX_AGE_CLOSED && !again ? { ...b.req, interrupted: 'crash' } : null
}
