// Reproduce un .mkv en <video> sin servidor: lo descarga por partes,
// lo re-empaqueta a MP4 fragmentado y lo pasa a (Managed)MediaSource.
// Así funciona en iPhone (iOS 17.1+), donde Safari no abre .mkv.

import { ClusterParser, HttpError, loadCues, openMkv, openMkvStream, rangeFetch, resolveFinal, timeLimit, type MkvInfo, type MkvStream, type Sample, type Track } from './demux'
import { fragment, muxTrack, type FragSample, type MuxTrack } from './fmp4'
import { cachedFinal, dropHead, forgetFinal, getHead, markRangeRefused, putHead, rangeRefused } from './cache'

type MS = typeof MediaSource
const MSClass: MS | undefined =
  (globalThis as unknown as { ManagedMediaSource?: MS }).ManagedMediaSource ?? globalThis.MediaSource

export const mseAvailable = () => !!MSClass

/** iPhone y iPad: si la página gasta demasiada memoria, el sistema la cierra a mitad de la película */
const small = 'ManagedMediaSource' in globalThis
const AHEAD = small ? 35 : 90 // segundos de búfer por delante
const BEHIND = small ? 10 : 30 // segundos que conservamos por detrás
/** memoria que dejamos ocupar al búfer por delante (un 4K llenaría la del iPhone con 90 s) */
const AHEAD_BYTES = small ? 30e6 : 120e6
/** sin recibir nada en este tiempo, la conexión se da por perdida */
const IDLE = 20000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** La siguiente parte de la descarga, sin esperar para siempre a una conexión colgada. */
async function readTimed(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let timer = 0
  const limit = new Promise<never>((_, rej) => {
    timer = window.setTimeout(() => rej(new Error('El proveedor ha dejado de enviar el vídeo.')), IDLE)
  })
  try {
    return await Promise.race([reader.read(), limit])
  } finally {
    clearTimeout(timer)
  }
}

/** Fallo al convertir o pasar el vídeo al navegador: repetir la descarga no lo arregla. */
class MediaFailure extends Error {}

class Lane {
  sb: SourceBuffer | null = null
  mux: MuxTrack | null = null
  queue: Uint8Array[] = []
  pending: FragSample[] = []
  // vídeo
  gop: Sample[] = []
  lastDur = 3750
  /** instantes de los fotogramas clave ya enviados al búfer (para recortarlo por ahí) */
  keys: number[] = []
  // audio
  nextDts: number | null = null
  /** muestras vistas (para saber cuándo podemos configurar los búferes) */
  seen = 0
  /** descartar muestras (mientras se reintenta un salto) */
  ignore = false
  track: Track
  id: number
  constructor(track: Track, id: number) {
    this.track = track
    this.id = id
  }
  reset() {
    this.ignore = false
    // la cabecera va siempre delante: puede que la anterior no llegara a entrar
    this.queue = this.mux ? [this.mux.init] : []
    this.pending = []
    this.gop = []
    this.nextDts = null
  }
}

export interface MkvPlayerEvents {
  /** duración conocida por la ficha, por si el fichero no la trae */
  durationHint?: number | null
  /** `decode`: ha fallado el vídeo en sí (no la conexión) */
  onError: (message: string, decode?: boolean) => void
  onWarning?: (message: string) => void
  /** lista HLS del mismo vídeo para AirPlay (el Apple TV no abre .mkv) */
  airplayUrl?: string | null
  /** Safari ha pasado el vídeo al Apple TV (con la lista HLS) */
  onRemote?: () => void
  /** vuelve al iPhone y la conversión local ya no sirve: hay que empezar otra en `t` */
  onLocalAgain?: (t: number) => void
  /** pista de audio elegida (número de pista); si no, por idioma */
  audioTrack?: number | null
  /** idioma de audio preferido ("spa", "eng"…) */
  audioLang?: string | null
  /** el vídeo suena en silencio: ninguna pista de audio es compatible */
  onNoAudio?: () => void
  /** pistas disponibles, al abrir el fichero */
  onTracks?: (audio: Track[], subs: Track[], selectedAudio: number | null) => void
  /** un subtítulo (texto ya limpio) */
  onCue?: (track: number, start: number, end: number, text: string) => void
}

/** "spa", "es", "es-ES", "esp"… → "es" */
/** ¿Puede este navegador reproducir el sonido de esta pista (tal cual, sin recodificar)? */
export function audioSupported(codec: string): boolean {
  const mime = codec.startsWith('A_AAC')
    ? 'mp4a.40.2'
    : codec === 'A_AC3'
      ? 'ac-3'
      : codec === 'A_EAC3'
        ? 'ec-3'
        : codec === 'A_MPEG/L3'
          ? 'mp4a.6B'
          : null
  if (!mime) return false
  try {
    return !!MSClass?.isTypeSupported(`audio/mp4; codecs="${mime}"`)
  } catch {
    return false
  }
}

const LANG_NAMES: Record<string, string> = { es: 'español', en: 'inglés', fr: 'francés', it: 'italiano', de: 'alemán', pt: 'portugués', ca: 'catalán', ja: 'japonés' }
const audioName = (codec: string) => codec.replace(/^A_/, '').replace('TRUEHD', 'TrueHD (Dolby Atmos)').replace(/^DTS.*/, 'DTS')

export function langCode(l: string | null | undefined): string {
  const x = (l ?? '').toLowerCase()
  if (/^(spa|es|esp|cas)/.test(x)) return 'es'
  if (/^(eng|en)/.test(x)) return 'en'
  if (/^(fre|fra|fr)/.test(x)) return 'fr'
  if (/^(ger|deu|de)/.test(x)) return 'de'
  if (/^(ita|it)/.test(x)) return 'it'
  if (/^(por|pt)/.test(x)) return 'pt'
  if (/^(cat|ca)/.test(x)) return 'ca'
  return x.slice(0, 2)
}

