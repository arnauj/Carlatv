// Actualización de la app instalada. En iPhone la PWA se queda en segundo
// plano y no vuelve a cargar: buscamos versión nueva al volver a la app.
import { registerSW } from 'virtual:pwa-register'

let reg: ServiceWorkerRegistration | undefined

/** Viendo un vídeo o escribiendo: no es momento de recargar. */
function busy() {
  if (document.querySelector('.player')) return true
  const a = document.activeElement
  return (a instanceof HTMLInputElement && a.type !== 'checkbox' && a.value !== '') || a instanceof HTMLTextAreaElement
}

let waiting = false
/** Recarga con la versión nueva en cuanto no moleste. */
function reloadWhenIdle() {
  if (!busy()) return location.reload()
  if (waiting) return
  waiting = true
  setInterval(() => !busy() && location.reload(), 3000)
}

/**
 * Tras publicar una versión, los trozos de la anterior ya no existen: si falla
 * la carga de uno, recargamos (una vez) para coger los nuevos.
 */
function recoverMissingChunks() {
  window.addEventListener('vite:preloadError', () => {
    // a mitad de un vídeo no recargamos: lo que ha fallado no hace falta para seguir viéndolo
    if ((document.querySelector<HTMLVideoElement>('.player video')?.currentTime ?? 0) > 0) return
    const KEY = 'carlatv:chunkreload'
    try {
      if (!navigator.onLine || Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) < 60000) return
      sessionStorage.setItem(KEY, String(Date.now()))
    } catch {
      return // sin almacenamiento no podemos evitar un bucle
    }
    location.reload()
  })
}

export function startUpdates() {
  recoverMissingChunks()
  registerSW({
    immediate: true,
    onNeedReload: reloadWhenIdle,
    onRegisteredSW(_url, r) {
      reg = r
      if (!r) return
      const check = () => r.update().catch(() => {})
      document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check())
      setInterval(check, 30 * 60 * 1000)
    },
  })
}

export const appVersion = __APP_VERSION__

/** Busca una versión nueva; si la hay, la app se recarga sola. */
export async function checkUpdate(): Promise<boolean> {
  if (!reg) return false
  await reg.update()
  return !!(reg.installing || reg.waiting)
}

/** Borra la copia guardada de la app (no tus listas ni ajustes) y recarga. */
export async function forceReload() {
  try {
    const regs = await navigator.serviceWorker?.getRegistrations()
    await Promise.all((regs ?? []).map((r) => r.unregister()))
    const keys = await caches.keys()
    await Promise.all(keys.filter((k) => k !== 'covers').map((k) => caches.delete(k)))
  } finally {
    location.reload()
  }
}
