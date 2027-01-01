// Conversor .mkv → HLS del hosting (hls.php, junto a la app en Hostalia).
// AirPlay no puede enviar al Apple TV el .mkv que el iPhone convierte en el
// navegador: le damos en su lugar esta lista HLS, que el Apple TV sí abre.

import type { Track } from './mkv/demux'

let available: boolean | null = null
let probing: Promise<boolean> | null = null

/** Comprueba (una vez) si hls.php está publicado junto a la app. */
export function probeHls(): Promise<boolean> {
  if (available !== null) return Promise.resolve(available)
  if (!probing) {
    probing = fetch(new URL('hls.php?a=ping', location.href), { cache: 'no-store' })
      .then(async (r) => r.ok && (await r.json()).hls === 1)
      .catch(() => false)
      .then((ok) => (available = ok))
  }
  return probing
}

/** La comprobación ya ha terminado (con o sin conversor). */
export const hlsKnown = () => available !== null

/** Dirección HLS absoluta para un .mkv del proveedor, o null si no se puede. */
export function hlsUrlFor(src: string): string | null {
  if (!available) return null
  let u: URL
  try {
    u = new URL(src)
  } catch {
    return null
  }
  if (!/^\/(movie|series)\/[^/]+\/[^/]+\/\d+\.mkv$/.test(u.pathname)) return null
  const b64 = btoa(u.href).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return new URL(`hls.php?u=${b64}`, location.href).href
}

// ---------- ver el .mkv a través del hosting (sin AirPlay) ----------

/** hasta cuándo no insistir con el hosting, tras un fallo */
let brokenUntil = 0
export const hostBroken = () => Date.now() < brokenUntil
export const markHostBroken = () => void (brokenUntil = Date.now() + 30 * 60 * 1000)

export const withAudio = (url: string, lang: string, track: number | null) =>
  url + (/^[a-z]{2}$/.test(lang) ? `&lang=${lang}` : '') + (track ? `&audio=${track}` : '')

export interface HostInfo {
  tracks: Pick<Track, 'number' | 'type' | 'codec' | 'name' | 'language' | 'channels'>[]
  audio: number | null
}
export async function hostInfo(url: string, signal: AbortSignal): Promise<HostInfo> {
  const r = await fetch(`${url}&a=info`, { cache: 'no-store', signal })
  if (!r.ok) throw new Error((await r.text()).slice(0, 120))
  return r.json()
}

/** Subtítulos [inicio, fin, texto] de lo que el hosting ya ha leído. */
export async function hostCues(url: string, track: number, from: number, to: number, signal: AbortSignal): Promise<[number, number, string][]> {
  const r = await fetch(`${url}&a=cues&t=${track}&from=${Math.max(0, Math.floor(from))}&to=${Math.ceil(to)}`, { cache: 'no-store', signal })
  return r.ok ? r.json() : []
}
