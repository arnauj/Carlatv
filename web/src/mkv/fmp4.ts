// Muxer de MP4 fragmentado (ISO BMFF) para Media Source Extensions.
// Una pista por SourceBuffer: segmento de inicio + fragmentos moof/mdat.

import type { Track } from './demux'

// ---------- utilidades de cajas ----------

type Part = Uint8Array | number[]

function concat(parts: Part[]): Uint8Array {
  const arrs = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)))
  const out = new Uint8Array(arrs.reduce((a, b) => a + b.length, 0))
  let o = 0
  for (const a of arrs) {
    out.set(a, o)
    o += a.length
  }
  return out
}

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff]
const u24 = (n: number) => [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
const u64 = (n: number) => {
  const hi = Math.floor(n / 2 ** 32)
  return [...u32(hi), ...u32(n >>> 0)]
}
const str = (s: string) => [...s].map((c) => c.charCodeAt(0))

function box(type: string, ...parts: Part[]): Uint8Array {
  const body = concat(parts)
  return concat([u32(body.length + 8), str(type), body])
}
const fullbox = (type: string, version: number, flags: number, ...parts: Part[]) =>
  box(type, [version, ...u24(flags)], ...parts)

const MATRIX = [...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)]

// ---------- información de códec ----------

export interface MuxTrack {
  kind: 'video' | 'audio'
  /** cadena de códec para MediaSource ("avc1.64001f", "mp4a.40.2"…) */
  codec: string
  mime: string
  timescale: number
  /** muestras por trama de audio (0 si no aplica) */
  frameSamples: number
  init: Uint8Array
}

class Bits {
  private b: Uint8Array
  private p = 0
  constructor(b: Uint8Array) {
    this.b = b
  }
  read(n: number) {
    let v = 0
    for (let i = 0; i < n; i++) {
      const byte = this.b[this.p >> 3] ?? 0
      v = v * 2 + ((byte >> (7 - (this.p & 7))) & 1)
      this.p++
    }
    return v
  }
}

const hex = (n: number, w = 2) => n.toString(16).padStart(w, '0')

function hevcCodec(c: Uint8Array): string {
  const space = ['', 'A', 'B', 'C'][c[1] >> 6]
  const tier = (c[1] >> 5) & 1 ? 'H' : 'L'
  const profile = c[1] & 0x1f
  let compat = ((c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5]) >>> 0
  let rev = 0
  for (let i = 0; i < 32; i++) {
    rev = (rev << 1) | (compat & 1)
    compat >>>= 1
  }
  const cons = [...c.subarray(6, 12)]
  while (cons.length && cons[cons.length - 1] === 0) cons.pop()
  return ['hvc1', `${space}${profile}`, (rev >>> 0).toString(16), `${tier}${c[12]}`, ...cons.map((x) => x.toString(16))].join('.')
}

/** Configuración AAC (AudioSpecificConfig) cuando el mkv no la trae. */
function aacConfig(t: Track): Uint8Array {
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]
  let idx = rates.indexOf(t.sampleRate)
  if (idx < 0) idx = 3
  const profile = /HE|SBR/.test(t.codec) ? 5 : /MAIN/.test(t.codec) ? 1 : 2
  const v = (profile << 11) | (idx << 7) | (Math.min(t.channels, 7) << 3)
  return Uint8Array.from([v >> 8, v & 0xff])
}

function esds(objectType: number, dsi: Uint8Array | null): Uint8Array {
  const dsiDesc = dsi ? [5, dsi.length, ...dsi] : []
  const dcd = [4, 13 + dsiDesc.length, objectType, 0x15, ...u24(0), ...u32(0), ...u32(0), ...dsiDesc]
  const es = [3, 3 + dcd.length + 3, ...u16(1), 0, ...dcd, 6, 1, 2]
  return fullbox('esds', 0, 0, es)
}

/** dac3 a partir de la primera trama AC-3. */
function dac3(frame: Uint8Array): Uint8Array {
  const r = new Bits(frame)
  r.read(16) // sync
  r.read(16) // crc
  const fscod = r.read(2)
  const frmsizecod = r.read(6)
  const bsid = r.read(5)
  const bsmod = r.read(3)
  const acmod = r.read(3)
  if (acmod & 1 && acmod !== 1) r.read(2)
  if (acmod & 4) r.read(2)
  if (acmod === 2) r.read(2)
  const lfeon = r.read(1)
  const v = (fscod << 22) | (bsid << 17) | (bsmod << 14) | (acmod << 11) | (lfeon << 10) | ((frmsizecod >> 1) << 5)
  return box('dac3', u24(v))
}

