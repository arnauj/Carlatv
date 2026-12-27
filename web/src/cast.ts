// Enviar a Chromecast con el SDK web de Google Cast.
// Solo existe en Chrome (Android y escritorio) y en páginas HTTPS: ni Safari
// ni Chrome de iPhone lo ofrecen.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any
declare global {
  interface Window {
    __onGCastApiAvailable?: (ok: boolean) => void
    cast?: Any
    chrome?: Any
  }
}

export interface CastMedia {
  url: string
  contentType: string
  title: string
  subtitle?: string
  image?: string | null
  startTime?: number
  live?: boolean
}

export interface CastState {
  available: boolean
  connected: boolean
  device: string | null
  playing: boolean
  time: number
  duration: number
}

let loading: Promise<boolean> | null = null
let player: Any = null
let controller: Any = null
const listeners = new Set<(s: CastState) => void>()
let state: CastState = { available: false, connected: false, device: null, playing: false, time: 0, duration: 0 }

function emit(patch: Partial<CastState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l(state))
}

export const castSupported = () =>
  typeof window !== 'undefined' &&
  isSecureContext &&
  /Chrome\//.test(navigator.userAgent) &&
  !/iPhone|iPad|iPod|CriOS|Edg\//.test(navigator.userAgent)

/** Carga el SDK (una vez) y empieza a buscar dispositivos. */
export function initCast(): Promise<boolean> {
  if (!castSupported()) return Promise.resolve(false)
  loading ??= new Promise<boolean>((resolve) => {
    window.__onGCastApiAvailable = (ok) => {
      if (!ok || !window.cast?.framework) return resolve(false)
      const fw = window.cast.framework
      const ctx = fw.CastContext.getInstance()
      ctx.setOptions({
        receiverApplicationId: window.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
        autoJoinPolicy: window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
      })
      player = new fw.RemotePlayer()
      controller = new fw.RemotePlayerController(player)
      const sync = () =>
        emit({
          connected: !!player.isConnected,
          device: ctx.getCurrentSession()?.getCastDevice()?.friendlyName ?? null,
          playing: player.isConnected && !player.isPaused,
          time: player.currentTime || 0,
          duration: player.duration || 0,
        })
      controller.addEventListener(fw.RemotePlayerEventType.ANY_CHANGE, sync)
      ctx.addEventListener(fw.CastContextEventType.CAST_STATE_CHANGED, (e: Any) => {
        emit({ available: e.castState !== fw.CastState.NO_DEVICES_AVAILABLE })
        sync()
      })
      emit({ available: ctx.getCastState() !== fw.CastState.NO_DEVICES_AVAILABLE })
      resolve(true)
    }
    const s = document.createElement('script')
    s.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1'
    s.onerror = () => resolve(false)
    document.head.appendChild(s)
  })
  return loading
}

export function onCast(l: (s: CastState) => void) {
  listeners.add(l)
  l(state)
  return () => void listeners.delete(l)
}

/** Abre el selector de dispositivos de Chrome. */
export async function requestCast(): Promise<boolean> {
  if (!(await initCast())) return false
  try {
    await window.cast.framework.CastContext.getInstance().requestSession()
    return true
  } catch {
    return false // el usuario cerró el selector
  }
}

export async function castLoad(m: CastMedia) {
  const c = window.chrome.cast
  const session = window.cast.framework.CastContext.getInstance().getCurrentSession()
  if (!session) throw new Error('No hay ningún dispositivo conectado')
  const info = new c.media.MediaInfo(m.url, m.contentType)
  info.streamType = m.live ? c.media.StreamType.LIVE : c.media.StreamType.BUFFERED
  if (/mpegurl/i.test(m.contentType)) info.hlsSegmentFormat = c.media.HlsSegmentFormat.TS
  const meta = new c.media.GenericMediaMetadata()
  meta.title = m.title
  if (m.subtitle) meta.subtitle = m.subtitle
  if (m.image) meta.images = [new c.Image(m.image)]
  info.metadata = meta
  const req = new c.media.LoadRequest(info)
  req.autoplay = true
  if (!m.live && m.startTime) req.currentTime = m.startTime
  const err = await session.loadMedia(req)
  if (err) throw new Error(`El televisor no pudo abrir el vídeo (${err})`)
}

export const castToggle = () => controller?.playOrPause()
/** Pausa (nunca pone en marcha, como haría alternar). */
export function castPause() {
  if (player?.isConnected && !player.isPaused) controller?.playOrPause()
}
export function castSeek(t: number) {
  if (!player || !controller) return
  player.currentTime = Math.max(0, t)
  controller.seek()
}
export function castStop() {
  window.cast?.framework.CastContext.getInstance().endCurrentSession(true)
}
