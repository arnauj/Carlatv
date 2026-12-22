// Pistas de audio y subtítulos: misma interfaz para los tres modos del
// reproductor (.mkv convertido aquí, vídeo nativo y hls.js).
import type Hls from 'hls.js'
import { langCode } from '../mkv/player'

export interface TrackOpt {
  id: string
  label: string
  /** código corto ("es", "en"…) */
  lang: string
  forced?: boolean
}

export interface TrackState {
  audios: TrackOpt[]
  audio: string | null
  subs: TrackOpt[]
  /** '' = sin subtítulos */
  sub: string
}

export const NO_TRACKS: TrackState = { audios: [], audio: null, subs: [], sub: '' }

let names: Intl.DisplayNames | null = null
function langName(code: string): string {
  if (!code || code === 'un' || code === 'und') return ''
  try {
    names ??= new Intl.DisplayNames(['es'], { type: 'language' })
    const n = names.of(code)
    return n ? n[0].toUpperCase() + n.slice(1) : code
  } catch {
    return code
  }
}

export function trackLabel(name: string | undefined, language: string | undefined, i: number, channels?: number): string {
  const lang = langName(langCode(language))
  const n = (name ?? '').trim()
  let label = n && lang && !n.toLowerCase().includes(lang.toLowerCase()) ? `${lang} · ${n}` : n || lang || `Pista ${i + 1}`
  if (channels && channels > 2) label += channels === 6 ? ' · 5.1' : channels === 8 ? ' · 7.1' : ` · ${channels} canales`
  return label
}

export const isForced = (name: string | undefined) => /forz|forced/i.test(name ?? '')

/** Subtítulo que conviene mostrar al empezar: el idioma preferido o, si no, los forzados del audio. */
export function defaultSub(subs: TrackOpt[], subLang: string, audioLang: string): string {
  if (subLang) {
    const s = subs.find((t) => t.lang === subLang && !t.forced) ?? subs.find((t) => t.lang === subLang)
    if (s) return s.id
  }
  const f = subs.find((t) => t.forced && t.lang === audioLang)
  return f?.id ?? ''
}

// ---------- vídeo nativo (Safari, mp4, HLS nativo) ----------

type AudioTrackLike = { enabled: boolean; label: string; language: string }
type AudioTrackListLike = ArrayLike<AudioTrackLike> & EventTarget

const audioList = (v: HTMLVideoElement) => (v as HTMLVideoElement & { audioTracks?: AudioTrackListLike }).audioTracks
const textList = (v: HTMLVideoElement) =>
  Array.from(v.textTracks).filter((t) => t.kind === 'subtitles' || t.kind === 'captions')

export function nativeTracks(v: HTMLVideoElement): TrackState {
  const at = audioList(v)
  const audios: TrackOpt[] = at
    ? Array.from(at).map((t, i) => ({ id: String(i), label: trackLabel(t.label, t.language, i), lang: langCode(t.language) }))
    : []
  const audio = at ? Array.from(at).findIndex((t) => t.enabled) : -1
  const tts = textList(v)
  const subs = tts.map((t, i) => ({
    id: String(i),
    label: trackLabel(t.label, t.language, i),
    lang: langCode(t.language),
    forced: isForced(t.label),
  }))
  const sub = tts.findIndex((t) => t.mode === 'showing')
  return { audios, audio: audio >= 0 ? String(audio) : null, subs, sub: sub >= 0 ? String(sub) : '' }
}

export function nativeSetAudio(v: HTMLVideoElement, id: string) {
  const at = audioList(v)
  if (!at) return
  Array.from(at).forEach((t, i) => (t.enabled = String(i) === id))
}

export function nativeSetSub(v: HTMLVideoElement, id: string) {
  textList(v).forEach((t, i) => (t.mode = String(i) === id ? 'showing' : 'disabled'))
}

/** Avisa cuando cambian las pistas del vídeo. */
export function watchNative(v: HTMLVideoElement, cb: () => void): () => void {
  const at = audioList(v)
  const evs = ['addtrack', 'removetrack', 'change']
  evs.forEach((e) => {
    at?.addEventListener(e, cb)
    v.textTracks.addEventListener(e, cb)
  })
  v.addEventListener('loadedmetadata', cb)
  return () => {
    evs.forEach((e) => {
      at?.removeEventListener(e, cb)
      v.textTracks.removeEventListener(e, cb)
    })
    v.removeEventListener('loadedmetadata', cb)
  }
}

// ---------- hls.js ----------

export function hlsTracks(h: Hls): TrackState {
  const audios = h.audioTracks.map((t, i) => ({ id: String(i), label: trackLabel(t.name, t.lang, i), lang: langCode(t.lang) }))
  const subs = h.subtitleTracks.map((t, i) => ({
    id: String(i),
    label: trackLabel(t.name, t.lang, i),
    lang: langCode(t.lang),
    forced: !!t.forced || isForced(t.name),
  }))
  return {
    audios,
    audio: h.audioTrack >= 0 ? String(h.audioTrack) : null,
    subs,
    sub: h.subtitleTrack >= 0 ? String(h.subtitleTrack) : '',
  }
}