/** Texto de un bloque de subtítulos de Matroska → texto para VTTCue. */
export function subtitleText(codec: string, data: Uint8Array): string {
  let t = new TextDecoder().decode(data)
  if (/ASS|SSA/.test(codec)) {
    // ReadOrder, Layer, Style, Name, MarginL, MarginR, MarginV, Effect, Text
    const parts = t.split(',')
    t = parts.length >= 9 ? parts.slice(8).join(',') : t
    t = t.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ')
  }
  return t
    .replace(/<(?!\/?[biu]>)[^>]*>/gi, '')
    .replace(/\r/g, '')
    .trim()
}

export class MkvPlayer {
  private video: HTMLVideoElement
  private url: string
  /** dirección original (la del proveedor, antes de redirigir) */
  private origUrl: string
  private ev: MkvPlayerEvents
  private ms: MediaSource
  private objectUrl: string
  private info!: MkvInfo
  private lanes: Lane[] = []
  /** pistas de subtítulos de texto */
  private subs: Track[] = []
  private cues: Promise<[number, number][]> | null = null
  private ctrl: AbortController | null = null
  private loop: Promise<void> | null = null
  private destroyed = false
  /** ya se ha avisado de un error: el reproductor montará otra conversión */
  private failed = false
  private ready = false
  private eof = false
  private started = false
  private onSeeking = () => this.seek(this.video.currentTime)
  /** se está viendo por AirPlay: el receptor descarga su propia copia */
  private remote = false
  private wireless() {
    return !!(this.video as HTMLVideoElement & { webkitCurrentPlaybackTargetIsWireless?: boolean }).webkitCurrentPlaybackTargetIsWireless
  }
  /** el vídeo se está reproduciendo con la lista HLS (AirPlay) y no con la conversión local */
  private switchedAway() {
    if (!this.ev.airplayUrl) return false
    return this.remote || this.wireless() || (!!this.video.currentSrc && this.video.currentSrc !== this.objectUrl)
  }
  private goRemote() {
    if (this.remote || this.destroyed) return
    // el proveedor solo admite una conexión: dejamos de descargar aquí
    this.remote = true
    clearTimeout(this.seekTimer)
    this.ctrl?.abort()
    this.ev.onRemote?.()
  }
  private holdTimer = 0
  /** Antes de abrir el selector de AirPlay: soltamos la conexión con el proveedor
   *  (solo admite una) para que el receptor pueda usarla. Si no se elige nada,
   *  seguimos descargando al rato. */
  holdForAirplay(ms = 15000) {
    if (this.remote || this.destroyed) return
    if (ms > 0) this.ctrl?.abort()
    clearTimeout(this.holdTimer)
    this.holdTimer = window.setTimeout(() => {
      if (!this.remote && !this.destroyed && !this.wireless()) this.run(this.video.currentTime).catch(this.failWith)
    }, ms)
  }
  private onWireless = () => {
    if (this.wireless()) this.goRemote()
    else if (this.remote) {
      this.remote = false
      const t = this.video.currentTime
      if (this.ms.readyState === 'closed' || this.video.currentSrc !== this.objectUrl) this.ev.onLocalAgain?.(t)
      else this.run(t).catch(this.failWith)
    }
  }
  /** salto sin índice: comprobamos dónde hemos caído y afinamos */
  private probe: { target: number; pos: number; iter: number } | null = null
  /** modo flujo: el proveedor no deja pedir por partes (Range), se lee de principio a fin */
  private streamMode = false
  private opened: MkvStream | null = null
  /** en modo flujo: descartamos hasta llegar a este instante */
  private skipTo: number | null = null
  /** último instante de vídeo analizado (cabeza de la descarga) */
  private headPts = 0
  /** tras descartar: el fotograma clave puede quedar justo después del instante pedido */
  private jumpTo: number | null = null

  constructor(video: HTMLVideoElement, url: string, ev: MkvPlayerEvents) {
    this.video = video
    this.url = url
    this.origUrl = url
    this.ev = ev
    this.ms = new MSClass!()
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', this.onWireless)
    this.ms.addEventListener('sourceclose', () => {
      if (this.destroyed) return
      // el iPhone la cierra también por su cuenta (falta de memoria, un rato en segundo plano…)
      this.fail('El navegador ha cerrado el vídeo.')
    })
    const iv = window.setInterval(() => this.checkStall(), 1000)
    this.cleanup.push(() => clearInterval(iv))
    this.objectUrl = URL.createObjectURL(this.ms)
    if ('ManagedMediaSource' in globalThis && ev.airplayUrl) {
      // Safari reproduce aquí la primera fuente y, al elegir AirPlay, pasa la
      // segunda (HLS) al receptor.
      video.removeAttribute('src')
      video.disableRemotePlayback = false
      const local = document.createElement('source')
      local.type = 'video/mp4'
      local.src = this.objectUrl
      const remote = document.createElement('source')
      remote.type = 'application/x-mpegURL'
      remote.src = ev.airplayUrl
      local.dataset.mkv = remote.dataset.mkv = '1'
      video.append(local, remote)
      video.load()
    } else {
      if ('ManagedMediaSource' in globalThis) video.disableRemotePlayback = true
      video.src = this.objectUrl
    }
  }

  /** para el registro de cortes: qué hay en el búfer y cuánto pesa el vídeo */
  get stats() {
    const span = this.headPts - this.feedStart
    const mbps = span > 5 ? ((this.fed / span) * 8) / 1e6 : 0
    return `búfer ${Math.round(this.bufferedAhead())} s${mbps ? `, ${mbps.toFixed(1)} Mb/s` : ''}`
  }

