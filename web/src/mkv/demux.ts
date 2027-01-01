import { rememberFinal } from './cache'
// Demuxer de Matroska por streaming: lee cabecera, pistas e índice con
// peticiones Range y extrae las muestras de los clusters a medida que llegan.

import { children, ID, readFloat, readHeader, readString, readUint, readVint, TOP_LEVEL, UNKNOWN } from './ebml'

export interface Track {
  number: number
  type: 'video' | 'audio' | 'subtitle'
  /** nombre de la pista ("Castellano", "Forzados"…) */
  name: string
  codec: string
  priv: Uint8Array | null
  width: number
  height: number
  sampleRate: number
  channels: number
  /** duración por defecto de cada muestra, en ms */
  defaultDuration: number | null
  language: string
  isDefault: boolean
  /** bytes eliminados por "header stripping" que hay que volver a añadir */
  strip: Uint8Array | null
}

export interface Sample {
  track: number
  /** instante de presentación en segundos */
  pts: number
  key: boolean
  data: Uint8Array
  /** duración en segundos (BlockDuration; la usan los subtítulos) */
  dur?: number
}

export interface MkvInfo {
  /** posición absoluta del contenido de Segment */
  segStart: number
  /** duración en segundos (0 si no se conoce) */
  duration: number
  timecodeScale: number
  tracks: Track[]
  firstCluster: number
  cuesPos: number | null
  /** tamaño total del fichero, si se conoce */
  size: number | null
}

export class HttpError extends Error {
  status: number
  constructor(status: number, msg: string) {
    super(msg)
    this.status = status
  }
}

/**
 * Señal que se cancela con la de origen o al pasar `ms`. Sin límite, una
 * conexión que el proveedor deja colgada bloquearía la descarga para siempre.
 */
export function timeLimit(ms: number, parent?: AbortSignal) {
  const ctrl = new AbortController()
  const abort = () => ctrl.abort()
  if (parent?.aborted) abort()
  parent?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, ms)
  return {
    signal: ctrl.signal,
    /** la respuesta ya ha llegado: deja de contar el tiempo (sigue atada a la de origen) */
    stopClock: () => clearTimeout(timer),
    done: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', abort)
    },
  }
}

