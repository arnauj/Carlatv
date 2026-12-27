// Qué se está viendo, por si el navegador recarga la página a mitad (el iPhone
// lo hace cuando se queda sin memoria): al arrancar de nuevo seguimos ahí en
// vez de volver al inicio. Se guarda solo durante la sesión: si cierras la app
// tú, la próxima vez se abre normal.
import type { PlayRequest } from './ctx'
import { logCut } from './playlog'

const KEY = 'carlatv:playing'
const MAX_AGE = 5 * 60 * 1000
const LEFT = 'carlatv:left'

// una recarga normal avisa antes de irse; si el sistema cierra la página, no
window.addEventListener('pagehide', () => {
  try {
    sessionStorage.setItem(LEFT, '1')
  } catch {
    /* nada */
  }
})
window.addEventListener('pageshow', () => {
  // (al volver con la página aún viva, sigue abierta)
  try {
    if (document.querySelector('.player')) sessionStorage.removeItem(LEFT)
  } catch {
    /* nada */
  }
})

export function rememberPlaying(pid: string, req: PlayRequest, position?: number) {
  try {
    // la lista de canales puede ser enorme: solo hace falta para cambiar de canal
    const channels = req.channels && req.channels.length <= 300 ? req.channels : undefined
    sessionStorage.removeItem(LEFT)
    sessionStorage.setItem(KEY, JSON.stringify({ pid, at: Date.now(), req: { ...req, channels, resume: position ?? req.resume } }))
  } catch {
    /* sin espacio: no pasa nada */
  }
}

export function forgetPlaying() {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    /* nada */
  }
}

/** Lo que se estaba viendo antes de la recarga (una sola vez). */
export function takeInterrupted(pid: string): PlayRequest | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { pid: string; at: number; req: PlayRequest } | null
    const crashed = !sessionStorage.getItem(LEFT)
    forgetPlaying()
    if (!s || s.pid !== pid || Date.now() - s.at >= MAX_AGE) return null
    logCut(s.req.subtitle ?? s.req.title, s.req.resume ?? 0, crashed ? 'El sistema cerró la página (memoria) y se volvió a abrir' : 'La página se recargó')
    return { ...s.req, interrupted: crashed ? 'crash' : 'reload' }
  } catch {
    return null
  }
}
