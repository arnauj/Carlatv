// Qué se está viendo, por si el navegador recarga la página a mitad (el iPhone
// lo hace cuando se queda sin memoria): al arrancar de nuevo seguimos ahí en
// vez de volver al inicio. Se guarda solo durante la sesión: si cierras la app
// tú, la próxima vez se abre normal.
import type { PlayRequest } from './ctx'

const KEY = 'carlatv:playing'
const MAX_AGE = 5 * 60 * 1000

export function rememberPlaying(pid: string, req: PlayRequest, position?: number) {
  try {
    // la lista de canales puede ser enorme: solo hace falta para cambiar de canal
    const channels = req.channels && req.channels.length <= 300 ? req.channels : undefined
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
    forgetPlaying()
    return s && s.pid === pid && Date.now() - s.at < MAX_AGE ? s.req : null
  } catch {
    return null
  }
}