  private awayTimer = 0
  /** Error sin arreglo aquí: se suelta la conexión y se avisa (una sola vez). */
  private fail(message: string, decode = false) {
    if (this.destroyed || this.failed) return
    // al pasar a AirPlay Safari cierra la conversión local: sus errores no cuentan
    if (this.remote || this.wireless()) return this.goRemote()
    if (this.switchedAway()) {
      // Safari ha saltado a la lista HLS. Si es por AirPlay lo dirá enseguida; si no,
      // ha perdido la conversión local y hay que rehacerla (antes se quedaba parado)
      if (this.awayTimer) return
      this.ctrl?.abort()
      this.awayTimer = window.setTimeout(() => {
        this.awayTimer = 0
        if (this.destroyed || this.failed || this.remote) return
        if (this.wireless()) return this.goRemote()
        this.giveUp(`${message} Safari cambió a la versión de AirPlay.`, decode)
      }, 1500)
      return
    }
    this.giveUp(message, decode)
  }
  private giveUp(message: string, decode: boolean) {
    this.failed = true
    clearTimeout(this.seekTimer)
    clearTimeout(this.holdTimer)
    this.ctrl?.abort()
    this.ev.onError(message, decode)
  }
  private failWith = (e: unknown) => this.fail(describe(e), e instanceof MediaFailure)

  async start(at = 0) {
    // ya estaba conectado a un Apple TV: Safari usa directamente la lista HLS
    if (this.ev.airplayUrl && this.wireless()) {
      this.goRemote()
      return
    }
    // si el proveedor no manda nada, avisamos en vez de dejar la rueda girando
    const watchdog = window.setTimeout(() => {
      if (!this.ready && !this.destroyed && !this.remote)
        this.fail(
          'El proveedor no envía el vídeo. Suele pasar si tu única conexión sigue ocupada (otro dispositivo, o una reproducción anterior que no se cerró): espera un minuto y pulsa Reintentar.',
        )
    }, 30000)
    this.cleanup.push(() => clearTimeout(watchdog))
    try {
      await new Promise<void>((res) =>
        this.ms.readyState === 'open' ? res() : this.ms.addEventListener('sourceopen', () => res(), { once: true }),
      )
      await this.reuseFinal()
      if (this.destroyed) return
      const cached = await this.openFromCache()
      if (this.destroyed) return
      try {
        if (cached) {
          /* listo: cabecera e índice del móvil */
        } else if (rangeRefused(this.url)) {
          // ya sabemos que la dirección principal no deja pedir por partes
          throw new TypeError('range')
        } else {
          this.info = await openMkv(this.url)
          // a partir de aquí, directamente al servidor de vídeo (el mismo enlace)
          if (this.url === this.origUrl) this.url = cachedFinal(this.origUrl) ?? this.url
        }
      } catch (e) {
        // Safari manda una comprobación previa (OPTIONS) por la cabecera Range y
        // algunos proveedores la rechazan: probamos una petición normal.
        if (!(e instanceof TypeError) && !(e instanceof HttpError && e.status === 200)) throw e
        if (this.destroyed) return
        if (!(e instanceof TypeError && e.message === 'range')) markRangeRefused(this.url, true)
        this.opened = await openMkvStream(this.url)
        this.info = this.opened.info
        this.streamMode = true
        // La comprobación previa falló en la dirección del proveedor, pero puede
        // que el servidor al que redirige sí permita pedir por partes.
        const final = this.opened.finalUrl
        if (final !== this.url && !this.destroyed) {
          await this.opened.reader.cancel().catch(() => {})
          this.opened = null
          await sleep(150)
          try {
            this.info = await openMkv(final)
            this.url = final
            this.streamMode = false
          } catch {
            if (this.destroyed) return
            await sleep(500)
            this.opened = await openMkvStream(this.origUrl)
            this.info = this.opened.info
          }
        }
      }
      if (this.destroyed || this.failed) return this.opened?.reader.cancel().catch(() => {})
      if (!(this.info.duration > 0) && this.ev.durationHint) this.info.duration = this.ev.durationHint
      if (this.info.duration > 0) this.ms.duration = this.info.duration

      const video = this.info.tracks.find((t) => t.type === 'video')
      const audios = this.info.tracks.filter((t) => t.type === 'audio')
      const want = langCode(this.ev.audioLang || 'es')
      const lang = (t: Track) => langCode(t.language) === want
      const ok = (t: Track) => audioSupported(t.codec)
      // preferimos una pista que suene: del idioma elegido y, si en ese idioma
      // no hay ninguna compatible (TrueHD, DTS…), otra que sí lo sea
      const chosen = audios.find((t) => t.number === this.ev.audioTrack)
      const audio =
        chosen ??
        audios.find((t) => lang(t) && ok(t)) ??
        audios.find((t) => t.isDefault && ok(t)) ??
        audios.find(ok) ??
        audios.find(lang) ??
        audios.find((t) => t.isDefault) ??
        audios[0]
      const wanted = audios.find(lang)
      if (!chosen && audio && wanted && !lang(audio))
        this.ev.onWarning?.(
          `El audio en ${LANG_NAMES[want] ?? want} es ${audioName(wanted.codec)} y este dispositivo no lo reproduce: suena en ${LANG_NAMES[langCode(audio.language)] ?? 'otro idioma'}.`,
        )
      if (!video) throw new Error('El vídeo no tiene pista de imagen')
      this.lanes = [new Lane(video, 1), ...(audio ? [new Lane(audio, 2)] : [])]
      this.subs = this.info.tracks.filter((t) => t.type === 'subtitle')
      this.ev.onTracks?.(audios, this.subs, audio?.number ?? null)

      this.video.addEventListener('seeking', this.onSeeking)
      await this.run(at)
    } catch (e) {
      if (this.destroyed) return
      this.fail(e instanceof TypeError ? await diagnoseBlocked(this.url) : describe(e))
    }
  }

