// Lectura de EBML, el formato binario de Matroska (.mkv / .webm).

export const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Duration: 0x4489,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  FlagDefault: 0x88,
  CodecID: 0x86,
  Name: 0x536e,
  CodecPrivate: 0x63a2,
  DefaultDuration: 0x23e383,
  Language: 0x22b59c,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
  ContentEncodings: 0x6d80,
  ContentEncoding: 0x6240,
  ContentCompression: 0x5034,
  ContentCompAlgo: 0x4254,
  ContentCompSettings: 0x4255,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  BlockDuration: 0x9b,
  ReferenceBlock: 0xfb,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  Tags: 0x1254c367,
  Chapters: 0x1043a770,
  Attachments: 0x1941a469,
  Void: 0xec,
} as const

/** Elementos que pueden aparecer directamente dentro de Segment. */
export const TOP_LEVEL = new Set<number>([
  ID.SeekHead,
  ID.Info,
  ID.Tracks,
  ID.Cluster,
  ID.Cues,
  ID.Tags,
  ID.Chapters,
  ID.Attachments,
  ID.Void,
])

export const UNKNOWN = -1

export interface Header {
  id: number
  /** tamaño del contenido, o UNKNOWN */
  size: number
  /** bytes que ocupa la cabecera (id + tamaño) */
  len: number
}

/** Lee una cabecera de elemento en `pos`. Devuelve null si faltan bytes. */
export function readHeader(b: Uint8Array, pos: number): Header | null {
  if (pos >= b.length) return null
  const first = b[pos]
  const idLen = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0
  if (!idLen) throw new Error('EBML: ID no válido')
  if (pos + idLen >= b.length) return null
  let id = 0
  for (let i = 0; i < idLen; i++) id = id * 256 + b[pos + i]
  const s = readVint(b, pos + idLen)
  if (!s) return null
  return { id, size: s.unknown ? UNKNOWN : s.value, len: idLen + s.len }
}

/** Entero de longitud variable (tamaños). */
export function readVint(b: Uint8Array, pos: number): { value: number; len: number; unknown: boolean } | null {
  if (pos >= b.length) return null
  const first = b[pos]
  let len = 1
  let mask = 0x80
  while (len <= 8 && !(first & mask)) {
    len++
    mask >>= 1
  }
  if (len > 8) throw new Error('EBML: tamaño no válido')
  if (pos + len > b.length) return null
  let value = first & (mask - 1)
  let allOnes = value === mask - 1
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[pos + i]
    if (b[pos + i] !== 0xff) allOnes = false
  }
  return { value, len, unknown: allOnes }
}

export function readUint(b: Uint8Array, pos: number, size: number): number {
  let v = 0
  for (let i = 0; i < size; i++) v = v * 256 + b[pos + i]
  return v
}

export function readFloat(b: Uint8Array, pos: number, size: number): number {
  const dv = new DataView(b.buffer, b.byteOffset + pos, size)
  return size === 4 ? dv.getFloat32(0) : size === 8 ? dv.getFloat64(0) : 0
}

export function readString(b: Uint8Array, pos: number, size: number): string {
  let end = pos + size
  while (end > pos && b[end - 1] === 0) end--
  return new TextDecoder().decode(b.subarray(pos, end))
}

/** Recorre los hijos de un elemento cuyo contenido está entero en `b`. */
export function* children(b: Uint8Array, start: number, end: number): Generator<Header & { pos: number }> {
  let pos = start
  while (pos < end) {
    const h = readHeader(b, pos)
    if (!h) return
    const size = h.size === UNKNOWN ? end - pos - h.len : h.size
    yield { ...h, size, pos: pos + h.len }
    pos += h.len + size
  }
}