/** dec3 a partir de la primera trama E-AC-3. Devuelve también muestras/trama. */
function dec3(frame: Uint8Array, sampleRate: number): { box: Uint8Array; samples: number } {
  const r = new Bits(frame)
  r.read(16) // sync
  r.read(2) // strmtyp
  r.read(3) // substreamid
  const frmsiz = r.read(11)
  const fscod = r.read(2)
  let numblks = 6
  if (fscod === 3) r.read(2)
  else numblks = [1, 2, 3, 6][r.read(2)]
  const acmod = r.read(3)
  const lfeon = r.read(1)
  const bsid = r.read(5)
  const samples = numblks * 256
  const rate = fscod === 3 ? sampleRate : [48000, 44100, 32000][fscod]
  const dataRate = Math.round(((frmsiz + 1) * 2 * 8 * rate) / samples / 1000)
  // data_rate(13) num_ind_sub(3)=0 | fscod(2) bsid(5) reserved(1) asvc(1) bsmod(3) acmod(3) lfeon(1) reserved(3) num_dep_sub(4) reserved(1)
  const b = [
    (dataRate >> 5) & 0xff,
    ((dataRate & 0x1f) << 3) | 0,
    ((fscod & 3) << 6) | (bsid << 1),
    (0 << 7) | (0 << 4) | (acmod << 1) | lfeon,
    0,
  ]
  return { box: box('dec3', b), samples }
}

function audioEntry(type: string, channels: number, rate: number, ...ext: Uint8Array[]) {
  return box(
    type,
    [0, 0, 0, 0, 0, 0],
    u16(1),
    u32(0),
    u32(0),
    u16(channels),
    u16(16),
    u16(0),
    u16(0),
    u32((rate & 0xffff) << 16),
    ...ext,
  )
}

function videoEntry(type: string, w: number, h: number, config: Uint8Array) {
  return box(
    type,
    [0, 0, 0, 0, 0, 0],
    u16(1),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    u32(0),
    u16(w),
    u16(h),
    u32(0x00480000),
    u32(0x00480000),
    u32(0),
    u16(1),
    new Uint8Array(32),
    u16(0x18),
    u16(0xffff),
    config,
  )
}

function initSegment(id: number, kind: 'video' | 'audio', timescale: number, entry: Uint8Array, w = 0, h = 0) {
  const ftyp = box('ftyp', str('isom'), u32(1), str('isom'), str('iso6'), str('mp41'))
  const mvhd = fullbox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), u32(0x10000), u16(0x100), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(id + 1))
  const tkhd = fullbox('tkhd', 0, 3, u32(0), u32(0), u32(id), u32(0), u32(0), new Uint8Array(8), u16(0), u16(0), u16(kind === 'audio' ? 0x100 : 0), u16(0), MATRIX, u32(w << 16), u32(h << 16))
  const mdhd = fullbox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0), u16(0x55c4), u16(0))
  const hdlr = fullbox('hdlr', 0, 0, u32(0), str(kind === 'video' ? 'vide' : 'soun'), new Uint8Array(12), str(kind === 'video' ? 'Video' : 'Audio'), [0])
  const xmhd = kind === 'video' ? fullbox('vmhd', 0, 1, new Uint8Array(8)) : fullbox('smhd', 0, 0, u32(0))
  const dinf = box('dinf', fullbox('dref', 0, 0, u32(1), fullbox('url ', 0, 1)))
  const stbl = box(
    'stbl',
    fullbox('stsd', 0, 0, u32(1), entry),
    fullbox('stts', 0, 0, u32(0)),
    fullbox('stsc', 0, 0, u32(0)),
    fullbox('stsz', 0, 0, u32(0), u32(0)),
    fullbox('stco', 0, 0, u32(0)),
  )
  const trak = box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', xmhd, dinf, stbl)))
  const mvex = box('mvex', fullbox('trex', 0, 0, u32(id), u32(1), u32(0), u32(0), u32(0)))
  return concat([ftyp, box('moov', mvhd, trak, mvex)])
}

/**
 * Prepara la pista para MSE. Necesita la primera muestra para los códecs
 * Dolby (la configuración va en la cabecera de cada trama).
 * Devuelve null si el códec no se puede reproducir en el navegador.
 */