  private cleanup: (() => void)[] = []

  destroy() {
    this.destroyed = true
    this.cleanup.forEach((f) => f())
    clearTimeout(this.awayTimer)
    clearTimeout(this.seekTimer)
    clearTimeout(this.holdTimer)
    this.video.disableRemotePlayback = false // vuelve a permitir AirPlay en otros vídeos
    this.ctrl?.abort()
    this.video.removeEventListener('seeking', this.onSeeking)
    this.video.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', this.onWireless)
    try {
      this.video.querySelectorAll('source[data-mkv]').forEach((s) => s.remove())
      this.video.removeAttribute('src')
      this.video.load()
    } catch {
      /* nada */
    }
    URL.revokeObjectURL(this.objectUrl)
  }

  // ---------- descarga y análisis ----------

  private async positionFor(t: number): Promise<{ pos: number; sync: boolean }> {
    if (t <= 0.5) return { pos: this.info.firstCluster, sync: false }
    const cues = await this.ensureCues()
    if (cues.length) {
      let best = cues[0]
      for (const c of cues) if (c[0] <= t) best = c
      return { pos: best[1], sync: false }
    }
    // sin índice: estimamos por tamaño y buscamos el siguiente cluster
    const size = this.info.size ?? 0
    if (!size || !this.info.duration) return { pos: this.info.firstCluster, sync: false }
    const frac = Math.max(0, Math.min(0.99, t / this.info.duration - 0.01))
    return { pos: Math.floor(this.info.firstCluster + frac * (size - this.info.firstCluster)), sync: true }
  }

  /** El índice del fichero: del móvil si ya lo teníamos; si no, del servidor (y se guarda). */
  private cueFails = 0
  private ensureCues(): Promise<[number, number][]> {
    if (!this.cues) {
      const limit = timeLimit(IDLE)
      this.cues = loadCues(this.url, this.info, limit.signal)
        .then(
          (c) => {
            putHead(this.origUrl, this.info, c)
            return c
          },
          () => {
            // fallo de red: se vuelve a pedir más adelante (sin insistir siempre)
            if (++this.cueFails < 3) this.cues = null
            return [] as [number, number][]
          },
        )
        .finally(limit.done)
    }
    return this.cues
  }

  /**
   * Reutiliza el enlace del servidor de vídeo de la vez anterior: para el
   * proveedor es la misma conexión, así que no choca con ella aunque aún no la
   * haya dado por cerrada (con una sola conexión permitida, eso bloqueaba).
   */
  private async reuseFinal() {
    const final = cachedFinal(this.origUrl)
    if (!final) return
    try {
      const limit = timeLimit(8000)
      const r = await fetch(final, { headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: limit.signal }).finally(limit.done)
      r.body?.cancel().catch(() => {})
      if (r.status === 206 || r.status === 200) {
        this.url = final
        return
      }
    } catch {
      /* caducado o rechazado */
    }
    forgetFinal(this.origUrl)
  }

  /** Abre el vídeo con la cabecera guardada: sólo hace falta la dirección final. */
  private async openFromCache(): Promise<boolean> {
    const head = await getHead(this.origUrl)
    if (!head || this.destroyed) return false
    try {
      const final = this.url !== this.origUrl ? this.url : await resolveFinal(this.origUrl)
      // dejamos que el proveedor cierre esa conexión antes de abrir la siguiente
      await sleep(150)
      if (this.destroyed) return true
      this.url = final
      this.info = head.info
      this.cues = Promise.resolve(head.cues)
      this.fromCache = true
      return true
    } catch {
      return false
    }
  }
  /** abierto con la cabecera guardada (si falla al empezar, se vuelve a leer del servidor) */
  private fromCache = false

  private runId = 0
  private async run(at: number) {
    const id = ++this.runId
    this.ctrl?.abort()
    // esperamos a que la anterior suelte la conexión (pero no para siempre)
    await Promise.race([this.loop?.catch(() => {}), sleep(3000)])
    // si mientras tanto se ha pedido otra, manda la última: dos a la vez se pisarían
    if (this.destroyed || this.failed || this.remote || id !== this.runId) return
    const ctrl = new AbortController()
    this.ctrl = ctrl
    this.eof = false
    this.headPts = 0
    this.feedStart = 0
    this.fed = 0
    this.lanes.forEach((l) => l.reset())
    for (const l of this.lanes)
      if (l.sb?.updating)
        try {
          l.sb.abort()
        } catch {
          /* está borrando (no se puede interrumpir): seguirá al terminar */
        }

    if (this.streamMode) {
      this.skipTo = at > 0.5 ? at : null
      this.jumpTo = null
      this.lastData = Date.now()
      this.loop = this.feedStream(ctrl.signal, at).catch((e) => {
        if (!ctrl.signal.aborted) this.failWith(e)
      })
      return
    }
    const { pos, sync } = this.probe && this.probe.target === at && this.probe.iter > 0 ? { pos: this.probe.pos, sync: true } : await this.positionFor(at)
    if (ctrl.signal.aborted) return
    this.probe = sync ? { target: at, pos, iter: this.probe?.target === at ? this.probe.iter : 0 } : null
    this.loop = this.feed(pos, sync, ctrl.signal, at).catch(async (e) => {
      if (ctrl.signal.aborted || this.destroyed) return
      if (this.fromCache && !this.ready) {
        // la cabecera guardada no vale (el fichero ha cambiado): otra vez desde el servidor
        this.fromCache = false
        dropHead(this.origUrl)
        try {
          this.info = await openMkv(this.url)
          this.cues = null
          setTimeout(() => this.run(at).catch(this.failWith), 0)
          return
        } catch {
          /* seguimos al error */
        }
      }
      this.failWith(e)
    })
  }