/** Petición Range. Devuelve la respuesta (para leer en streaming). */
export async function rangeFetch(url: string, start: number, end: number | null, signal?: AbortSignal) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end ?? ''}` }, signal, cache: 'no-store' })
  if (!res.ok) throw new HttpError(res.status, `El servidor respondió ${res.status}`)
  if (res.redirected && res.url) rememberFinal(url, res.url)
  // Si el servidor ignora Range (200 en vez de 206) sólo sirve empezando en 0
  if (res.status === 200 && start > 0) throw new HttpError(200, 'El servidor no permite saltar (Range)')
  const total = res.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]
  return { res, total: total ? Number(total) : res.status === 200 ? Number(res.headers.get('content-length')) || null : null }
}

async function readAll(url: string, start: number, len: number, signal?: AbortSignal): Promise<Uint8Array> {
  const { res } = await rangeFetch(url, start, start + len - 1, signal)
  if (res.status === 206) return new Uint8Array(await res.arrayBuffer()).subarray(0, len)
  // 200: el servidor manda el fichero entero; leemos sólo lo necesario
  const reader = res.body!.getReader()
  const out = new Uint8Array(len)
  let n = 0
  while (n < len) {
    const { value, done } = await reader.read()
    if (done) break
    const take = Math.min(value.length, len - n)
    out.set(value.subarray(0, take), n)
    n += take
  }
  reader.cancel().catch(() => {})
  return out.subarray(0, n)
}

// ---------- cabecera ----------

function parseTracks(b: Uint8Array, start: number, end: number): Track[] {
  const out: Track[] = []
  for (const e of children(b, start, end)) {
    if (e.id !== ID.TrackEntry) continue
    const t: Track = {
      number: 0,
      type: 'video',
      name: '',
      codec: '',
      priv: null,
      width: 0,
      height: 0,
      sampleRate: 8000,
      channels: 1,
      defaultDuration: null,
      language: 'eng',
      isDefault: true,
      strip: null,
    }
    let type = 0
    for (const c of children(b, e.pos, e.pos + e.size)) {
      switch (c.id) {
        case ID.TrackNumber:
          t.number = readUint(b, c.pos, c.size)
          break
        case ID.TrackType:
          type = readUint(b, c.pos, c.size)
          break
        case ID.CodecID:
          t.codec = readString(b, c.pos, c.size)
          break
        case ID.Name:
          t.name = readString(b, c.pos, c.size)
          break
        case ID.CodecPrivate:
          t.priv = b.slice(c.pos, c.pos + c.size)
          break
        case ID.DefaultDuration:
          t.defaultDuration = readUint(b, c.pos, c.size) / 1e6
          break
        case ID.Language:
          t.language = readString(b, c.pos, c.size)
          break
        case ID.FlagDefault:
          t.isDefault = readUint(b, c.pos, c.size) === 1
          break
        case ID.Video:
          for (const v of children(b, c.pos, c.pos + c.size)) {
            if (v.id === ID.PixelWidth) t.width = readUint(b, v.pos, v.size)
            if (v.id === ID.PixelHeight) t.height = readUint(b, v.pos, v.size)
          }
          break
        case ID.Audio:
          for (const a of children(b, c.pos, c.pos + c.size)) {
            if (a.id === ID.SamplingFrequency) t.sampleRate = Math.round(readFloat(b, a.pos, a.size))
            if (a.id === ID.Channels) t.channels = readUint(b, a.pos, a.size)
          }
          break
        case ID.ContentEncodings:
          for (const enc of children(b, c.pos, c.pos + c.size)) {
            if (enc.id !== ID.ContentEncoding) continue
            for (const comp of children(b, enc.pos, enc.pos + enc.size)) {
              if (comp.id !== ID.ContentCompression) continue
              let algo = 0
              let settings: Uint8Array | null = null
              for (const x of children(b, comp.pos, comp.pos + comp.size)) {
                if (x.id === ID.ContentCompAlgo) algo = readUint(b, x.pos, x.size)
                if (x.id === ID.ContentCompSettings) settings = b.slice(x.pos, x.pos + x.size)
              }
              if (algo === 3 && settings) t.strip = settings
              else throw new Error('Pistas comprimidas (zlib) no soportadas')
            }
          }
          break
      }
    }
    if (type === 1 || type === 2) {
      t.type = type === 1 ? 'video' : 'audio'
      out.push(t)
    } else if (type === 17 && /^S_TEXT\/(UTF8|ASS|SSA|WEBVTT)$/.test(t.codec)) {
      // sólo subtítulos de texto (los de imagen, PGS/VobSub, no se pueden pintar aquí)
      t.type = 'subtitle'
      out.push(t)
    }
  }
  return out
}

/** Lee la cabecera del fichero (EBML, Segment, SeekHead, Info, Tracks). */
export async function openMkv(url: string): Promise<MkvInfo> {
  const HEAD = 512 * 1024
  const { res, total } = await rangeFetch(url, 0, HEAD - 1)
  // leemos sólo lo necesario aunque el servidor ignore Range
  const reader = res.body!.getReader()
  const parts: Uint8Array[] = []
  let got = 0
  while (got < HEAD) {
    const { value, done } = await reader.read()
    if (done) break
    parts.push(value)
    got += value.length
  }
  reader.cancel().catch(() => {})
  const head = new Uint8Array(got)
  let o = 0
  for (const p of parts) {
    head.set(p.subarray(0, Math.min(p.length, got - o)), o)
    o += p.length
  }

  const ebml = readHeader(head, 0)
  if (!ebml || ebml.id !== ID.EBML) throw new Error('No es un fichero Matroska')
  const seg = readHeader(head, ebml.len + ebml.size)
  if (!seg || seg.id !== ID.Segment) throw new Error('Matroska sin Segment')
  const segStart = ebml.len + ebml.size + seg.len

  const info: MkvInfo = {
    segStart,
    duration: 0,
    timecodeScale: 1e6,
    tracks: [],
    firstCluster: 0,
    cuesPos: null,
    size: total,
  }
  const seeks = new Map<number, number>()
  let infoDone = false
  let tracksDone = false

  const parseInfo = (b: Uint8Array, start: number, end: number) => {
    let dur = 0
    for (const c of children(b, start, end)) {
      if (c.id === ID.TimecodeScale) info.timecodeScale = readUint(b, c.pos, c.size)
      if (c.id === ID.Duration) dur = readFloat(b, c.pos, c.size)
    }
    info.duration = (dur * info.timecodeScale) / 1e9
    infoDone = true
  }

  // hijos de Segment presentes en la cabecera descargada
  let pos = segStart
  while (pos < head.length) {
    const h = readHeader(head, pos)
    if (!h) break
    const body = pos + h.len
    if (h.id === ID.Cluster) {
      info.firstCluster = pos
      break
    }
    if (h.size === UNKNOWN) break
    const complete = body + h.size <= head.length
    if (complete) {
      if (h.id === ID.SeekHead) {
        for (const s of children(head, body, body + h.size)) {
          if (s.id !== ID.Seek) continue
          let sid = 0
          let spos = 0
          for (const x of children(head, s.pos, s.pos + s.size)) {
            if (x.id === ID.SeekID) sid = readUint(head, x.pos, x.size)
            if (x.id === ID.SeekPosition) spos = readUint(head, x.pos, x.size)
          }
          if (!seeks.has(sid)) seeks.set(sid, segStart + spos)
        }
      } else if (h.id === ID.Info) parseInfo(head, body, body + h.size)
      else if (h.id === ID.Tracks) {
        info.tracks = parseTracks(head, body, body + h.size)
        tracksDone = true
      }
    }
    pos = body + h.size
  }

  // lo que no estaba al principio, lo pedimos aparte usando el SeekHead
  const fetchElement = async (id: number) => {
    const at = seeks.get(id)
    if (at === undefined) return null
    const hb = await readAll(url, at, 16)
    const h = readHeader(hb, 0)
    if (!h || h.id !== id || h.size === UNKNOWN) return null
    const b = await readAll(url, at + h.len, h.size)
    return b
  }
  if (!infoDone) {
    const b = await fetchElement(ID.Info)
    if (b) parseInfo(b, 0, b.length)
  }
  if (!tracksDone) {
    const b = await fetchElement(ID.Tracks)
    if (!b) throw new Error('No se encontraron las pistas del vídeo')
    info.tracks = parseTracks(b, 0, b.length)
  }
  if (!info.firstCluster) info.firstCluster = seeks.get(ID.Cluster) ?? pos
  info.cuesPos = seeks.get(ID.Cues) ?? null
  return info
}

/** Índice de puntos de salto: [segundos, posición absoluta del cluster]. */
export async function loadCues(url: string, info: MkvInfo, signal?: AbortSignal): Promise<[number, number][]> {
  if (info.cuesPos === null) return []
  // una sola lectura suele bastar (el índice ocupa unos cientos de KB)
  const first = 512 * 1024
  const hb = await readAll(url, info.cuesPos, info.size ? Math.min(first, info.size - info.cuesPos) : first, signal)
  const h = readHeader(hb, 0)
  if (!h || h.id !== ID.Cues || h.size === UNKNOWN) return []
  let b = hb.subarray(h.len, h.len + h.size)
  if (b.length < h.size) {
    const rest = await readAll(url, info.cuesPos + h.len + b.length, h.size - b.length, signal)
    const all = new Uint8Array(b.length + rest.length)
    all.set(b)
    all.set(rest, b.length)
    b = all
  }
  // las marcas de otras pistas (subtítulos) caen a mitad de una escena: solo si no hay más
  const video = info.tracks.find((t) => t.type === 'video')?.number
  const out: [number, number][] = []
  const other: [number, number][] = []
  for (const cp of children(b, 0, b.length)) {
    if (cp.id !== ID.CuePoint) continue
    let time = 0
    let cpos = -1
    let mine = false
    for (const c of children(b, cp.pos, cp.pos + cp.size)) {
      if (c.id === ID.CueTime) time = readUint(b, c.pos, c.size)
      if (c.id === ID.CueTrackPositions && !mine) {
        let track = 0
        let at = -1
        for (const t of children(b, c.pos, c.pos + c.size)) {
          if (t.id === ID.CueTrack) track = readUint(b, t.pos, t.size)
          if (t.id === ID.CueClusterPosition) at = readUint(b, t.pos, t.size)
        }
        mine = track === video && at >= 0
        if (at >= 0 && (mine || cpos < 0)) cpos = at
      }
    }
    if (cpos >= 0) (mine ? out : other).push([(time * info.timecodeScale) / 1e9, info.segStart + cpos])
  }
  return (out.length ? out : other).sort((a, b) => a[0] - b[0])
}

// ---------- clusters ----------

const CLUSTER_SYNC = [0x1f, 0x43, 0xb6, 0x75]

/**
 * Analizador incremental: se le pasan trozos de bytes tal como llegan de
 * la red y emite las muestras completas.
 */
export class ClusterParser {
  private buf: Uint8Array = new Uint8Array(0)
  /** posición absoluta de buf[0] */
  private base: number
  private inCluster = false
  private clusterEnd = Infinity
  private clusterTc = 0
  private skip = 0
  private syncing: boolean
  private info: MkvInfo
  private wanted: Map<number, Track>
  private onSample: (s: Sample) => void

  constructor(info: MkvInfo, start: number, wanted: Track[], onSample: (s: Sample) => void, sync = false) {
    this.info = info
    this.base = start
    this.wanted = new Map(wanted.map((t) => [t.number, t]))
    this.onSample = onSample
    this.syncing = sync
  }

  /** trozos recibidos a la espera de completar el elemento, y cuántos bytes hacen falta */
  private parts: Uint8Array[] = []
  private partsLen = 0
  private need = 0

  push(chunk: Uint8Array) {
    if (this.skip) {
      const n = Math.min(this.skip, chunk.length)
      this.skip -= n
      this.base += n
      chunk = chunk.subarray(n)
      if (!chunk.length) return
    }
    if (this.buf.length || this.partsLen) {
      // un fotograma grande llega en muchos trozos: se juntan una sola vez, al final
      this.parts.push(chunk)
      this.partsLen += chunk.length
      if (this.buf.length + this.partsLen < this.need) return
      const b = new Uint8Array(this.buf.length + this.partsLen)
      b.set(this.buf)
      let o = this.buf.length
      for (const p of this.parts) {
        b.set(p, o)
        o += p.length
      }
      this.buf = b
      this.parts = []
      this.partsLen = 0
    } else this.buf = chunk
    this.need = 0
    this.parse()
  }

  private consume(n: number) {
    this.buf = this.buf.subarray(n)
    this.base += n
  }

  private resync(): boolean {
    const b = this.buf
    for (let i = 1; i + 4 <= b.length; i++) {
      if (b[i] === CLUSTER_SYNC[0] && b[i + 1] === CLUSTER_SYNC[1] && b[i + 2] === CLUSTER_SYNC[2] && b[i + 3] === CLUSTER_SYNC[3]) {
        this.consume(i)
        this.syncing = false
        this.inCluster = false
        return true
      }
    }
    // conservamos los últimos bytes por si el patrón queda partido
    this.consume(Math.max(0, b.length - 3))
    return false
  }

  private parse() {
    for (;;) {
      if (this.syncing && !this.resync()) return
      if (this.inCluster && this.base >= this.clusterEnd) this.inCluster = false
      let h
      try {
        h = readHeader(this.buf, 0)
      } catch {
        this.syncing = true
        continue
      }
      if (!h) return
      if (h.id === ID.Cluster) {
        this.inCluster = true
        this.clusterTc = 0
        this.clusterEnd = h.size === UNKNOWN ? Infinity : this.base + h.len + h.size
        this.consume(h.len)
        continue
      }
      if (this.inCluster && this.clusterEnd === Infinity && TOP_LEVEL.has(h.id)) this.inCluster = false
      const inside = this.inCluster
      if (inside && (h.id === ID.Timecode || h.id === ID.SimpleBlock || h.id === ID.BlockGroup)) {
        if (h.size === UNKNOWN) {
          this.syncing = true
          continue
        }
        if (h.len + h.size > this.buf.length) return void (this.need = h.len + h.size)
        const body = this.buf.subarray(h.len, h.len + h.size)
        // el bloque se da por leído antes de analizarlo: uno dañado se pierde,
        // pero no detiene la película
        this.consume(h.len + h.size)
        try {
          this.element(h.id, body)
        } catch {
          /* bloque dañado */
        }
        continue
      }
      if (h.size === UNKNOWN) {
        // elemento desconocido de tamaño indefinido: buscamos el siguiente cluster
        this.syncing = true
        this.consume(h.len)
        continue
      }
      // cualquier otro elemento (Cues, Tags, Void…): lo saltamos
      const total = h.len + h.size
      if (total <= this.buf.length) this.consume(total)
      else {
        this.skip = total - this.buf.length
        this.base += this.buf.length
        this.buf = new Uint8Array(0)
        return
      }
    }
  }

  private element(id: number, body: Uint8Array) {
    if (id === ID.Timecode) this.clusterTc = readUint(body, 0, body.length)
    else if (id === ID.SimpleBlock) this.block(body, (body[readVint(body, 0)!.len + 2] & 0x80) !== 0)
    else {
      let block: Uint8Array | null = null
      let ref = false
      let dur: number | undefined
      for (const c of children(body, 0, body.length)) {
        if (c.id === ID.Block) block = body.subarray(c.pos, c.pos + c.size)
        if (c.id === ID.ReferenceBlock) ref = true
        if (c.id === ID.BlockDuration) dur = (readUint(body, c.pos, c.size) * this.info.timecodeScale) / 1e9
      }
      if (block) this.block(block, !ref, dur)
    }
  }

  private block(b: Uint8Array, key: boolean, dur?: number) {
    const tn = readVint(b, 0)!
    const track = this.wanted.get(tn.value)
    if (!track) return
    let p = tn.len
    const rel = (b[p] << 24) >> 16 | b[p + 1] // int16 con signo
    const flags = b[p + 2]
    p += 3
    const pts = ((this.clusterTc + rel) * this.info.timecodeScale) / 1e9
    const lacing = (flags >> 1) & 3
    let frames: Uint8Array[]
    if (lacing === 0) frames = [b.subarray(p)]
    else {
      const n = b[p++] + 1
      const sizes: number[] = []
      if (lacing === 1) {
        // Xiph
        for (let i = 0; i < n - 1; i++) {
          let s = 0
          let v
          do {
            v = b[p++]
            s += v
          } while (v === 255)
          sizes.push(s)
        }
      } else if (lacing === 3) {
        // EBML
        const first = readVint(b, p)!
        p += first.len
        sizes.push(first.value)
        for (let i = 1; i < n - 1; i++) {
          const d = readVint(b, p)!
          p += d.len
          const signed = d.value - (2 ** (7 * d.len - 1) - 1)
          sizes.push(sizes[i - 1] + signed)
        }
      } else {
        // tamaño fijo
        const each = (b.length - p) / n
        for (let i = 0; i < n - 1; i++) sizes.push(each)
      }
      const used = sizes.reduce((a, x) => a + x, 0)
      sizes.push(b.length - p - used)
      frames = sizes.map((s) => {
        const f = b.subarray(p, p + s)
        p += s
        return f
      })
    }
    frames.forEach((f, i) => {
      let data: Uint8Array = f.slice()
      if (track.strip) {
        const d = new Uint8Array(track.strip.length + f.length)
        d.set(track.strip)
        d.set(f, track.strip.length)
        data = d
      }
      const step = track.defaultDuration ? track.defaultDuration / 1000 : 0
      this.onSample({ track: track.number, pts: pts + i * step, key: key || track.type !== 'video', data, dur })
    })
  }
}

// ---------- modo flujo (sin Range) ----------

export interface MkvStream {
  /** dirección final tras las redirecciones */
  finalUrl: string
  info: MkvInfo
  reader: ReadableStreamDefaultReader<Uint8Array>
  /** bytes ya recibidos a partir de info.firstCluster */
  leftover: Uint8Array
}

/**
 * Abre el fichero con una petición GET normal (sin cabecera Range). Es una
 * petición CORS "simple": no necesita OPTIONS previo, que algunos
 * proveedores no aceptan. La cabecera se analiza del propio flujo y el
 * lector queda listo para seguir con los clusters.
 */
export async function openMkvStream(url: string, signal?: AbortSignal): Promise<MkvStream> {
  const res = await fetch(url, { signal })
  if (!res.ok) throw new HttpError(res.status, `El servidor respondió ${res.status}`)
  const total = Number(res.headers.get('content-length')) || null
  const reader = res.body!.getReader()
  let head = new Uint8Array(0)
  const MAX = 32 * 1024 * 1024
  for (;;) {
    const { value, done } = await reader.read()
    if (done) throw new Error('El vídeo terminó antes de empezar')
    const b = new Uint8Array(head.length + value.length)
    b.set(head)
    b.set(value, head.length)
    head = b
    const r = scanHead(head)
    if (r) {
      if (res.url) rememberFinal(url, res.url)
      return { finalUrl: res.url || url, info: { ...r, size: total }, reader, leftover: head.subarray(r.firstCluster) }
    }
    if (head.length > MAX) throw new Error('Cabecera del vídeo demasiado grande')
  }
}

/** Analiza la cabecera si ya contiene Info, Tracks y el inicio del primer cluster. */
function scanHead(head: Uint8Array): Omit<MkvInfo, 'size'> | null {
  const ebml = readHeader(head, 0)
  if (!ebml) return null
  if (ebml.id !== ID.EBML) throw new Error('No es un fichero Matroska')
  const seg = readHeader(head, ebml.len + ebml.size)
  if (!seg) return null
  if (seg.id !== ID.Segment) throw new Error('Matroska sin Segment')
  const segStart = ebml.len + ebml.size + seg.len
  let timecodeScale = 1e6
  let dur = 0
  let tracks: Track[] | null = null
  let cuesPos: number | null = null
  let pos = segStart
  for (;;) {
    const h = readHeader(head, pos)
    if (!h) return null
    if (h.id === ID.Cluster) {
      if (!tracks) throw new Error('No se encontraron las pistas del vídeo')
      return { segStart, duration: (dur * timecodeScale) / 1e9, timecodeScale, tracks, firstCluster: pos, cuesPos }
    }
    if (h.size === UNKNOWN) throw new Error('Matroska no soportado')
    const body = pos + h.len
    if (body + h.size > head.length) return null
    if (h.id === ID.Info)
      for (const c of children(head, body, body + h.size)) {
        if (c.id === ID.TimecodeScale) timecodeScale = readUint(head, c.pos, c.size)
        if (c.id === ID.Duration) dur = readFloat(head, c.pos, c.size)
      }
    if (h.id === ID.Tracks) tracks = parseTracks(head, body, body + h.size)
    if (h.id === ID.SeekHead)
      for (const s of children(head, body, body + h.size)) {
        if (s.id !== ID.Seek) continue
        let sid = 0
        let spos = 0
        for (const x of children(head, s.pos, s.pos + s.size)) {
          if (x.id === ID.SeekID) sid = readUint(head, x.pos, x.size)
          if (x.id === ID.SeekPosition) spos = readUint(head, x.pos, x.size)
        }
        if (sid === ID.Cues) cuesPos = segStart + spos
      }
    pos = body + h.size
  }
}

/** Sigue las redirecciones y devuelve la dirección final (sin descargar el fichero). */
export async function resolveFinal(url: string, signal?: AbortSignal): Promise<string> {
  const limit = timeLimit(15000, signal)
  const res = await fetch(url, { signal: limit.signal }).finally(limit.done)
  res.body?.cancel().catch(() => {})
  if (!res.ok) throw new HttpError(res.status, `El servidor respondió ${res.status}`)
  if (res.url) rememberFinal(url, res.url)
  return res.url || url
}
