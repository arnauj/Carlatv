// Actualización de la app instalada. En iPhone la PWA se queda en segundo
// plano y no vuelve a cargar: buscamos versión nueva al volver a la app.
import { registerSW } from 'virtual:pwa-register'

let reg: ServiceWorkerRegistration | undefined

export function startUpdates() {
  registerSW({
    immediate: true, // autoUpdate: al activarse la versión nueva se recarga sola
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