  /** bytes recibidos y primer instante de vídeo de esta descarga (para estimar cuánto pesa) */
  private fed = 0
  private feedStart = 0
  private lastData = 0

  /** Devuelve la función que analiza cada trozo recibido y lo pasa al búfer. */
  private taker(pos: number, sync: boolean, startAt: number) {
    const parser = new ClusterParser(this.info, pos, [...this.lanes.map((l) => l.track), ...this.subs], (s) => this.onSample(s), sync)
    return async (value: Uint8Array) => {
      this.fed += value.length
      this.lastData = Date.now()
      try {
        parser.push(value)
        if (!this.ready) await this.setup()
        this.pump()
      } catch (e) {
        // no es un corte: volver a pedir los mismos datos no sirve
        const technical = e instanceof TypeError || e instanceof RangeError || e instanceof DOMException
        throw new MediaFailure(technical ? 'No se ha podido convertir el vídeo.' : ((e as Error)?.message ?? String(e)))
      }
      if (this.ready && !this.started) {
        this.started = true
        if (startAt > 0.5) this.video.currentTime = startAt
      }
    }
  }

  /** ¿Lo descargado llega al final? Un corte del servidor puede parecer el fin del fichero. */
  private nearEnd() {
    const d = this.info.duration
    return !(d > 0) || this.headPts >= d - Math.max(60, d * 0.03)
  }

  private streamCuts = 0
  /** Sin Range: una sola descarga de principio a fin. */
  private async feedStream(signal: AbortSignal, startAt: number) {
    let cut: unknown = null
    try {
      const s = this.opened ?? (await openMkvStream(this.url, signal))
      this.opened = null
      const reader = s.reader
      const stop = () => reader.cancel().catch(() => {})
      if (signal.aborted) return void stop()
      signal.addEventListener('abort', stop, { once: true })
      const take = this.taker(s.info.firstCluster, false, startAt)
      const size = this.info.size
      let first: Uint8Array | null = s.leftover
      let got = s.info.firstCluster
      try {
        for (;;) {
          await this.waitForRoom(signal)
          if (signal.aborted) return
          const { value, done } = first ? { value: first, done: false } : await readTimed(reader)
          first = null
          if (signal.aborted) return
          if (done) break
          got += value!.length
          await take(value!)
          if (this.skipTo === null) this.streamCuts = 0 // ya añade vídeo nuevo
        }
      } finally {
        signal.removeEventListener('abort', stop)
        stop()
      }
      if (size ? got < size - 4096 : !this.nearEnd()) cut = new Error('El proveedor ha cortado el vídeo.')
    } catch (e) {
      if (signal.aborted || this.destroyed) return
      if (e instanceof MediaFailure || !this.ready) throw e
      cut = e
    }
    if (!cut) return this.finish(signal)

    // cortado: hay que volver a bajarlo desde el principio. Esperamos a que haga
    // falta (en pausa volvería a cortarse) y seguimos donde acaba el búfer.
    if (++this.streamCuts > 5) throw cut
    while (!signal.aborted && this.bufferedAhead() > 45) await sleep(500)
    await sleep(1000 * this.streamCuts)
    if (signal.aborted || this.destroyed) return
    this.url = this.origUrl
    const ahead = this.bufferedAhead()
    const at = this.video.currentTime + Math.max(0, ahead - 1)
    setTimeout(() => !signal.aborted && this.run(at).catch(this.failWith), 0)
  }

  /**
   * Con Range: tramos cortos. Una descarga larga se queda parada mientras el
   * búfer está lleno y el servidor acaba cortándola; además el enlace temporal
   * del servidor de vídeo caduca: en cada tramo podemos renovarlo.
   */
  private async feed(pos: number, sync: boolean, signal: AbortSignal, startAt: number) {
    const CHUNK = (small ? 3 : 6) * 1024 * 1024
    const take = this.taker(pos, sync, startAt)
    let p = pos
    let fails = 0
    let failSince = 0
    /** veces seguidas que el servidor dice que no hay nada más allá de `p` */
    let beyond = 0
    for (;;) {
      await this.waitForRoom(signal)
      if (signal.aborted) return
      const size = this.info.size
      if (size && p >= size) break
      const end = size ? Math.min(size - 1, p + CHUNK - 1) : p + CHUNK - 1
      const want = end - p + 1
      let got = 0
      let error: unknown = null
      const limit = timeLimit(IDLE, signal)
      try {
        const { res, total } = await rangeFetch(this.url, p, end, limit.signal)
        limit.stopClock()
        if (total && !size) this.info.size = total
        const length = Number(res.headers.get('content-length')) || null
        const reader = res.body!.getReader()
        try {
          for (;;) {
            // sin Range el servidor manda el fichero entero: hay que frenarlo aquí
            if (res.status === 200) await this.waitForRoom(signal)
            const { value, done } = await readTimed(reader)
            if (signal.aborted) return
            if (done) break
            got += value.length
            p += value.length
            await take(value)
          }
        } finally {
          reader.cancel().catch(() => {})
        }
        // Safari da por terminada una descarga cortada, sin error: solo es el final
        // del fichero si ha llegado todo lo anunciado y el vídeo está acabando
        const whole = length === null || got >= length
        if (!this.info.size && got < want && whole && this.nearEnd()) break
        if (got === 0) error = new Error('El proveedor ha dejado de enviar el vídeo.')
      } catch (e) {
        if (signal.aborted || this.destroyed) return
        if (e instanceof MediaFailure) throw e
        error = e
      } finally {
        limit.done()
      }
      if (got > 0) fails = beyond = 0 // avanzaba: es un corte, no un fallo
      if (!error) {
        // entre tramos (nunca a la vez: el proveedor sólo admite una conexión)
        // leemos el índice para que la próxima vez se pueda reanudar al momento
        if (this.ready && !this.cues && !signal.aborted) await this.ensureCues()
        continue
      }
      if (error instanceof HttpError && error.status === 416 && p > this.info.firstCluster && (this.nearEnd() || ++beyond >= 3)) break
      // corte o enlace caducado: reintentamos desde donde íbamos. Mientras quede
      // búfer no se nota, así que insistimos al menos hasta que se gaste.
      if (!fails++) failSince = Date.now()
      const ahead = this.ready ? this.bufferedAhead() : 0
      if (fails > 4 && (!this.started || (ahead < 3 && Date.now() - failSince > 40000))) throw error
      await sleep(Math.min(800 * fails, ahead > 30 ? 15000 : 4000))
      if (signal.aborted) return
      if (this.origUrl !== this.url || error instanceof HttpError) {
        try {
          this.url = await resolveFinal(this.origUrl, signal)
          await sleep(150) // que el proveedor cierre esa conexión antes de abrir la siguiente
        } catch {
          /* reintentamos con la que teníamos */
        }
      }
    }
    if (this.ready && !this.cues && !signal.aborted) await this.ensureCues()
    await this.finish(signal)
  }