export function muxTrack(t: Track, first: Uint8Array): MuxTrack | null {
  const c = t.codec
  if (t.type === 'video') {
    if (!t.priv) return null
    if (c === 'V_MPEG4/ISO/AVC') {
      const codec = `avc1.${hex(t.priv[1])}${hex(t.priv[2])}${hex(t.priv[3])}`
      return {
        kind: 'video',
        codec,
        mime: `video/mp4; codecs="${codec}"`,
        timescale: 90000,
        frameSamples: 0,
        init: initSegment(1, 'video', 90000, videoEntry('avc1', t.width, t.height, box('avcC', t.priv)), t.width, t.height),
      }
    }
    if (c === 'V_MPEGH/ISO/HEVC') {
      const codec = hevcCodec(t.priv)
      return {
        kind: 'video',
        codec,
        mime: `video/mp4; codecs="${codec}"`,
        timescale: 90000,
        frameSamples: 0,
        init: initSegment(1, 'video', 90000, videoEntry('hvc1', t.width, t.height, box('hvcC', t.priv)), t.width, t.height),
      }
    }
    return null
  }
  const rate = t.sampleRate
  if (c.startsWith('A_AAC')) {
    const asc = t.priv && t.priv.length >= 2 ? t.priv : aacConfig(t)
    const ot = asc[0] >> 3
    const codec = `mp4a.40.${ot}`
    // HE-AAC: el reloj de la pista es la frecuencia del núcleo
    return {
      kind: 'audio',
      codec,
      mime: `audio/mp4; codecs="${codec}"`,
      timescale: rate,
      frameSamples: 1024,
      init: initSegment(2, 'audio', rate, audioEntry('mp4a', t.channels, rate, esds(0x40, asc))),
    }
  }
  if (c === 'A_AC3') {
    return {
      kind: 'audio',
      codec: 'ac-3',
      mime: 'audio/mp4; codecs="ac-3"',
      timescale: rate,
      frameSamples: 1536,
      init: initSegment(2, 'audio', rate, audioEntry('ac-3', t.channels, rate, dac3(first))),
    }
  }
  if (c === 'A_EAC3') {
    const d = dec3(first, rate)
    return {
      kind: 'audio',
      codec: 'ec-3',
      mime: 'audio/mp4; codecs="ec-3"',
      timescale: rate,
      frameSamples: d.samples,
      init: initSegment(2, 'audio', rate, audioEntry('ec-3', t.channels, rate, d.box)),
    }
  }
  if (c === 'A_MPEG/L3') {
    return {
      kind: 'audio',
      codec: 'mp4a.6B',
      mime: 'audio/mp4; codecs="mp4a.6B"',
      timescale: rate,
      frameSamples: 1152,
      init: initSegment(2, 'audio', rate, audioEntry('mp4a', t.channels, rate, esds(0x6b, null))),
    }
  }
  return null
}

// ---------- fragmentos ----------

export interface FragSample {
  data: Uint8Array
  dts: number
  duration: number
  cts: number
  key: boolean
}

let seq = 0

export function fragment(trackId: number, samples: FragSample[]): Uint8Array {
  const video = trackId === 1
  const flagsTrun = 0x1 | 0x100 | 0x200 | 0x400 | (video ? 0x800 : 0)
  const perSample = 12 + (video ? 4 : 0)
  const trunSize = 12 + 8 + perSample * samples.length
  const tfhd = fullbox('tfhd', 0, 0x020000, u32(trackId))
  const tfdt = fullbox('tfdt', 1, 0, u64(Math.max(0, samples[0].dts)))
  const mfhd = fullbox('mfhd', 0, 0, u32(++seq))
  const moofSize = 8 + mfhd.length + 8 + tfhd.length + tfdt.length + trunSize
  const entries: number[] = []
  for (const s of samples) {
    entries.push(...u32(s.duration), ...u32(s.data.length), ...u32(s.key ? 0x02000000 : 0x01010000))
    if (video) entries.push(...u32(s.cts | 0))
  }
  const trun = fullbox('trun', 1, flagsTrun, u32(samples.length), u32(moofSize + 8), entries)
  const moof = box('moof', mfhd, box('traf', tfhd, tfdt, trun))
  // las muestras se copian una sola vez: un grupo de 10 s puede pesar 10 MB o más
  const size = samples.reduce((a, s) => a + s.data.length, 8)
  const out = new Uint8Array(moof.length + size)
  out.set(moof)
  out.set([...u32(size), ...str('mdat')], moof.length)
  let o = moof.length + 8
  for (const s of samples) {
    out.set(s.data, o)
    o += s.data.length
  }
  return out
}