  /** Fin del fichero: vacía lo pendiente y cierra el flujo. */
  private async finish(signal: AbortSignal) {
    if (signal.aborted) return
    for (const l of this.lanes) this.flush(l, true)
    this.pump()
    this.eof = true
    await this.drained(signal)
    if (!signal.aborted && this.ms.readyState === 'open') {
      try {
        this.ms.endOfStream()
      } catch {
        /* ya cerrado */
      }
    }
  }

  private bufferedAhead(): number {
    const t = this.video.currentTime
    let ahead = Infinity
    for (const l of this.lanes) {
      if (!l.sb) continue
      const b = l.sb.buffered
      let end = t
      for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) > end) end = b.end(i)
      ahead = Math.min(ahead, end - t)
    }
    return ahead === Infinity ? 0 : ahead
  }

  /** segundos de búfer por delante: menos si el vídeo pesa mucho o el navegador ya no admite más */
  private aheadMax = AHEAD
  private aheadLimit() {
    const span = this.headPts - this.feedStart
    const rate = this.info.size && this.info.duration ? this.info.size / this.info.duration : span > 5 ? this.fed / span : 0
    return Math.min(this.aheadMax, rate > 0 ? Math.max(small ? 12 : 20, AHEAD_BYTES / rate) : AHEAD)
  }

  private async waitForRoom(signal: AbortSignal) {
    for (;;) {
      if (signal.aborted || this.destroyed) return
      this.trim()
      this.pump()
      const queued = this.lanes.reduce((a, l) => a + l.queue.reduce((x, q) => x + q.length, 0), 0)
      const streaming = (this.ms as MediaSource & { streaming?: boolean }).streaming
      const ahead = this.bufferedAhead()
      // (con poco búfer seguimos aunque el iPhone no lo pida)
      if (queued < (small ? 3e6 : 6e6) && ahead < this.aheadLimit() && (streaming !== false || ahead < 10)) return
      await sleep(400)
    }
  }

  private async drained(signal: AbortSignal) {
    while (!signal.aborted && this.lanes.some((l) => l.queue.length || l.sb?.updating)) {
      this.pump()
      await sleep(200)
    }
  }

  // ---------- muestras → fragmentos ----------

  private onSample(s: Sample) {
    const sub = this.subs.find((t) => t.number === s.track)
    if (sub) {
      const text = subtitleText(sub.codec, s.data)
      if (text) this.ev.onCue?.(sub.number, s.pts, s.pts + (s.dur && s.dur > 0 ? s.dur : 3), text)
      return
    }
    const lane = this.lanes.find((l) => l.track.number === s.track)
    if (!lane) return
    lane.seen++
    if (this.probe && lane.track.type === 'video' && s.key) {
      const pr = this.probe
      this.probe = null
      const off = s.pts - pr.target
      const size = this.info.size ?? 0
      if (Math.abs(off) > 20 && pr.iter < 3 && size && this.info.duration) {
        const rate = (size - this.info.firstCluster) / this.info.duration
        const pos = Math.max(this.info.firstCluster, Math.min(size - 1, Math.floor(pr.pos - (off + 5) * rate)))
        this.probe = { target: pr.target, pos, iter: pr.iter + 1 }
        queueMicrotask(() => this.run(pr.target).catch(this.failWith))
        this.lanes.forEach((l) => (l.ignore = true))
        return
      }
    }
    if (lane.ignore) return
    if (lane.track.type === 'video') {
      if (!this.headPts) this.feedStart = s.pts
      this.headPts = Math.max(this.headPts, s.pts)
    }
    const skip = this.skipTo
    if (skip !== null) {
      if (lane.track.type === 'video') {
        // guardamos sólo el GOP actual hasta alcanzar el instante pedido
        if (s.key) lane.gop = [s]
        else if (lane.gop.length) lane.gop.push(s)
        if (s.pts >= skip && lane.gop.length) {
          this.skipTo = null
          if (lane.gop[0].pts > skip) this.jumpTo = lane.gop[0].pts
        }
        return
      }
      if (s.pts < skip - 0.5) {
        if (!lane.mux && !this.ready && !lane.gop.length) lane.gop.push(s) // para conocer el códec
        return
      }
    }
    if (lane.track.type === 'video') {
      if (s.key && lane.gop.length) this.flushGop(lane, s.pts)
      if (!lane.gop.length && !s.key) return // esperamos a un fotograma clave
      lane.gop.push(s)
    } else {
      if (!lane.mux && !this.ready) {
        lane.gop.push(s) // guardamos hasta conocer el códec
        return
      }
      this.pushAudio(lane, s)
    }
  }

  private pushAudio(lane: Lane, s: Sample) {
    const ts = lane.mux?.timescale ?? lane.track.sampleRate
    const per = lane.mux?.frameSamples || 1024
    const t = Math.round(s.pts * ts)
    if (lane.nextDts === null || Math.abs(t - lane.nextDts) > ts * 0.15) {
      this.flush(lane) // un fragmento no puede tener saltos
      lane.nextDts = t
    }
    lane.pending.push({ data: s.data, dts: lane.nextDts, duration: per, cts: 0, key: true })
    lane.nextDts += per
    if (lane.pending.length >= 64) this.flush(lane)
  }

  private flushGop(lane: Lane, nextPts: number | null) {
    const g = lane.gop
    lane.gop = []
    if (!g.length) return
    const pts = g.map((s) => Math.round(s.pts * 90000))
    if (g[0].key) {
      if (lane.keys.length > 4000) lane.keys = lane.keys.slice(-2000)
      lane.keys.push(pts[0] / 90000)
    }
    const sorted = [...pts].sort((a, b) => a - b)
    for (let i = 0; i < g.length; i++) {
      const dts = sorted[i]
      let dur = i + 1 < g.length ? sorted[i + 1] - dts : nextPts !== null ? Math.round(nextPts * 90000) - dts : lane.lastDur
      // un fotograma puede durar más de lo normal (imagen fija): si lo acortáramos
      // quedaría un hueco en el búfer y el vídeo se pararía ahí
      if (dur <= 0 || dur > 180000) dur = lane.lastDur
      else if (dur <= lane.lastDur * 4) lane.lastDur = dur
      lane.pending.push({ data: g[i].data, dts, duration: dur, cts: pts[i] - dts, key: g[i].key })
    }
    this.flush(lane)
  }

  private flush(lane: Lane, final = false) {
    if (final && lane.track.type === 'video' && lane.gop.length) this.flushGop(lane, null)
    if (!lane.mux || !lane.pending.length) return
    lane.queue.push(fragment(lane.id, lane.pending))
    lane.pending = []
  }

  /** Crea los SourceBuffer cuando ya tenemos la primera muestra de cada pista. */
  private async setup() {
    const [v, a] = this.lanes
    if (!v.seen) return
    if (a && !a.seen && v.seen < 120) return // esperamos al audio un poco

    const vm = muxTrack(v.track, new Uint8Array(0))
    if (!vm || !MSClass!.isTypeSupported(vm.mime)) throw new Error(`Este dispositivo no puede decodificar el vídeo (${v.track.codec})`)
    v.mux = vm
    v.sb = this.addBuffer(vm)

    if (a) {
      const am = a.gop.length ? muxTrack(a.track, a.gop[0].data) : null
      if (am && MSClass!.isTypeSupported(am.mime)) {
        a.mux = am
        a.sb = this.addBuffer(am)
        const held = a.gop
        a.gop = []
        held.filter((s) => this.skipTo === null || s.pts >= this.skipTo - 0.5).forEach((s) => this.pushAudio(a, s))
      } else {
        this.ev.onWarning?.(`El audio ${audioName(a.track.codec)} no es compatible con este dispositivo: se reproduce sin sonido.`)
        this.ev.onNoAudio?.()
        this.lanes = [v]
      }
    }
    this.ready = true
  }

  private addBuffer(m: MuxTrack): SourceBuffer {
    const sb = this.ms.addSourceBuffer(m.mime)
    sb.mode = 'segments'
    sb.addEventListener('updateend', () => this.pump())
    sb.addEventListener('error', () => this.fail('Error al decodificar el vídeo', true))
    this.lanes.find((l) => l.mux === m)!.queue.unshift(m.init)
    return sb
  }

  private checkJump() {
    const j = this.jumpTo
    if (j === null) return
    if (this.video.currentTime > j + 1) this.jumpTo = null
    // ya hay vídeo donde estamos (se reanudaba la descarga por delante): no hay que saltar
    else if (this.isBuffered(this.video.currentTime)) this.jumpTo = null
    else if (this.isBuffered(j + 0.1)) {
      this.jumpTo = null
      this.video.currentTime = j + 0.1
    }
  }

  private pump() {
    this.checkJump()
    for (const l of this.lanes) {
      // («ended» también vale: al volver atrás desde el final hay que rellenar)
      if (!l.sb || l.sb.updating || !l.queue.length || this.ms.readyState === 'closed') continue
      const next = l.queue[0]
      try {
        l.sb.appendBuffer(next as BufferSource)
        l.queue.shift()
      } catch (e) {
        if ((e as DOMException).name !== 'QuotaExceededError') return this.fail('El navegador ha dejado de aceptar el vídeo.', true)
        this.aheadMax = Math.max(15, Math.min(this.aheadMax, this.bufferedAhead() * 0.8))
        this.trim(true)
      }
    }
  }

  /** Libera lo que queda lejos de la posición actual (el iPhone tiene poca memoria). */
  private trim(force = false) {
    const t = this.video.currentTime
    // al borrar, el navegador sigue hasta el siguiente fotograma clave: cortando en
    // cualquier punto podía llevarse lo que se está viendo. Cortamos justo en uno.
    const limit = t - (force ? 2 : BEHIND)
    let from = -1
    for (const k of this.lanes[0]?.keys ?? []) if (k <= limit && k > from) from = k
    from -= 0.005
    const to = t + AHEAD * 1.5
    for (const l of this.lanes) {
      const sb = l.sb
      if (!sb || sb.updating) continue
      for (let i = 0; i < sb.buffered.length; i++) {
        const a = sb.buffered.start(i)
        const b = sb.buffered.end(i)
        const cut: [number, number] | null = b < from ? [a, b] : a < from ? [a, from] : a > to ? [a, b] : null
        if (cut && cut[1] - cut[0] > 1) {
          try {
            sb.remove(cut[0], cut[1])
          } catch {
            /* ocupado */
          }
          break // una operación cada vez (remove es asíncrono)
        }
      }
    }
  }

  // ---------- saltos ----------

  private isBuffered(t: number) {
    return this.lanes.every((l) => {
      const b = l.sb?.buffered
      if (!b) return false
      for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.2 && b.end(i) > t + 0.5) return true
      return false
    })
  }

  /** Primer instante a partir de `t` con vídeo y sonido. */
  private nextPlayable(t: number): number | null {
    let best: number | null = null
    for (const l of this.lanes) {
      const b = l.sb?.buffered
      if (!b) continue
      for (let i = 0; i < b.length; i++) {
        const s = b.start(i)
        if (s > t && (best === null || s < best) && this.isBuffered(s)) best = s
      }
    }
    return best
  }

  /** el vídeo sigue buscando el punto de reanudación y recibe datos: no está colgado */
  get catchingUp() {
    return this.skipTo !== null && Date.now() - this.lastData < IDLE
  }

  private stall = { t: -1, since: 0, fixed: 0, refed: -1 }
  /**
   * Parado con la descarga en marcha: hay un hueco en el búfer (vídeo dañado, o
   * el iPhone ha borrado un trozo para ahorrar memoria). Lo saltamos o lo
   * volvemos a descargar, sin que haya que cerrar y abrir.
   */
  private checkStall() {
    if (this.destroyed || this.failed || this.remote || !this.started) return
    const v = this.video
    const st = this.stall
    const t = v.currentTime
    const now = Date.now()
    if (v.error) return this.fail('Error al decodificar el vídeo', true)
    if (v.paused || v.ended || t !== st.t || this.skipTo !== null || !this.ctrl || this.ctrl.signal.aborted) {
      st.t = t
      st.since = now
      return
    }
    if (now - st.since < 3000 || now - st.fixed < 5000) return
    if (this.isBuffered(t)) {
      // hay vídeo pero no avanza: un empujón
      if (now - st.since < 6000) return
      st.fixed = now
      v.currentTime = t + 0.1
      return
    }
    const next = this.nextPlayable(t)
    const refed = Math.abs(st.refed - t) < 1
    if (next !== null && (next - t < 2.5 || refed)) {
      st.fixed = now
      v.currentTime = next + 0.05
    } else if (!refed && (next !== null || this.headPts > t + 10)) {
      st.fixed = now
      st.refed = t
      this.run(t).catch(this.failWith)
    }
  }

  private seekTimer = 0
  private seek(t: number) {
    if (!this.ready || this.destroyed || this.failed || this.remote || this.isBuffered(t)) return
    // si sólo falta un poco por delante de lo descargado, dejamos que siga
    if (!this.eof && this.ctrl && !this.ctrl.signal.aborted) {
      const ahead = this.lanes[0].sb?.buffered
      if (ahead?.length) {
        const end = ahead.end(ahead.length - 1)
        const start = ahead.start(ahead.length - 1)
        if (t >= start && t < end + 8) return
      }
    }
    clearTimeout(this.seekTimer)
    // modo flujo hacia delante: seguimos descargando y descartamos hasta llegar
    if (this.streamMode && !this.eof && this.ctrl && !this.ctrl.signal.aborted && t > this.headPts) {
      this.skipTo = t
      this.jumpTo = null
      return
    }
    this.seekTimer = window.setTimeout(() => {
      this.run(t).catch(this.failWith)
    }, 150)
  }
}

/** El navegador no deja leer el vídeo: averiguamos por qué para dar un mensaje útil. */
async function diagnoseBlocked(url: string): Promise<string> {
  const tail =
    location.protocol === 'https:'
      ? 'Abre CarlaTV desde tu dirección http:// (por ejemplo en tu hosting) para verlo aquí, o ábrelo en VLC o Infuse.'
      : 'Ábrelo en VLC o Infuse.'
  try {
    const r = await fetch(url, { redirect: 'manual' })
    r.body?.cancel().catch(() => {})
    if (r.type === 'opaqueredirect')
      return `Tu proveedor envía el vídeo desde otro servidor (redirección) que el navegador no deja leer desde una web HTTPS. ${tail}`
    return `El proveedor respondió ${r.status} pero el navegador no pudo leer el vídeo. ${tail}`
  } catch {
    return `El proveedor no permite que el navegador lea el vídeo (CORS). ${tail}`
  }
}

function describe(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.status === 200) return 'El proveedor no permite leer el vídeo por partes.'
    if ([401, 403, 456, 458, 511].includes(e.status))
      return `El proveedor ha rechazado la conexión (${e.status}). ¿Tu única conexión está en uso en otro dispositivo?`
    if (e.status === 404) return 'Este contenido no está disponible en el servidor.'
    return e.message
  }
  if (e instanceof TypeError)
    return 'El navegador no puede leer este vídeo del proveedor (redirige a una dirección http:// o no permite CORS). Ábrelo en VLC o Infuse, o usa un servidor CarlaTV.'
  return (e as Error)?.message ?? String(e)
}
