import type Hls from 'hls.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, cleanTitle, formatTime, type EpgEntry, type Item } from '../api'
import { useApp, type ChannelRef, type PlayRequest } from '../ctx'
import { store, useStore, type Playlist } from '../store'
import { Icon } from './Icon'
import { SeekBar } from './SeekBar'
import { ChannelRow, channelKey } from './Cards'
import { audioSupported, langCode, MkvPlayer, mseAvailable, subtitleText } from '../mkv/player'
import {
  defaultSub,
  hlsTracks,
  isForced,
  nativeSetAudio,
  nativeSetSub,
  nativeTracks,
  NO_TRACKS,
  trackLabel,
  watchNative,
  type TrackOpt,
  type TrackState,
} from './tracks'
import { hlsKnown, hlsUrlFor, hostBroken, hostCues, hostInfo, markHostBroken, probeHls, withAudio } from '../hlsBridge'
import { cachedCheck, checkLive, problemText, rememberCheck } from '../liveCheck'
import { castLoad, castPause, castSeek, castStop, castToggle, initCast, onCast, requestCast, type CastState } from '../cast'
import { isKey, isTv, KEY } from '../tv'
import { logCut, wasKilled } from '../playlog'
import { normalizeServerUrl } from '../backend'
import { nextEpisode } from '../seriesPlan'
import { SubTracks } from '../subs'
import { forgetPlaying, rememberPlaying } from '../session'
import { forgetTv, isReceiver, linkedTv, pairTv, playOnTv, REMOTE_EVENT, sendTv, slimRequest, STATUS_EVENT, tvLinkAvailable, tvState, type LinkedTv, type TvMsg, type TvStatus } from '../tvlink'

/** direct: el navegador abre el fichero · compat: remux en el servidor · mse: remux .mkv en el propio navegador ·
 *  host: el .mkv llega como HLS desde el hosting y lo reproduce el iPhone, sin pasar por la memoria de la página */
type Mode = 'direct' | 'compat' | 'mse' | 'host'

/** Se mantienen al pasar de un vídeo a otro (el reproductor se vuelve a montar). */
let keptRate = 1
type Sleep = { at: number } | { end: true } | null
let keptSleep: Sleep = null
const RATES = [0.75, 1, 1.25, 1.5, 2]

/** Hemos visto algún receptor AirPlay en esta sesión (en modo .mkv Safari no lo indica). */
let airplaySeen = false
if ('WebKitPlaybackTargetAvailabilityEvent' in window) probeHls()

const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
// el iPhone reproduce HLS por sí mismo: hls.js solo se descarga donde se usa
let hlsLib: Promise<typeof Hls> | null = null
const loadHls = () =>
  (hlsLib ??= import('hls.js').then(
    (m) => m.default,
    (e) => {
      hlsLib = null // sin red: que se pueda reintentar
      throw e
    },
  ))
const nativeHls = () => document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== ''

/** Formatos que el navegador suele reproducir directamente. */
function directPlayable(ext: string) {
  const e = ext.toLowerCase()
  if (['mp4', 'm4v', 'mov', 'm3u8'].includes(e)) return true
  if (e === 'webm' || e === 'mkv') return !isIOS // Chrome/Android sí, Safari no
  return false
}

/** se está enviando a la tele (sobrevive al cambiar de episodio o canal) */
let tvSending = false
let tvHandoff = 0

export function Player({ req, onClose, onNext }: { req: PlayRequest; onClose: () => void; onNext: (r: PlayRequest) => void }) {
  /** pasar a otro episodio o canal (si se está enviando a la tele, lo nuevo también va allí) */
  const next = (r: PlayRequest) => {
    tvHandoff = Date.now()
    onNext(r)
  }
  const { pid, playlist, ffmpeg } = useApp()
  const forceCompat = useStore((s) => s.settings.forceCompat)
  const audioLang = useStore((s) => s.settings.audioLang)
  const subLang = useStore((s) => s.settings.subLang)
  const mkvVia = useStore((s) => s.settings.mkvVia)
  const autoNext = useStore((s) => s.settings.autoNext)
  const favs = useStore((s) => s.favorites[pid])
  // en un episodio, el corazón es el de la serie
  const favKind = req.series ? 'series' : req.kind
  const favId = req.series?.id ?? req.id
  const isFav = !!favs?.some((f) => f.kind === favKind && f.id === favId)

  const video = useRef<HTMLVideoElement>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const hls = useRef<Hls | null>(null)
  const hideTimer = useRef<number>(0)

  /** programa ya emitido de un canal: se ve como un vídeo (con barra de tiempo) */
  const catchup = req.kind === 'live' ? req.catchup : undefined
  const live = req.kind === 'live' && !catchup
  const canMse = !catchup && !live && ['mkv', 'webm'].includes(req.ext.toLowerCase()) && mseAvailable()
  const initialMode: Mode =
    !catchup && !live && ffmpeg && (forceCompat || !directPlayable(req.ext))
      ? 'compat'
      : canMse && !directPlayable(req.ext)
        ? isIOS && !hostBroken() && (mkvVia === 'host' || (mkvVia === 'auto' && wasKilled()))
          ? 'host'
          : 'mse'
        : 'direct'
  const [mode, setMode] = useState<Mode>(initialMode)
  /** en modo compat, segundo del contenido en el que empieza el stream */
  const [offset, setOffset] = useState(0)
  const [startAt, setStartAt] = useState(req.resume ?? 0)
  /** reanudando: el vídeo aún no ha llegado a este segundo (se muestra ya en la barra) */
  const [resuming, setResuming] = useState<number | null>(req.resume && req.resume > 1 ? req.resume : null)
  const [playing, setPlaying] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [error, setError] = useState<string | null>(null)
  /** se oye pero no hay imagen: el iPhone no sabe decodificar el vídeo de esta señal */
  const [noVideo, setNoVideo] = useState(false)
  const [alts, setAlts] = useState<{ id: number; name: string; icon: string | null }[]>([])
  /** canal que el iPhone no puede mostrar (analizado en el hosting) */
  const [incompat, setIncompat] = useState<string[] | null>(null)
  /** el usuario quiere intentarlo igualmente */
  const [forceTry, setForceTry] = useState(false)
  useEffect(() => setForceTry(false), [req.id])
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(req.duration ?? 0)
  const [controls, setControls] = useState(true)
  const [epg, setEpg] = useState<EpgEntry[]>([])
  const [ended, setEnded] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  /** el navegador solo ha dejado empezar sin sonido: se activa con el primer toque */
  const [silent, setSilent] = useState(false)
  /** cuenta atrás para el siguiente episodio (segundos) */
  const [nextIn, setNextIn] = useState<number | null>(null)
  const [rate, setRateState] = useState(keptRate)
  const [sleep, setSleepState] = useState<Sleep>(keptSleep)
  const setRate = (r: number) => {
    keptRate = r
    setRateState(r)
  }
  const setSleep = (s: Sleep) => {
    keptSleep = s
    setSleepState(s)
  }
  /** aviso si el proveedor dice que la conexión está ocupada */
  const [busyMsg, setBusyMsg] = useState<string | null>(null)
  /** la tele vinculada tiene algo abierto (y con ello la única conexión) */
  /** el proveedor dice que la conexión está ocupada (se reintenta más tiempo) */
  const busyRef = useRef(false)
  /** reintentando en silencio mientras el proveedor suelta la conexión */
  const [retrying, setRetrying] = useState(false)
  const [busyTv, setBusyTv] = useState<{ code: string; name: string; title?: string } | null>(null)
  /** doble toque: ±10 s acumulados */
  const [ripple, setRipple] = useState<{ side: 'l' | 'r'; secs: number; n: number } | null>(null)
  const tapRef = useRef<{ t: number; side: 'l' | 'r' | null; timer: number; secs: number; base: number } | null>(null)
  const swipeRef = useRef<{ x: number; y: number; touch: boolean } | null>(null)
  const swiped = useRef(false)

  // ---------- pistas de audio y subtítulos ----------
  const [tracks, setTracks] = useState<TrackState>(NO_TRACKS)
  const [trackMenu, setTrackMenu] = useState(false)
  /** .mkv: pista de audio elegida (cambiarla reinicia la conversión) */
  const [audioPick, setAudioPick] = useState<number | null>(null)
  /** subtítulo elegido por el usuario en este vídeo */
  const subPick = useRef<string | null>(null)
  const subsRef = useRef<SubTracks | null>(null)
  const trackCtl = useRef<{ audio: (id: string) => void; sub: (id: string) => void } | null>(null)
  const prefDone = useRef({ audio: false, sub: false })

  const { title } = cleanTitle(req.title)

  // ---------- siguiente episodio ----------
  // cada episodio trae solo el inmediato: al encadenar varios, se busca aquí
  const [found, setFound] = useState<PlayRequest>()
  const nextReq = req.next ?? found
  const seriesId = req.series?.id
  useEffect(() => {
    if (nextReq || !seriesId || req.kind !== 'series') return
    let off = false
    nextEpisode(pid, seriesId, req.id).then(
      (r) => !off && setFound(r),
      () => {}, // sin red: se repite al acabar el episodio
    )
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, seriesId, req.id, ended])

  // ---------- Chromecast ----------
  const [gcast, setCast] = useState<CastState | null>(null)
  const [castReady, setCastReady] = useState(false)
  // ---------- enviar a una tele con CarlaTV (Android TV...) ----------
  const [tvAvail, setTvAvail] = useState(false)
  const [tv, setTv] = useState<LinkedTv | null>(() => linkedTv())
  const [tvOn, setTvOn] = useState(false)
  const [tvSt, setTvSt] = useState<TvStatus | null>(null)
  const [tvAsk, setTvAsk] = useState(false)
  const tvName = tv?.name ?? 'la tele'
  const cast: CastState | null = tvOn
    ? {
        available: true,
        connected: true,
        device: tvName,
        playing: !!tvSt && !tvSt.paused,
        // la tele informa cada 2 s: estimamos dónde va ahora
        time: tvSt ? tvSt.pos + (tvSt.paused || !tvSt.at ? 0 : Math.max(0, Math.min(5, Date.now() / 1000 - tvSt.at))) : 0,
        duration: tvSt?.dur ?? 0,
      }
    : gcast
  const casting = !!cast?.connected
  const castTime = useRef(0)
  const tvTime = useRef(0)
  const wasCasting = useRef(false)
  useEffect(() => {
    let off = () => {}
    initCast().then((ok) => {
      setCastReady(ok)
      if (ok)
        off = onCast((c) => {
          if (c.connected && c.time > 0) castTime.current = c.time
          setCast(c)
        })
    })
    return () => off()
  }, [])
  useEffect(() => {
    if (!isReceiver) tvLinkAvailable().then(setTvAvail)
  }, [])
  /** dirección del vídeo en el proveedor, para lo que lo abre por su cuenta (tele, Chromecast, VLC, Infuse) */
  const providerUrl = (ext: string) => {
    if (catchup) {
      const mins = Math.floor((Math.min(catchup.end, Date.now() / 1000 - 60) - catchup.start) / 60)
      return (mins > 0 && api.timeshiftUrl(pid, req.id, catchup.start, mins, true)) || ''
    }
    const [user, pass] = [playlist.username, playlist.password].map((s) => encodeURIComponent(s.trim()))
    return `${normalizeServerUrl(playlist.url)}/${req.kind}/${user}/${pass}/${req.id}.${ext}`
  }
  /** manda lo que se ve a la tele y deja de reproducirlo aquí (libera la conexión) */
  const toTv = async (t: LinkedTv) => {
    setTvAsk(false)
    const at = localPos.current
    tvTime.current = at
    try {
      // dirección directa del vídeo para las teles que usan su propio reproductor (tv.html)
      const http = (u: string) => u.replace(/^https:/i, 'http:')
      const src = http(providerUrl(live ? 'm3u8' : req.ext))
      await playOnTv(t.code, playlist, { ...slimRequest({ ...req, next: nextReq }, live ? undefined : at), src, alt: live ? http(providerUrl('ts')) : undefined })
      setTvSt(null)
      setTvOn(true)
      tvSending = true
      setNotice(null)
    } catch (e) {
      if ((e as { status?: number }).status === 404) {
        forgetTv()
        setTv(null)
        setTvAsk(true)
        setNotice('Esa tele ya no está vinculada: escribe el código que muestra ahora.')
      } else setNotice((e as Error).message)
    }
  }
  const tvCmd = (m: TvMsg) => tv && void sendTv(tv.code, m).catch(() => {})
  const rToggle = () => {
    if (!tvOn) return castToggle()
    // orden explícita (no «alternar»): dos toques rápidos no se anulan entre sí
    const pause = !!tvSt && !tvSt.paused
    setTvSt((st) => (st ? { ...st, paused: pause } : st))
    tvSeekAt.current = Date.now()
    tvCmd({ type: 'cmd', cmd: pause ? 'pause' : 'play' })
  }
  const rSeek = (t: number) => {
    if (!tvOn) return castSeek(t)
    setTvSt((st) => (st ? { ...st, pos: t, at: Date.now() / 1000 } : st))
    tvSeekAt.current = Date.now()
    tvCmd({ type: 'cmd', cmd: 'seek', t })
  }
  const rStop = () => {
    if (!tvOn) return castStop()
    tvCmd({ type: 'cmd', cmd: 'stop' })
    // posición estimada de la tele ahora mismo
    if (cast && cast.time > 0) tvTime.current = cast.time
    tvSending = false
    setTvOn(false)
    // seguimos aquí donde iba la tele
    if (!live && tvTime.current > 0) setStartAt(tvTime.current)
  }
  const tvSeekAt = useRef(0)
  // estado de la tele mientras se le envía (para el mando)
  useEffect(() => {
    if (!tvOn || !tv) return
    let off = false
    const tick = () =>
      tvState(tv.code)
        .then((r) => {
          if (off || !r.status || r.status.key !== `${req.kind}:${req.id}`) return
          // justo después de una orden, la tele aún informa del estado anterior
          if (Date.now() - tvSeekAt.current < 3000) return
          setTvSt({ ...r.status, at: Date.now() / 1000 })
          if (r.status.pos > 0) tvTime.current = r.status.pos
        })
        .catch(() => {})
    tick()
    const iv = window.setInterval(tick, 2000)
    return () => {
      off = true
      window.clearInterval(iv)
    }
  }, [tvOn, tv, req.kind, req.id])
  // al pasar de episodio o de canal mientras se envía, lo nuevo va también a la tele
  useEffect(() => {
    if (tvSending && tv && Date.now() - tvHandoff < 3000) toTv(tv)
    else tvSending = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  /** en la tele: si el navegador no deja empezar con sonido, empezamos en silencio */
  const tvAutoplay = (v: HTMLVideoElement, e: unknown) => {
    if ((e as Error)?.name !== 'NotAllowedError' || v.muted) return false
    // al volver solos de un corte seguimos sin sonido en vez de quedarnos parados
    if (!isReceiver && !req.interrupted && !everPlayed.current) return false
    v.muted = true
    if (!isReceiver) {
      setSilent(true)
      v.play().catch(() => {
        // ni sin sonido (modo de bajo consumo): habrá que pulsar play
        v.muted = false
        setSilent(false)
        setWaiting(false)
      })
      return true
    }
    v.play().catch(() => {})
    setNotice('Pulsa OK en el mando para activar el sonido')
    return true
  }

  // ---------- AirPlay (Safari) ----------
  const airplaySupported = 'WebKitPlaybackTargetAvailabilityEvent' in window
  /** dirección del .mkv que se reproduce (para su versión HLS en AirPlay) */
  const currentSrcRef = useRef('')
  /** el .mkv en curso lleva su versión HLS para AirPlay */
  const airplayRef = useRef(false)
  const [airplayAvail, setAirplayAvail] = useState(false)
  const [airplaying, setAirplaying] = useState(false)
  useEffect(() => {
    const v = video.current
    if (!v || !airplaySupported) return
    const avail = (e: Event) => {
      const ok = (e as Event & { availability: string }).availability === 'available'
      if (ok) airplaySeen = true
      setAirplayAvail(ok)
    }
    const wireless = () => {
      const on = !!(v as HTMLVideoElement & { webkitCurrentPlaybackTargetIsWireless?: boolean }).webkitCurrentPlaybackTargetIsWireless
      setAirplaying(on)
      if (on) setAirPrep(null)
    }
    v.addEventListener('webkitplaybacktargetavailabilitychanged', avail)
    v.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', wireless)
    return () => {
      v.removeEventListener('webkitplaybacktargetavailabilitychanged', avail)
      v.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', wireless)
    }
  }, [airplaySupported])
  const mkvRef = useRef<MkvPlayer | null>(null)
  const airplayUrlRef = useRef<string | null>(null)
  /** preparando la versión para la tele (soltando antes la única conexión) */
  const [airPrep, setAirPrep] = useState<null | 'working' | 'ready'>(null)
  const showPicker = () => {
    const v = video.current as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void }) | null
    v?.webkitShowPlaybackTargetPicker?.()
  }
  const airplay = () => {
    if (mode === 'mse' && !airplayRef.current) {
      setNotice(
        'Este vídeo (.mkv) no se puede enviar por AirPlay: el Apple TV no abre ese formato. Usa «Duplicar pantalla» desde el Centro de control.',
      )
      return
    }
    if (mode === 'mse' && airplayUrlRef.current && !airplaying) {
      // la cuenta solo admite una conexión y el proveedor tarda en soltarla:
      // dejamos de descargar aquí y preparamos en el hosting la versión para
      // la tele; cuando esté lista, se elige el televisor
      mkvRef.current?.holdForAirplay(120000)
      setAirPrep('working')
      const ctl = new AbortController()
      const t = setTimeout(() => ctl.abort(), 100000)
      fetch(airplayUrlRef.current, { signal: ctl.signal })
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status))
          setAirPrep('ready')
        })
        .catch(() => {
          setAirPrep(null)
          mkvRef.current?.holdForAirplay(0)
          setNotice('No se pudo preparar el vídeo para la tele: el proveedor sigue viendo tu conexión ocupada. Espera un minuto y vuelve a intentarlo.')
        })
        .finally(() => clearTimeout(t))
      return
    }
    showPicker()
  }

  /** última posición vista aquí (para empezar en la tele desde el mismo punto) */
  const localPos = useRef(req.resume ?? 0)

  // ---------- recuperación automática ----------
  /** reconexiones seguidas sin que la reproducción se haya asentado */
  const recoveries = useRef(0)
  const recoverRef = useRef<(why: string, counted?: boolean, skip?: number) => void>(() => {})
  /** recarga la fuente en el punto actual, más `skip` segundos (en directo, en el momento actual) */
  const recover = (why: string, counted = true, skip = 0) => recoverRef.current(why, counted, skip)
  /** aguantamos cortes de hasta ~1,5 min */
  const maxRecoveries = 6
  /** este vídeo ya ha llegado a verse: un fallo ahora es un corte, no que no se pueda abrir */
  const everPlayed = useRef(false)
  /** última vez que avanzaba (para distinguir una pausa del usuario de una por el fallo) */
  const lastMove = useRef(0)
  /** ha fallado estando en pausa: se recarga al darle a seguir (con estos segundos de salto) */
  const pending = useRef<number | null>(null)
  const resumePending = (): boolean => {
    if (pending.current === null) return false
    recover('error', true, pending.current)
    return true
  }
  /** anota por qué se ha parado (Ajustes → Cortes recientes) */
  const note = (why: string) => logCut(req.subtitle ?? title, live ? 0 : localPos.current, mkvRef.current ? `${why} (${mkvRef.current.stats})` : modeRef.current === 'host' ? `${why} (por el hosting)` : why)
  const modeRef = useRef(mode)
  modeRef.current = mode
  /** el hosting no ha podido: se convierte aquí, desde el mismo punto */
  const hostToLocal = (why: string) => {
    note(`El hosting no ha podido: ${why}. Se convierte en el iPhone`)
    markHostBroken()
    recoveries.current = 0
    setNotice(null)
    if (localPos.current > 1) setStartAt(localPos.current)
    setMode('mse')
  }
  /** última pausa pedida desde la app: las demás las pone el sistema */
  const askedPause = useRef(0)
  const pause = () => {
    askedPause.current = Date.now()
    video.current?.pause()
  }
  useEffect(() => {
    if (error) note(`Error: ${error}`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error])
  /** punto dañado del fichero: si falla otra vez en el mismo sitio, lo saltamos */
  const badSpot = useRef({ t: -1000, n: 0 })
  /** final antes de tiempo: si se repite en el mismo punto, es que acaba ahí */
  const earlyEnd = useRef(-1000)
  /** cuándo se abrió este canal (para los reintentos al cambiar de canal) */
  const zapStart = useRef(Date.now())
  useEffect(() => {
    zapStart.current = Date.now()
  }, [req.id])
  const backoff = (n: number) => [2000, 4000, 8000, 15000, 30000, 30000][n] ?? 30000

  // ---------- carga de la fuente ----------
  useEffect(() => {
    const v = video.current
    if (!v) return
    // enviando a la tele: no reproducimos aquí (y liberamos la única conexión)
    if (casting) {
      setError(null)
      setWaiting(false)
      return
    }
    let cancelled = false
    pending.current = null
    setError(null)
    setWaiting(true)
    setEnded(false)
    setResuming(!live && mode !== 'compat' && startAt > 1 ? startAt : null)

    let currentSrc = ''
    let unwatch = () => {}
    let stopHost = () => {}
    trackCtl.current = null
    /** aplica una vez el idioma preferido de audio y subtítulos */
    const applyPrefs = (st: TrackState, setA: (id: string) => void, setS: (id: string) => void) => {
      let aLang = st.audios.find((a) => a.id === st.audio)?.lang ?? ''
      if (!prefDone.current.audio && st.audios.length) {
        prefDone.current.audio = true
        const a = st.audios.find((t) => t.lang === audioLang)
        if (a && a.id !== st.audio) {
          setA(a.id)
          aLang = a.lang
        }
      }
      if (!prefDone.current.sub && st.subs.length) {
        prefDone.current.sub = true
        const s = defaultSub(st.subs, subLang, aLang)
        if (s !== st.sub) setS(s)
      }
    }
    /** las pistas las ponemos nosotros (hosting), no las que vea el navegador */
    let ownTracks = false
    const attach = (src: string, isHls: boolean, seek: number) => {
      currentSrc = src
      // Safari (iPhone/iPad) reproduce HLS de forma nativa; en el resto usamos hls.js
      if (!isHls || (isIOS && nativeHls())) return attachWith(null, src, seek)
      loadHls().then(
        (H) => !cancelled && attachWith(H.isSupported() ? H : null, src, seek),
        () => {
          if (cancelled) return
          setError('No se pudo cargar el reproductor. Comprueba la conexión y pulsa Reintentar.')
          setWaiting(false)
        },
      )
    }
    const attachWith = (Hls: Awaited<ReturnType<typeof loadHls>> | null, src: string, seek: number) => {
      if (Hls) {
        const h = new Hls({
          lowLatencyMode: false,
          backBufferLength: 30,
          maxBufferLength: live ? 20 : 60,
          startPosition: seek > 0 ? seek : -1,
        })
        hls.current = h
        const setA = (id: string) => (h.audioTrack = +id)
        const setS = (id: string) => {
          h.subtitleTrack = id === '' ? -1 : +id
          h.subtitleDisplay = id !== ''
        }
        const upd = () => {
          if (cancelled || ownTracks) return
          applyPrefs(hlsTracks(h), setA, setS)
          setTracks(hlsTracks(h))
        }
        for (const ev of [
          Hls.Events.MANIFEST_PARSED,
          Hls.Events.AUDIO_TRACKS_UPDATED,
          Hls.Events.SUBTITLE_TRACKS_UPDATED,
          Hls.Events.AUDIO_TRACK_SWITCHED,
          Hls.Events.SUBTITLE_TRACK_SWITCH,
        ] as const)
          h.on(ev, upd)
        trackCtl.current = {
          audio: (id) => setA(id),
          sub: (id) => {
            setS(id)
            upd()
          },
        }
        let netErrs = 0
        let mediaErrs = 0
        h.on(Hls.Events.FRAG_BUFFERED, () => {
          netErrs = 0
        })
        h.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal) return
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && data.details !== 'manifestLoadError' && netErrs < 4) {
            netErrs++
            window.setTimeout(() => !cancelled && h.startLoad(), 1000 * netErrs)
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaErrs < 3) {
            // la recomendación de hls.js: recuperar y, si vuelve a fallar, cambiar el códec de audio
            mediaErrs++
            if (mediaErrs === 2) h.swapAudioCodec()
            h.recoverMediaError()
          } else fail(describe(data.response?.code, data.details))
        })
        h.loadSource(src)
        h.attachMedia(v)
      } else {
        const upd = () => {
          if (cancelled || ownTracks) return
          applyPrefs(nativeTracks(v), (id) => nativeSetAudio(v, id), (id) => nativeSetSub(v, id))
          setTracks(nativeTracks(v))
        }
        unwatch = watchNative(v, upd)
        trackCtl.current = {
          audio: (id) => {
            nativeSetAudio(v, id)
            upd()
          },
          sub: (id) => {
            nativeSetSub(v, id)
            upd()
          },
        }
        v.src = src
        if (seek > 0) {
          const onMeta = () => {
            v.currentTime = seek
            v.removeEventListener('loadedmetadata', onMeta)
          }
          v.addEventListener('loadedmetadata', onMeta)
        }
      }
      v.play().catch((e) => {
        if (tvAutoplay(v, e)) return
        /* el usuario tendrá que pulsar play (política de autoplay) */
        setWaiting(false)
      })
    }

    /** corte a mitad de un vídeo: se vuelve a cargar solo en el mismo punto. false = no quedan intentos */
    let recovering = false
    const recoverVod = (decode: boolean, why: string) => {
      if (recovering) return true
      if (live || !everPlayed.current || recoveries.current >= maxRecoveries) return false
      recovering = true
      note(why)
      let skip = 0
      if (decode) {
        const b = badSpot.current
        const same = Math.abs(localPos.current - b.t) < 10
        badSpot.current = { t: localPos.current, n: same ? b.n + 1 : 0 }
        skip = badSpot.current.n * 10
      }
      if (v.paused && Date.now() - lastMove.current > 5000) {
        pending.current = skip // en pausa: no lo ponemos en marcha sin que lo pida
        setWaiting(false)
        return true
      }
      setNotice(`Reconectando… (${recoveries.current + 1}/${maxRecoveries})`)
      setWaiting(true)
      window.setTimeout(() => !cancelled && recover('error', true, skip), decode ? 500 : backoff(recoveries.current))
      return true
    }

    const fail = async (msg: string, decode = false) => {
      if (cancelled) return
      // en directo, un corte suele ser pasajero: reintentamos solos antes de mostrar el error
      // al cambiar de canal el proveedor tarda en soltar el anterior (1 conexión):
      // mientras no haya arrancado, reintentamos cada 3 s en silencio hasta ~90 s
      const since = Date.now() - zapStart.current
      if ((live || isReceiver || busyRef.current) && !progress.current.played && since < (busyRef.current ? 180000 : 90000)) {
        setNotice(`${live ? 'Conectando con el canal' : 'Abriendo'}… el proveedor está cerrando la conexión anterior (${Math.round(since / 1000)} s)`)
        setWaiting(true)
        setRetrying(true)
        window.setTimeout(() => !cancelled && recover('zap', false), 3000)
        return
      }
      if (live && recoveries.current < maxRecoveries) {
        setNotice(`Reconectando… (${recoveries.current + 1}/${maxRecoveries})`)
        setWaiting(true)
        window.setTimeout(() => !cancelled && recover('error'), backoff(recoveries.current))
        return
      }
      if (mode === 'host' && (!everPlayed.current || recoveries.current >= 2)) return hostToLocal(msg)
      // si a la segunda el navegador sigue sin poder y hay otra forma de abrirlo, se cambia abajo
      const alternative = mode === 'direct' && (ffmpeg || canMse) && decode && recoveries.current >= 2
      if (!alternative && recoverVod(decode, msg)) return
      // ¿El servidor devolvió un error (proveedor caído, límite de conexiones...)?
      const serverError = await api.diagnose!(currentSrc)
      if (cancelled) return
      const keepPlace = () => everPlayed.current && setStartAt(localPos.current)
      // si el fichero llega bien pero el navegador no lo entiende, probamos el modo compatible
      if (!serverError && mode === 'direct' && !live && ffmpeg) {
        keepPlace()
        setMode('compat')
        return
      }
      // sin servidor: re-empaquetamos el .mkv en el propio navegador
      if (!serverError && mode === 'direct' && canMse) {
        keepPlace()
        setMode('mse')
        return
      }
      if (mode === 'mse') {
        setError(msg)
        setWaiting(false)
        return
      }
      if (live && isIOS && !forceTry) {
        const c = await checkLive(pid, req.id, currentSrc)
        if (cancelled) return
        if (c && !c.ios) {
          setIncompat(c.problems)
          setWaiting(false)
          return
        }
      }
      let message = serverError ?? msg
      if (!serverError && api.mode === 'direct') {
        message =
          isIOS && !directPlayable(req.ext)
            ? `Este iPhone no puede reproducir vídeos .${req.ext} en el navegador (hace falta iOS 17.1 o posterior). Ábrelo en VLC o configura un servidor CarlaTV (Ajustes).`
            : 'No se pudo reproducir. Puede que el proveedor rechace la conexión (¿tu única conexión está en uso en otro dispositivo?) o que el formato no sea compatible con este navegador.'
      }
      setError(message)
      setWaiting(false)
    }
    ;(v as HTMLVideoElement & { _fail?: (m: string, decode?: boolean) => void })._fail = fail

    let mkv: MkvPlayer | null = null
    if (live) {
      const url = api.playUrl(pid, 'live', req.id, 'm3u8')
      setIncompat(null)
      const known = isIOS && !forceTry ? cachedCheck(pid, req.id) : null
      if (known && !known.ios) {
        // ya sabemos que aquí no se ve: ni lo intentamos (y no gastamos la conexión)
        setIncompat(known.problems)
        setWaiting(false)
      } else if (isIOS && !forceTry && !known && /\braw\b/i.test(req.title.normalize('NFKC'))) {
        // las versiones «RAW» suelen fallar: lo comprobamos antes (unos segundos, solo la primera vez)
        checkLive(pid, req.id, url).then((c) => {
          if (cancelled) return
          if (c && !c.ios) {
            setIncompat(c.problems)
            setWaiting(false)
          } else attach(url, true, 0)
        })
      } else attach(url, true, 0)
    } else if (mode === 'host') {
      setOffset(0)
      airplayRef.current = false // aquí los errores del vídeo sí cuentan
      setNotice((n) => (n?.startsWith('Reconectando') ? n : null))
      const ctl = new AbortController()
      let cueTimer = 0
      stopHost = () => {
        ctl.abort()
        window.clearInterval(cueTimer)
      }
      const begin = () => {
        if (cancelled) return
        const plain = hlsUrlFor(api.playUrl(pid, req.kind, req.id, req.ext))
        if (!plain) return setMode('mse') // aquí no hay conversor
        const url = withAudio(plain, langCode(audioLang || 'es'), audioPick)
        ownTracks = true
        attach(url, true, startAt)
        const subTracks = (subsRef.current ??= new SubTracks(v))
        let codecs = new Map<number, string>()
        const loadCues = () => {
          const t = +(subPick.current || 0)
          const codec = codecs.get(t)
          if (!codec || v.seeking || (v.paused && v.readyState > 2 && cueTimer && subsAt === v.currentTime)) return
          subsAt = v.currentTime
          hostCues(url, t, subsAt - 5, subsAt + 120, ctl.signal)
            .then((l) => {
              if (cancelled) return
              for (const [s, e, text] of l) {
                const clean = subtitleText(codec, new TextEncoder().encode(text))
                if (clean) subTracks.add(t, s, e, clean)
              }
            })
            .catch(() => {})
        }
        let subsAt = -1
        const pickSub = (id: string) => {
          subPick.current = id
          subTracks.show(id)
          subsAt = -1
          loadCues()
        }
        trackCtl.current = {
          audio: (id) => {
            setAudioPick(+id)
            setStartAt(v.currentTime)
          },
          sub: pickSub,
        }
        hostInfo(url, ctl.signal)
          .then((i) => {
            if (cancelled) return
            const aud = i.tracks.filter((t) => t.type === 'audio')
            const subs = i.tracks.filter((t) => t.type === 'subtitle')
            codecs = new Map(subs.map((t) => [t.number, t.codec]))
            subs.forEach((t, n) => subTracks.register(t.number, trackLabel(t.name, t.language, n), langCode(t.language)))
            const audios: TrackOpt[] = aud.map((t, n) => ({
              id: String(t.number),
              label: trackLabel(t.name, t.language, n, t.channels) + (audioSupported(t.codec) ? '' : ' · no suena aquí'),
              lang: langCode(t.language),
            }))
            const so: TrackOpt[] = subs.map((t, n) => ({ id: String(t.number), label: trackLabel(t.name, t.language, n), lang: langCode(t.language), forced: isForced(t.name) }))
            const aLang = audios.find((a) => a.id === String(i.audio))?.lang ?? ''
            const pref = langCode(audioLang || 'es')
            const fallbackSub = aLang && aLang !== pref ? so.find((s) => s.lang === pref && !s.forced)?.id : undefined
            const sub = subPick.current ?? fallbackSub ?? defaultSub(so, subLang, aLang)
            pickSub(sub)
            cueTimer = window.setInterval(loadCues, 4000)
            setTracks({ audios, audio: i.audio === null ? null : String(i.audio), subs: so, sub })
          })
          .catch(() => {}) // si el conversor falla, el propio vídeo dará el error
      }
      if (hlsKnown()) begin()
      else probeHls().then(begin)
    } else if (mode === 'mse') {
      setOffset(0)
      setNotice((n) => (n?.startsWith('Reconectando') ? n : null))
      currentSrc = api.playUrl(pid, req.kind, req.id, req.ext)
      currentSrcRef.current = currentSrc
      const src = currentSrc
      const begin = () => {
        if (cancelled) return
        const airplayUrl = airplaySupported ? hlsUrlFor(src) : null
        airplayRef.current = !!airplayUrl
        airplayUrlRef.current = airplayUrl
        const subTracks = (subsRef.current ??= new SubTracks(v))
        const showSub = (id: string) => subTracks.show(id)
        trackCtl.current = {
          audio: (id) => {
            setAudioPick(+id)
            setStartAt(v.currentTime)
          },
          sub: (id) => {
            subPick.current = id
            showSub(id)
          },
        }
        mkv = mkvRef.current = new MkvPlayer(v, src, {
          durationHint: req.duration,
          airplayUrl,
          audioTrack: audioPick,
          audioLang,
          onTracks: (aud, subs, sel) => {
            if (cancelled) return
            subs.forEach((t, i) => subTracks.register(t.number, trackLabel(t.name, t.language, i), langCode(t.language)))
            const audios: TrackOpt[] = aud.map((t, i) => ({
              id: String(t.number),
              label: trackLabel(t.name, t.language, i, t.channels) + (audioSupported(t.codec) ? '' : ' · no suena aquí'),
              lang: langCode(t.language),
            }))
            const so: TrackOpt[] = subs.map((t, i) => ({
              id: String(t.number),
              label: trackLabel(t.name, t.language, i),
              lang: langCode(t.language),
              forced: isForced(t.name),
            }))
            const aLang = audios.find((a) => a.id === String(sel))?.lang ?? ''
            // si el audio no está en tu idioma (el tuyo no era compatible), subtítulos en tu idioma
            const pref = langCode(audioLang || 'es')
            const fallbackSub = aLang && aLang !== pref ? so.find((s) => s.lang === pref && !s.forced)?.id : undefined
            const sub = subPick.current ?? fallbackSub ?? defaultSub(so, subLang, aLang)
            subPick.current = sub
            showSub(sub)
            setTracks({ audios, audio: sel === null ? null : String(sel), subs: so, sub })
          },
          onCue: (n, s, e, text) => subTracks.add(n, s, e, text),
          onError: (m, decode) => {
            if (!cancelled && !recoverVod(!!decode, m)) {
              setError(m)
              setWaiting(false)
            }
          },
          onWarning: (m) => !cancelled && setNotice(m),
          onNoAudio: () => {
            if (cancelled || req.kind !== 'movie') return
            api
              .versions(pid, 'movie', req.id)
              .then((l) => !cancelled && setVersions(l))
              .catch(() => {})
          },
          onRemote: () => {
            if (cancelled) return
            setError(null)
            setWaiting(false)
            setAirplaying(true)
            note('Pasó a AirPlay')
          },
          onLocalAgain: (t) => {
            if (cancelled) return
            note('Volvió de AirPlay: se recarga')
            setStartAt(t)
            setAttempt((a) => a + 1)
          },
        })
        mkv.start(startAt)
        v.play().catch((e) => !tvAutoplay(v, e) && setWaiting(false))
      }
      // la versión para AirPlay tiene que estar desde el principio: sin ella
      // Safari solo envía el sonido al Apple TV
      if (!airplaySupported || hlsKnown()) begin()
      else probeHls().then(begin)
    } else if (mode === 'direct') {
      setOffset(0)
      if (catchup) {
        const now = Date.now() / 1000
        const mins = (Math.min(catchup.end, now - 60) - catchup.start) / 60
        const url = mins > 0 ? api.timeshiftUrl(pid, req.id, catchup.start, mins) : null
        if (!url) {
          setError('Este programa no se puede ver: el proveedor no ofrece su grabación.')
          setWaiting(false)
        } else attach(url, true, startAt)
      } else attach(api.playUrl(pid, req.kind, req.id, req.ext), req.ext === 'm3u8', startAt)
    } else {
      api
        .transcode(pid, { kind: req.kind, id: req.id, ext: req.ext, start: Math.max(0, Math.floor(startAt)) })
        .then((r) => {
          if (cancelled) return
          setOffset(r.start)
          attach(r.url, true, 0)
        })
        .catch((e) => {
          if (!cancelled && !recoverVod(false, e.message)) {
            setError(e.message)
            setWaiting(false)
          }
        })
    }

    return () => {
      cancelled = true
      unwatch()
      stopHost()
      mkv?.destroy()
      mkvRef.current = null
      hls.current?.destroy()
      hls.current = null
      v.removeAttribute('src')
      v.load()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, req.kind, req.id, req.ext, mode, startAt, attempt, casting, audioPick, forceTry])

  // al cerrar: liberar el remux en el servidor (límite de 1 conexión)
  useEffect(() => () => void api.stopTranscode(pid), [pid])

  recoverRef.current = (why, counted = true, skip = 0) => {
    if (casting || airplaying) return
    // (los errores de vídeos ya se han anotado con su mensaje)
    if (why === 'stall') note('Parado sin recibir vídeo: se recarga')
    else if (why === 'ended') note('Terminó antes de tiempo: se recarga')
    else if (why === 'online') note('Volvió la conexión a internet: se recarga')
    else if (why === 'error' && live) note('Corte del canal: se reconecta')
    pending.current = null
    window.clearTimeout(settle.current)
    settle.current = 0
    if (mode === 'host' && counted && (!everPlayed.current || recoveries.current >= 2)) return hostToLocal('no llega el vídeo')
    if (counted) {
      if (recoveries.current >= maxRecoveries) {
        setError(
          live
            ? 'Se ha cortado la emisión varias veces seguidas. Puede que el canal esté caído o que tu conexión esté en uso en otro dispositivo.'
            : 'Se ha cortado la reproducción varias veces seguidas. Revisa la conexión y pulsa Reintentar.',
        )
        setWaiting(false)
        return
      }
      recoveries.current++
    }
    if (why !== 'zap') setNotice(why === 'resume' ? null : `Reconectando… (${recoveries.current}/${maxRecoveries})`)
    if (!live) setStartAt(skip && duration ? Math.min(localPos.current + skip, Math.max(localPos.current, duration - 5)) : localPos.current + skip)
    setAttempt((a) => a + 1)
  }

  // vigilante: si el vídeo debería avanzar y lleva un rato parado, se recarga
  const progress = useRef({ t: -1, at: Date.now(), played: false })
  useEffect(() => {
    progress.current = { t: -1, at: Date.now(), played: false }
  }, [req.id, attempt, mode])
  useEffect(() => {
    if (casting || airplaying || airPrep) return
    const iv = window.setInterval(() => {
      const v = video.current
      const p = progress.current
      if (!v || error || ended || document.hidden) return (p.at = Date.now())
      // pausado: no cuenta
      if (v.paused) return (p.at = Date.now())
      if (v.currentTime !== p.t) {
        if (p.t >= 0 && v.currentTime > p.t) {
          if (!p.played) {
            setNotice((n) => (n && /^(Conectando con el canal|Abriendo)…/.test(n) ? null : n))
            setRetrying(false)
          }
          p.played = true
          everPlayed.current = true
          lastMove.current = Date.now()
        }
        if (p.played && Date.now() - p.at > 6000) note(`Parado ${Math.round((Date.now() - p.at) / 1000)} s esperando vídeo`)
        p.t = v.currentTime
        p.at = Date.now()
        // reproduciendo bien un rato: se reinicia el contador de reconexiones
        if (p.played && recoveries.current && !settle.current) {
          setNotice((n) => (n?.startsWith('Reconectando') ? null : n))
          settle.current = window.setTimeout(() => {
            settle.current = 0
            recoveries.current = 0
            setNotice((n) => (n?.startsWith('Reconectando') ? null : n))
          }, 20000)
        }
        return
      }
      // sin avanzar: el primer arranque puede tardar más (el proveedor tarda en servir)
      // (el conversor de .mkv ya reintenta por su cuenta; y sin Range hay que bajar
      // hasta el punto de reanudación: mientras reciba datos no está parado)
      if (mkvRef.current?.catchingUp) return (p.at = Date.now())
      const limit = !p.played ? 35000 : live ? 12000 : mode === 'mse' ? 45000 : mode === 'host' ? 30000 : 20000
      if (Date.now() - p.at > limit) {
        p.at = Date.now()
        recover('stall')
      }
    }, 1000)
    return () => window.clearInterval(iv)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [casting, airplaying, airPrep, error, ended, waiting, live, mode])
  const settle = useRef(0)
  useEffect(() => () => window.clearTimeout(settle.current), [])

  // viendo un vídeo el catálogo no hace falta: se suelta para gastar menos memoria
  useEffect(() => {
    if (live) return
    const t = setInterval(() => everPlayed.current && void api.freeMemory!(), 15000)
    return () => clearInterval(t)
  }, [live])

  // al volver a la app tras un rato: el directo se habrá quedado atrás o colgado
  useEffect(() => {
    let hiddenAt = 0
    const onVis = () => {
      if (document.hidden) hiddenAt = Date.now()
      else if (live && hiddenAt && Date.now() - hiddenAt > 20000 && !error) recover('resume', false)
    }
    // vuelve la red: si estaba esperando o con error, reintentamos
    const onOnline = () => {
      if (error || waiting) {
        recoveries.current = 0
        setError(null)
        recover('online', false)
      }
    }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('online', onOnline)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('online', onOnline)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, error, waiting])

  // EPG de canales
  useEffect(() => {
    if (!live) return
    let off = false
    const load = () =>
      api
        .epg(pid, req.id)
        .then((l) => !off && setEpg(l))
        .catch(() => {}) // seguimos con lo que hubiera
    load()
    // el proveedor solo da los próximos programas: se renueva si se deja puesto
    const t = setInterval(load, 20 * 60 * 1000)
    return () => {
      off = true
      clearInterval(t)
    }
  }, [pid, live, req.id])

  // ---------- progreso ----------
  const position = casting && cast ? cast.time : resuming !== null ? resuming : offset + time
  if (!casting && position > 0) localPos.current = position
  const watchedDone = useRef(false)
  const markWatched = useCallback(() => {
    if (live || catchup || watchedDone.current) return
    watchedDone.current = true
    store.setWatched(pid, req.kind, req.id, true, req.series)
  }, [live, catchup, pid, req])
  const saveProgress = useCallback((quiet = false) => {
    if (live || catchup || !position || position < 5) return
    const total = duration || 0
    // los créditos no cuentan: a partir del 95 % lo damos por visto
    if (total && position > total * 0.95) return markWatched()
    if (watchedDone.current) return
    store.saveProgress(pid, {
      kind: req.kind,
      id: req.id,
      name: req.title,
      icon: req.icon,
      ext: req.ext,
      position,
      duration: total,
      updated: Date.now(),
      series: req.series,
      sub: req.subtitle,
    }, quiet)
  }, [live, catchup, position, duration, pid, req, markWatched])

  const saveRef = useRef(saveProgress)
  saveRef.current = saveProgress
  useEffect(() => {
    const opened = Date.now()
    const mins = (ms: number) => Math.round(ms / 60000)
    /** si el sistema cierra la app, esto queda en el registro para saber qué había en marcha */
    const info = () =>
      [
        `vídeo ${mins(Date.now() - opened)} min`,
        `app ${mins(performance.now())} min`,
        mkvRef.current ? mkvRef.current.stats : modeRef.current === 'host' ? 'por el hosting' : 'directo',
        ...(mkvRef.current && hlsKnown() && !hlsUrlFor(currentSrcRef.current) ? ['sin conversor en el hosting'] : []),
        `${subsRef.current?.count ?? 0} subt.`,
      ].join(', ')
    const keep = () =>
      !isReceiver && rememberPlaying(pid, req, { position: live ? undefined : localPos.current, paused: !!video.current?.paused, info: info() })
    keep()
    const t = setInterval(() => {
      saveRef.current(true) // sin repintar las pantallas de detrás
      keep()
    }, 5000)
    return () => {
      clearInterval(t)
      saveRef.current()
      forgetPlaying()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---------- controles ----------
  const poke = useCallback(() => {
    setControls(true)
    window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => {
      if (!video.current?.paused) setControls(false)
    }, 3500)
  }, [])
  useEffect(() => {
    poke()
    return () => window.clearTimeout(hideTimer.current)
  }, [poke])

  const toggle = () => {
    if (casting) return void rToggle()
    const v = video.current
    if (!v) return
    if (resumePending()) return
    if (v.paused) v.play().catch(() => {})
    else pause()
    poke()
  }

  const seekTo = (target: number) => {
    if (casting) {
      if (!live) rSeek(Math.max(0, duration ? Math.min(target, duration - 1) : target))
      return
    }
    const v = video.current
    if (!v || live) return
    setResuming(null)
    target = Math.max(0, duration ? Math.min(target, duration - 1) : target)
    if (mode === 'compat') {
      const local = target - offset
      // dentro de lo ya generado por ffmpeg: salto local; si no, reiniciamos desde ahí
      const avail = v.seekable.length ? v.seekable.end(v.seekable.length - 1) : 0
      if (local >= 0 && local <= avail) v.currentTime = local
      else setStartAt(target)
    } else {
      v.currentTime = target
    }
    poke()
  }

  const fullscreen = () => {
    const v = video.current as HTMLVideoElement & { webkitEnterFullscreen?: () => void }
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else if (wrap.current?.requestFullscreen) {
      wrap.current
        .requestFullscreen()
        .then(() => (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> })?.lock?.('landscape').catch(() => {}))
        .catch(() => v?.webkitEnterFullscreen?.())
    } else v?.webkitEnterFullscreen?.()
  }

  const pip = () => {
    const v = video.current
    if (!v) return
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {})
    else v.requestPictureInPicture?.().catch(() => {})
  }

  // teclado (escritorio) y mando de la tele
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return // atajos del navegador
      const a = document.activeElement
      if (a instanceof HTMLInputElement && e.key.length === 1) return // escribiendo (código de la tele)
      // con un botón del reproductor seleccionado, OK lo pulsa
      const onControl = !!a && a !== document.body && !!wrap.current?.contains(a) && a !== wrap.current
      if (e.key === ' ' || e.key === 'k' || isKey(e, KEY.playPause) || (isTv && e.key === 'Enter' && !onControl)) {
        e.preventDefault()
        toggle()
      } else if (isKey(e, KEY.play)) resumePending() || video.current?.play().catch(() => {})
      else if (isKey(e, KEY.pause)) pause()
      else if (isKey(e, KEY.stop)) onClose()
      else if (isKey(e, KEY.ff)) seekTo(position + 30)
      else if (isKey(e, KEY.rew)) seekTo(position - 30)
      else if (live && isKey(e, KEY.chUp)) zapBy(1)
      else if (live && isKey(e, KEY.chDown)) zapBy(-1)
      else if (e.key === 'ArrowRight') seekTo(position + 10)
      else if (e.key === 'ArrowLeft') seekTo(position - 10)
      else if (e.key === 'f') fullscreen()
      else if (e.key === 'Escape' && !document.fullscreenElement) onClose()
      else return
      if (isTv) poke()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  })

  // enlace para reproductores externos (conexión directa al proveedor)
  const directUrl = providerUrl(live ? 'ts' : req.ext)
  const externalUrl = isIOS
    ? `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(directUrl)}`
    : /Android/.test(navigator.userAgent)
      ? `intent:${directUrl}#Intent;package=org.videolan.vlc;type=video/*;end`
      : directUrl

  // dirección que abre el propio Chromecast (conecta él con el proveedor)
  const castExt = live || catchup ? 'm3u8' : req.ext
  const castUrl =
    api.mode === 'direct'
      ? providerUrl(castExt)
      : api.playUrl(pid, req.kind, req.id, castExt)
  const castType =
    castExt === 'm3u8' ? 'application/x-mpegurl' : castExt === 'mkv' ? 'video/x-matroska' : castExt === 'webm' ? 'video/webm' : 'video/mp4'

  useEffect(() => {
    if (tvOn) return
    if (casting) {
      wasCasting.current = true
      castTime.current = localPos.current
      castLoad({ url: castUrl, contentType: castType, title, subtitle: req.subtitle, image: req.icon, live, startTime: localPos.current })
        .then(() => setNotice(null))
        .catch((e) => setNotice((e as Error).message))
    } else if (wasCasting.current) {
      // vuelta del televisor: seguimos aquí donde se quedó
      wasCasting.current = false
      if (!live && castTime.current > 0) setStartAt(castTime.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [casting, req.id])

  // ---------- siguiente episodio: cuenta atrás ----------
  useEffect(() => {
    if (nextIn === null || !nextReq) return
    if (nextIn <= 0) return next(nextReq)
    const t = window.setTimeout(() => setNextIn((n) => (n === null ? null : n - 1)), 1000)
    return () => clearTimeout(t)
  }, [nextIn, nextReq])

  const chooseAudio = (o: TrackOpt) => {
    if (o.id === tracks.audio) return
    trackCtl.current?.audio(o.id)
    if (o.lang) store.setSettings({ audioLang: o.lang })
    setTracks((t) => ({ ...t, audio: o.id }))
  }
  const chooseSub = (o: TrackOpt | null) => {
    const id = o?.id ?? ''
    trackCtl.current?.sub(id)
    // los forzados no son una preferencia: dependen del audio
    if (!o?.forced) store.setSettings({ subLang: o ? o.lang : '' })
    setTracks((t) => ({ ...t, sub: id }))
  }

  // ---------- pantalla de bloqueo y Centro de control ----------
  const actions = useRef({ toggle: () => {}, seekTo: (_t: number) => {}, position: 0, resumePending: (): boolean => false })
  useEffect(() => {
    const ms = navigator.mediaSession
    if (!ms || typeof MediaMetadata === 'undefined') return
    const series = req.series ? cleanTitle(req.series.name).title : null
    ms.metadata = new MediaMetadata({
      title: req.subtitle && series ? req.subtitle.replace(/^T\d+ · E\d+ · /, '') || req.subtitle : title,
      artist: series ?? (live ? 'TV en vivo' : req.subtitle ?? ''),
      album: series ? req.subtitle?.match(/^T\d+ · E\d+/)?.[0] ?? 'CarlaTV' : 'CarlaTV',
      artwork: req.icon ? [{ src: new URL(req.icon, location.href).href, sizes: '512x512' }] : [],
    })
    const set = (a: MediaSessionAction, h: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(a, h)
      } catch {
        /* acción no soportada */
      }
    }
    set('play', () => actions.current.resumePending() || video.current?.play().catch(() => {}))
    set('pause', pause)
    if (!live) {
      set('seekbackward', (d) => actions.current.seekTo(actions.current.position - (d.seekOffset ?? 10)))
      set('seekforward', (d) => actions.current.seekTo(actions.current.position + (d.seekOffset ?? 10)))
      set('seekto', (d) => d.seekTime !== undefined && actions.current.seekTo(d.seekTime))
    }
    set('nexttrack', nextReq ? () => next(nextReq) : null)
    return () => {
      for (const a of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'nexttrack'] as MediaSessionAction[]) set(a, null)
      ms.metadata = null
    }
  }, [req, title, live, nextReq])

  const now = Date.now() / 1000
  const current = epg.find((e) => e.start && e.end && e.start <= now && e.end > now)
  const upcoming = epg.find((e) => e.start && e.start > now)

  actions.current = { toggle, seekTo, position, resumePending }

  // posición en la pantalla de bloqueo
  const posSec = Math.floor(position)
  useEffect(() => {
    const ms = navigator.mediaSession
    const d = duration || 0
    if (!ms?.setPositionState || live || casting || !(d > 0)) return
    try {
      ms.setPositionState({ duration: d, position: Math.min(posSec, d), playbackRate: rate })
    } catch {
      /* valores fuera de rango */
    }
  }, [posSec, duration, live, casting, rate])

  // velocidad
  useEffect(() => {
    const v = video.current
    if (!v) return
    v.defaultPlaybackRate = live ? 1 : rate
    v.playbackRate = live ? 1 : rate
  }, [rate, live, mode, attempt])

  // temporizador de apagado
  useEffect(() => {
    if (!sleep || !('at' in sleep)) return
    const check = () => {
      if (Date.now() < sleep.at) return
      setSleep(null)
      // pausa explícita: alternar pondría en marcha una tele ya parada
      if (tvOn) {
        setTvSt((st) => (st ? { ...st, paused: true } : st))
        tvSeekAt.current = Date.now()
        tvCmd({ type: 'cmd', cmd: 'pause' })
      } else if (casting) castPause()
      else pause()
      setNotice('El temporizador ha pausado la reproducción.')
    }
    const t = setInterval(check, 5000)
    check()
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sleep, casting, tvOn, tv])

  // ¿la conexión está ocupada? Si tarda en arrancar, lo preguntamos al proveedor
  const stuckRef = useRef(false)
  stuckRef.current = (waiting || retrying) && !error && !casting
  useEffect(() => {
    if ((!waiting && !retrying) || error || casting) {
      setBusyMsg(null)
      setBusyTv(null)
    }
  }, [waiting, retrying, error, casting])
  useEffect(() => {
    let off = false
    let since = 0
    let last = 0
    const check = () => {
      // los reintentos hacen parpadear «cargando»: contamos el tiempo atascado aquí
      if (!stuckRef.current || progress.current.played) return void (since = 0)
      if (!since) since = Date.now()
      if (Date.now() - since < 6000 || Date.now() - last < 15000) return
      last = Date.now()
      api
        .account(pid)
        .then((a) => {
          if (off || !a.max_connections || a.active_cons === null || a.active_cons < a.max_connections) return
          busyRef.current = true
          // ¿es la tele vinculada la que tiene la conexión?
          const t = linkedTv()
          if (t)
            tvState(t.code)
              .then((r) => !off && r.online && r.status?.key && setBusyTv({ code: t.code, name: r.name, title: r.status.title }))
              .catch(() => {})
          if (live && Date.now() - zapStart.current < 90000)
            return setBusyMsg('El proveedor todavía cuenta el canal anterior como abierto (solo permite 1 conexión). Se reintenta solo en cuanto lo libere.')
          setBusyMsg(
            `Tu cuenta tiene ${a.active_cons} de ${a.max_connections} ${a.max_connections === 1 ? 'conexión' : 'conexiones'} en uso. Si estás viendo algo en otro dispositivo, ciérralo allí; si no, espera un minuto: el proveedor tarda en liberar la anterior.`,
          )
        })
        .catch(() => {})
    }
    const iv = setInterval(check, 3500)
    return () => {
      off = true
      clearInterval(iv)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, req.id])

  /** otras versiones de la película (cuando esta suena en silencio) */
  const [versions, setVersions] = useState<Item[]>([])

  // ---------- programas anteriores ----------
  const [archList, setArchList] = useState(false)
  const [archiveDays, setArchiveDays] = useState(req.archiveDays ?? channelsArchive(req))
  useEffect(() => {
    // abierto desde favoritos: miramos en el catálogo si el canal guarda programas
    if (req.kind !== 'live' || req.archiveDays !== undefined || channelsArchive(req)) return
    let off = false
    api
      .byIds(pid, 'live', [req.id])
      .then((l) => !off && setArchiveDays(l[0]?.archive ?? 0))
      .catch(() => {})
    return () => {
      off = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, req.id])
  const channelReq = (): PlayRequest => ({
    kind: 'live',
    id: req.id,
    ext: 'm3u8',
    title: req.title,
    icon: req.icon,
    channels: req.channels,
    archiveDays,
  })
  const watchProgram = (p: { start: number; end: number; title: string }) => next({ ...channelReq(), catchup: p })
  const backToLive = () => next(channelReq())

  // ---------- saltar la intro (se recuerda por serie) ----------
  const intro = useStore((s) => (seriesId ? s.intros[pid]?.[seriesId] : undefined))
  const [introToast, setIntroToast] = useState(0)
  useEffect(() => {
    if (!introToast) return
    const t = setTimeout(() => setIntroToast(0), 7000)
    return () => clearTimeout(t)
  }, [introToast])

  const showSkip =
    !!seriesId &&
    !casting &&
    resuming === null &&
    position >= 3 &&
    (intro ? position >= Math.max(0, intro.start - 5) && position < intro.end - 2 : position < 300)
  const skipIntro = () => {
    if (!seriesId) return
    if (intro) return seekTo(intro.end)
    // la primera vez saltamos lo típico (85 s) y lo guardamos; se puede ajustar
    const end = Math.round(position + 85)
    store.setIntro(pid, seriesId, { start: Math.max(0, Math.round(position) - 5), end })
    seekTo(end)
    setIntroToast(Date.now())
  }
  const adjustIntro = (d: number) => {
    if (!seriesId || !intro) return
    const end = Math.max(intro.start + 10, intro.end + d)
    store.setIntro(pid, seriesId, { ...intro, end })
    seekTo(end)
    setIntroToast(Date.now())
  }

  // ---------- TV en vivo: cambiar de canal ----------
  const channels = live ? (req.channels ?? []) : []
  const chIdx = channels.findIndex((c) => c.id === req.id)
  const [chList, setChList] = useState(false)
  const zap = (c: { id: number; name: string; icon: string | null }) =>
    next({ kind: 'live', id: c.id, ext: 'm3u8', title: c.name, icon: c.icon, channels: req.channels, archiveDays: (c as ChannelRef).archive })
  const zapBy = (d: number) => {
    if (channels.length < 2) return
    const i = chIdx < 0 ? 0 : (chIdx + d + channels.length) % channels.length
    zap(channels[i])
  }

  // ---------- sonido sin imagen ----------
  // En el iPhone, con una imagen que no sabe decodificar (p. ej. 1080i) el
  // vídeo puede anunciar su tamaño aunque no pinte nada: contamos fotogramas.
  useEffect(() => {
    setNoVideo(false)
    setAlts([])
    const v = video.current
    if (!v || casting) return
    const vv = v as HTMLVideoElement & { webkitDecodedFrameCount?: number }
    const rvfc = typeof (v as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback === 'function'
    let frames = 0
    let handle = 0
    const onFrame = () => {
      frames++
      if (frames < 30) handle = vv.requestVideoFrameCallback(onFrame)
    }
    if (rvfc) handle = vv.requestVideoFrameCallback(onFrame)
    const decoded = () => {
      if (rvfc) return frames
      if (typeof vv.webkitDecodedFrameCount === 'number') return vv.webkitDecodedFrameCount
      const q = v.getVideoPlaybackQuality?.()
      return q ? q.totalVideoFrames : 1
    }
    let startAt: number | null = null
    const tick = window.setInterval(() => {
      if (v.paused || v.readyState < 2) return
      if (startAt === null) startAt = v.currentTime
      // lleva al menos 4 s sonando
      if (v.currentTime - startAt < 4) return
      if (v.videoWidth === 0 || decoded() === 0) setNoVideo(true)
      window.clearInterval(tick)
    }, 1000)
    return () => {
      window.clearInterval(tick)
      if (handle && rvfc) vv.cancelVideoFrameCallback(handle)
    }
  }, [req.id, attempt, mode, casting])
  const raw = live && /\braw\b/i.test(req.title.normalize('NFKC'))
  useEffect(() => {
    if (!(noVideo || error || incompat) || !live) return
    const key = channelKey(req.title)
    if (!key) return
    let off = false
    api
      .search(pid, key, undefined, 200)
      .then((r) => {
        if (off) return
        const list = r.live.items.filter((c) => c.id !== req.id && channelKey(c.name) === key).slice(0, 8)
        setAlts(list.map((c) => ({ id: c.id, name: c.name, icon: c.icon })))
      })
      .catch(() => {})
    return () => {
      off = true
    }
  }, [noVideo, error, incompat, live, pid, req.id, req.title])
  // solo se oye: lo apuntamos para avisar la próxima vez
  useEffect(() => {
    if (noVideo && live && isIOS) rememberCheck(pid, req.id, { ios: false, problems: ['imagen que el iPhone no muestra (solo se oye)'] })
  }, [noVideo, live, pid, req.id])
  const altChips = alts.length > 0 && (
    <div className="chips alt-chips">
      {alts.map((c) => (
        <button key={c.id} className="chip" onClick={() => zap(c)}>
          {c.name}
        </button>
      ))}
    </div>
  )

  // ---------- toques sobre el vídeo ----------
  const surfaceTap = (e: React.MouseEvent) => {
    const el = e.target as HTMLElement
    // cualquier sitio que no sea un botón, un enlace o un panel cuenta como «fuera»
    if (el.closest('button, a, input, select, label, [role="dialog"], [role="slider"], .seekbar, .player-novideo, .player-error, .next-card, .skip-intro, .intro-toast')) return
    if (swiped.current) {
      swiped.current = false
      return
    }
    // un toque fuera de los botones muestra u oculta los controles (como en otros reproductores)
    const single = () => {
      if (controls) {
        window.clearTimeout(hideTimer.current)
        setControls(false)
      } else poke()
    }
    const r = wrap.current!.getBoundingClientRect()
    const x = (e.clientX - r.left) / r.width
    const side = live || casting ? null : x < 0.35 ? 'l' : x > 0.65 ? 'r' : null
    const now = Date.now()
    const prev = tapRef.current
    if (side && prev && prev.side === side && now - prev.t < 320) {
      // doble toque (o más): ±10 s cada vez
      clearTimeout(prev.timer)
      const secs = prev.secs + 10
      // la posición tarda en actualizarse: contamos desde la del primer toque
      tapRef.current = { t: now, side, timer: 0, secs, base: prev.base }
      seekTo(prev.base + (side === 'r' ? secs : -secs))
      setRipple({ side, secs, n: now })
      return
    }
    if (side) {
      tapRef.current = { t: now, side, secs: 0, base: position, timer: window.setTimeout(single, 300) }
      return
    }
    tapRef.current = null
    single()
  }
  useEffect(() => {
    if (!ripple) return
    const t = setTimeout(() => setRipple(null), 700)
    return () => clearTimeout(t)
  }, [ripple])
  useEffect(() => {
    if (navigator.mediaSession) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
  }, [playing])

  const shownDuration = (casting && cast?.duration) || duration || (video.current && isFinite(video.current.duration) ? offset + video.current.duration : 0)
  // ---------- en la tele: órdenes del mando y estado para el móvil ----------
  const rxRef = useRef({ toggle, seekTo, st: null as TvStatus | null })
  rxRef.current = {
    toggle,
    seekTo,
    st: { key: `${req.kind}:${req.id}`, title, pos: position, dur: shownDuration, paused: !!video.current?.paused, waiting, error },
  }
  useEffect(() => {
    if (!isReceiver) return
    const unmute = () => {
      const v = video.current
      if (v?.muted) {
        v.muted = false
        setNotice((n) => (n?.startsWith('Pulsa OK') ? null : n))
        return true
      }
      return false
    }
    const on = (e: Event) => {
      const m = (e as CustomEvent<TvMsg>).detail
      if (m.type !== 'cmd') return
      const v = video.current
      if (m.cmd === 'toggle') unmute() || rxRef.current.toggle()
      else if (m.cmd === 'play') {
        unmute()
        v?.play().catch(() => {})
      }
      else if (m.cmd === 'pause') pause()
      else if (m.cmd === 'seek' && typeof m.t === 'number') rxRef.current.seekTo(m.t)
    }
    const key = (e: KeyboardEvent) => {
      if ((e.key === 'Enter' || e.key === 'MediaPlayPause') && unmute()) e.preventDefault()
    }
    const emit = () => window.dispatchEvent(new CustomEvent(STATUS_EVENT, { detail: rxRef.current.st }))
    window.addEventListener(REMOTE_EVENT, on)
    window.addEventListener('keydown', key, true)
    emit()
    const iv = window.setInterval(emit, 2000)
    return () => {
      window.removeEventListener(REMOTE_EVENT, on)
      window.removeEventListener('keydown', key, true)
      window.clearInterval(iv)
    }
  }, [])


  return (
    <div
      className={`player ${controls ? 'show-controls' : ''}`}
      ref={wrap}
      onMouseMove={poke}
      onClickCapture={(e) => {
        const v = video.current
        if (!silent || !v) return
        e.stopPropagation() // este toque es solo para el sonido
        v.muted = false
        setSilent(false)
        if (v.paused) v.play().catch(() => {})
      }}
      onClick={surfaceTap}
      onPointerDown={(e) => (swipeRef.current = { x: e.clientX, y: e.clientY, touch: e.pointerType === 'touch' })}
      onPointerUp={(e) => {
        const s = swipeRef.current
        swipeRef.current = null
        if (!s?.touch || !live || channels.length < 2) return
        const dx = e.clientX - s.x
        const dy = e.clientY - s.y
        // deslizar arriba/abajo en directo: cambiar de canal
        if (Math.abs(dy) > 70 && Math.abs(dy) > Math.abs(dx) * 1.5) {
          swiped.current = true
          zapBy(dy < 0 ? 1 : -1)
        }
      }}
    >
      <video
        ref={video}
        x-webkit-airplay="allow"
        playsInline
        autoPlay
        preload="auto"
        onPlay={() => {
          setPlaying(true)
          resumePending() // (desde los controles del sistema)
        }}
        onPause={(e) => {
          setPlaying(false)
          setControls(true)
          const v = e.currentTarget
          if (everPlayed.current && !v.ended && !document.hidden && Date.now() - askedPause.current > 1000)
            window.setTimeout(() => v.isConnected && v.paused && !v.ended && !document.hidden && note('En pausa sin pedirlo desde la app'), 800)
        }}
        onWaiting={() => setWaiting(true)}
        onPlaying={(e) => {
          setWaiting(false)
          if (e.currentTarget.playbackRate !== rate) e.currentTarget.playbackRate = rate
        }}
        onCanPlay={() => setWaiting(false)}
        onTimeUpdate={(e) => {
          const t = e.currentTarget.currentTime
          setTime(t)
          // ya ha llegado al punto en el que se dejó
          if (resuming !== null && !e.currentTarget.seeking && Math.abs(t - resuming) < 15) setResuming(null)
        }}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration
          if (!req.duration && isFinite(d) && mode !== 'compat') setDuration(d)
        }}
        onEnded={() => {
          // un directo no termina: el proveedor ha dejado de enviar y hay que reconectar
          if (live) return recover('ended')
          // muy lejos del final: no ha terminado, se ha cortado
          const total = req.duration || duration
          if (total > 0 && position < total - Math.max(90, total * 0.06) && Math.abs(position - earlyEnd.current) > 15) {
            earlyEnd.current = position
            return recover('ended')
          }
          setEnded(true)
          markWatched()
          if (sleep && 'end' in sleep) {
            setSleep(null)
            setNotice('Temporizador: fin del episodio.')
            return
          }
          if (nextReq && autoNext) setNextIn(10)
        }}
        onError={(e) => {
          if (hls.current) return
          const err = e.currentTarget.error
          // al pasar a AirPlay, Safari cierra la conversión local: ese error no cuenta
          if (airplayRef.current && (airplaying || !err || err.code === 4)) return
          const f = (e.currentTarget as HTMLVideoElement & { _fail?: (m: string, decode?: boolean) => void })._fail
          f?.(describe(undefined, err?.code === 4 ? 'formato' : err?.message), err?.code === 3)
        }}
      />

      {resuming !== null && !error && !casting ? (
        <div className="player-resume">
          <div className="player-spinner" />
          <span>Reanudando en {formatTime(resuming)}…</span>
        </div>
      ) : (
        (waiting || retrying) && !error && !casting && <div className="player-spinner" />
      )}
      {(waiting || retrying) && !error && !casting && (busyTv || busyMsg) && (
        <div className="player-busy">
          {busyTv ? (
            <>
              La tele «{busyTv.name}» tiene abierto {busyTv.title ? `«${busyTv.title}»` : 'un vídeo'} y ocupa tu única conexión.
              <button
                className="btn small primary"
                style={{ marginTop: 10 }}
                onClick={() => {
                  sendTv(busyTv.code, { type: 'cmd', cmd: 'stop' }).catch(() => {})
                  setBusyTv(null)
                  setBusyMsg('Parada la tele. El proveedor tarda un poco en soltar la conexión: se reintenta solo.')
                }}
              >
                Parar la tele
              </button>
            </>
          ) : (
            busyMsg
          )}
        </div>
      )}
      {silent && !casting && (
        <button className="btn primary player-unmute">
          Toca para activar el sonido
        </button>
      )}
      {ripple && (
        <div key={ripple.n} className={`tap-ripple ${ripple.side}`}>
          <Icon name={ripple.side === 'r' ? 'forward' : 'rewind'} size={28} />
          <span>
            {ripple.side === 'r' ? '+' : '−'}
            {ripple.secs} s
          </span>
        </div>
      )}
      {airplaying && !casting && (
        <div className="cast-banner">
          <Icon name="airplay" size={40} />
          <strong>Reproduciendo por AirPlay</strong>
        </div>
      )}
      {tvAsk && (
        <TvPair
          playlist={playlist}
          onClose={() => setTvAsk(false)}
          onPaired={(t) => {
            setTv(t)
            toTv(t)
          }}
        />
      )}
      {casting && (
        <div className="cast-banner">
          <Icon name="cast" size={40} />
          <strong>Reproduciendo en {cast?.device ?? 'el televisor'}</strong>
          <button className="btn small" onClick={rStop}>
            Dejar de enviar
          </button>
        </div>
      )}

      <div className="player-top">
        <button className="icon-btn glass" onClick={onClose} aria-label="Cerrar">
          <Icon name="back" />
        </button>
        <div className="player-title">
          <strong>{title}</strong>
          {req.subtitle && <span>{req.subtitle}</span>}
          {catchup && (
            <span>
              ⟲ {catchup.title} · {dayLabel(catchup.start)} {hhmm(catchup.start)}
            </span>
          )}
          {notice && <span className="player-notice">{notice}</span>}
          {versions.length > 0 && (
            <span className="alt-versions">
              Prueba otra versión:
              {versions.map((v) => (
                <button
                  key={v.id}
                  className="chip small"
                  onClick={() =>
                    next({ ...req, id: v.id, ext: v.ext || 'mkv', title: v.name, resume: localPos.current > 5 ? localPos.current : undefined })
                  }
                >
                  {cleanTitle(v.name).tag ?? 'Otra'}
                </button>
              ))}
            </span>
          )}
          {current && (
            <span>
              Ahora: {current.title}
              {upcoming ? ` · Después: ${upcoming.title}` : ''}
            </span>
          )}
        </div>
        <button
          className={`icon-btn glass ${isFav ? 'accent' : ''}`}
          aria-label="Favorito"
          onClick={() =>
            store.toggleFavorite(pid, {
              kind: favKind,
              id: favId,
              name: req.series ? req.series.name : req.title,
              icon: req.series ? req.series.icon : req.icon,
              ext: req.ext,
            })
          }
        >
          <Icon name="heart" fill={isFav} />
        </button>
      </div>

      {incompat && !error && (
        <div className="player-novideo incompat" onClick={(e) => e.stopPropagation()}>
          <p>
            <strong>Este canal no se puede ver en el iPhone.</strong> Esta versión emite con {problemText(incompat)}.{' '}
            {alts.length ? 'Elige otra versión del mismo canal:' : 'Ábrelo en VLC o busca otra versión del canal.'}
          </p>
          {altChips}
          <div className="row-buttons">
            <a className="btn small" href={externalUrl}>
              <Icon name="external" size={16} /> Abrir en VLC
            </a>
            <button
              className="btn small"
              onClick={() => {
                setIncompat(null)
                setForceTry(true)
              }}
            >
              Intentar igualmente
            </button>
          </div>
        </div>
      )}

      {noVideo && !error && (
        <div className="player-novideo" onClick={(e) => e.stopPropagation()}>
          <p>
            <strong>Solo llega el sonido.</strong>{' '}
            {live
              ? raw
                ? 'Esta versión «RAW» del canal envía la imagen entrelazada (1080i), que el iPhone no puede mostrar.'
                : 'Este canal envía la imagen en un formato que este dispositivo no puede mostrar.'
              : 'Este vídeo usa un formato de imagen que este dispositivo no puede mostrar.'}{' '}
            {alts.length ? 'Prueba otra versión del canal:' : 'Ábrelo en VLC o prueba otra versión del canal.'}
          </p>
          {altChips}
          <div className="row-buttons">
            <a className="btn small" href={externalUrl}>
              <Icon name="external" size={16} /> Abrir en VLC
            </a>
            <button className="btn small" onClick={() => setNoVideo(false)}>
              Cerrar
            </button>
          </div>
        </div>
      )}

      {error ? (
        <div className="player-error">
          <p>{error}</p>
          {raw && isIOS && (
            <p className="muted small">
              Las versiones «RAW» de algunos canales usan imagen entrelazada o audio MP2, que el iPhone no admite.
            </p>
          )}
          {alts.length > 0 && <p className="small">Prueba otra versión del canal:</p>}
          {altChips}
          <div className="row-buttons">
            <button
              className="btn"
              onClick={() => {
                recoveries.current = 0
                if (!live) setStartAt(localPos.current)
                setAttempt((a) => a + 1)
              }}
            >
              <Icon name="refresh" size={18} /> Reintentar
            </button>
            {!live && ffmpeg && mode === 'direct' && (
              <button className="btn" onClick={() => setMode('compat')}>
                Modo compatible
              </button>
            )}
            <a className="btn" href={externalUrl}>
              <Icon name="external" size={18} /> Abrir en VLC
            </a>
            {isIOS && (
              <a className="btn" href={`infuse://x-callback-url/play?url=${encodeURIComponent(directUrl)}`}>
                Infuse
              </a>
            )}
          </div>
        </div>
      ) : resuming !== null && !casting ? null : (
        <div className="player-center">
          {live && channels.length > 1 && (
            <button className="icon-btn big glass" onClick={() => zapBy(-1)} aria-label="Canal anterior">
              <Icon name="chevronUp" size={28} />
            </button>
          )}
          {!live && (
            <button className="icon-btn big glass" onClick={() => seekTo(position - 10)} aria-label="Retroceder 10 s">
              <Icon name="rewind" size={28} />
            </button>
          )}
          <button className="icon-btn huge glass" data-tv-focus onClick={toggle} aria-label={(casting ? cast?.playing : playing) ? 'Pausa' : 'Reproducir'}>
            <Icon name={(casting ? cast?.playing : playing) ? 'pause' : 'play'} size={36} fill />
          </button>
          {!live && (
            <button className="icon-btn big glass" onClick={() => seekTo(position + 10)} aria-label="Avanzar 10 s">
              <Icon name="forward" size={28} />
            </button>
          )}
          {live && channels.length > 1 && (
            <button className="icon-btn big glass" onClick={() => zapBy(1)} aria-label="Canal siguiente">
              <Icon name="chevronDown" size={28} />
            </button>
          )}
        </div>
      )}

      {showSkip && !error && (
        <button className="skip-intro" onClick={skipIntro}>
          Saltar intro <Icon name="forward" size={16} />
        </button>
      )}
      {introToast > 0 && intro && (
        <div className="intro-toast" role="status">
          <span>Intro guardada para esta serie: termina en {formatTime(intro.end)}</span>
          <div>
            <button className="btn small" onClick={() => adjustIntro(-10)}>
              −10 s
            </button>
            <button className="btn small" onClick={() => adjustIntro(10)}>
              +10 s
            </button>
            <button
              className="btn small ghost"
              onClick={() => {
                store.setIntro(pid, seriesId!, null)
                setIntroToast(0)
                seekTo(intro.start)
              }}
            >
              Deshacer
            </button>
          </div>
        </div>
      )}

      <div className="player-bottom">
        {!live ? (
          <SeekBar position={position} duration={shownDuration} onSeek={seekTo} onActivity={poke} />
        ) : (
          <div className="live-badge">● EN DIRECTO</div>
        )}
        <div className="player-actions">
          {mode === 'compat' && <span className="muted small">Modo compatible</span>}
          {mode === 'mse' && <span className="muted small">MKV → MP4</span>}
          {mode === 'host' && <span className="muted small">MKV por el hosting</span>}
          {live && archiveDays > 0 && (
            <button className="btn small" onClick={() => setArchList(true)}>
              <Icon name="rewind" size={16} /> Anteriores
            </button>
          )}
          {catchup && (
            <button className="btn small" onClick={backToLive}>
              ● Directo
            </button>
          )}
          {live && channels.length > 1 && (
            <button className="btn small" onClick={() => setChList(true)}>
              <Icon name="tv" size={16} /> Canales
            </button>
          )}
          {(
            <button
              className={`icon-btn glass ${tracks.sub || rate !== 1 || sleep ? 'accent' : ''}`}
              onClick={() => setTrackMenu(true)}
              aria-label={tracks.audios.length > 1 || tracks.subs.length > 0 ? 'Audio y subtítulos' : 'Opciones de reproducción'}
            >
              <Icon name={tracks.audios.length > 1 || tracks.subs.length > 0 ? 'subtitles' : 'settings'} />
            </button>
          )}
          {nextReq && (
            <button className="btn small" onClick={() => next(nextReq)}>
              <Icon name="next" size={16} fill /> Siguiente
            </button>
          )}
          {airplaySupported && (airplayAvail || airplaying || (mode === 'mse' && airplaySeen)) && (
            <button
              className={`icon-btn glass ${airplaying ? 'accent' : ''}`}
              onClick={airplay}
              aria-label="AirPlay"
            >
              <Icon name="airplay" />
            </button>
          )}
          {(tvAvail || tvOn) && !isReceiver && !gcast?.connected && (
            <button
              className={`icon-btn glass ${tvOn ? 'accent' : ''}`}
              onClick={() => (tvOn ? rStop() : tv ? toTv(tv) : setTvAsk(true))}
              aria-label={tvOn ? 'Dejar de enviar a la tele' : 'Enviar a la tele'}
            >
              <Icon name="tv" />
            </button>
          )}
          {castReady && !tvOn && (gcast?.available || gcast?.connected) && (
            <button
              className={`icon-btn glass ${casting ? 'accent' : ''}`}
              onClick={() => (casting ? castStop() : requestCast())}
              aria-label={casting ? 'Dejar de enviar' : 'Enviar a Chromecast'}
            >
              <Icon name="cast" />
            </button>
          )}
          {!casting && 'pictureInPictureEnabled' in document && (
            <button className="icon-btn glass" onClick={pip} aria-label="Imagen en imagen">
              <Icon name="pip" />
            </button>
          )}
          <button className="icon-btn glass" onClick={fullscreen} aria-label="Pantalla completa">
            <Icon name="expand" />
          </button>
        </div>
      </div>

      {ended && nextReq && (
        <div className="next-card">
          <div className="next-thumb">{nextReq.icon && <img src={nextReq.icon} alt="" />}</div>
          <div className="next-text">
            <span className="muted small">Siguiente episodio</span>
            <strong>{nextReq.subtitle ?? cleanTitle(nextReq.title).title}</strong>
          </div>
          <div className="row-buttons">
            <button className="btn primary" onClick={() => next(nextReq)}>
              <Icon name="play" size={16} fill /> {nextIn !== null ? `Ver ahora (${nextIn})` : 'Ver ahora'}
            </button>
            {nextIn !== null ? (
              <button className="btn" onClick={() => setNextIn(null)}>
                Cancelar
              </button>
            ) : (
              <button className="btn" onClick={onClose}>
                Cerrar
              </button>
            )}
          </div>
        </div>
      )}

      {trackMenu && (
        <div className="track-backdrop" onClick={() => setTrackMenu(false)}>
          <div className="track-menu" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Audio y subtítulos">
            {tracks.audios.length > 1 && (
            <div className="track-col">
              <h3>Audio</h3>
              {tracks.audios.map((o) => (
                <button key={o.id} className={o.id === tracks.audio ? 'on' : ''} onClick={() => chooseAudio(o)}>
                  <Icon name="check" size={16} /> {o.label}
                </button>
              ))}
            </div>
            )}
            {(tracks.subs.length > 0 || tracks.audios.length > 1) && (
            <div className="track-col">
              <h3>Subtítulos</h3>
              <button className={tracks.sub === '' ? 'on' : ''} onClick={() => chooseSub(null)}>
                <Icon name="check" size={16} /> Desactivados
              </button>
              {tracks.subs.map((o) => (
                <button key={o.id} className={o.id === tracks.sub ? 'on' : ''} onClick={() => chooseSub(o)}>
                  <Icon name="check" size={16} /> {o.label}
                  {o.forced && !/forz|forced/i.test(o.label) ? ' · Forzados' : ''}
                </button>
              ))}
              {tracks.subs.length === 0 && <p className="muted small">Este vídeo no trae subtítulos de texto.</p>}
            </div>
            )}
            {!live && (
              <div className="track-col">
                <h3>Velocidad</h3>
                <div className="track-chips">
                  {RATES.map((r) => (
                    <button key={r} className={`chip ${r === rate ? 'on' : ''}`} onClick={() => setRate(r)}>
                      {r === 1 ? 'Normal' : `${String(r).replace('.', ',')}×`}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="track-col">
              <h3>Temporizador</h3>
              <div className="track-chips">
                <button className={`chip ${!sleep ? 'on' : ''}`} onClick={() => setSleep(null)}>
                  No
                </button>
                {[15, 30, 60, 90].map((m) => (
                  <button key={m} className="chip" onClick={() => setSleep({ at: Date.now() + m * 60000 })}>
                    {m} min
                  </button>
                ))}
                {!live && (
                  <button className={`chip ${sleep && 'end' in sleep ? 'on' : ''}`} onClick={() => setSleep({ end: true })}>
                    Fin del {req.kind === 'series' ? 'episodio' : 'vídeo'}
                  </button>
                )}
              </div>
              {sleep && 'at' in sleep && (
                <p className="muted small">Se pausará en {Math.max(1, Math.ceil((sleep.at - Date.now()) / 60000))} min.</p>
              )}
            </div>
            <button className="icon-btn glass track-close" onClick={() => setTrackMenu(false)} aria-label="Cerrar">
              <Icon name="close" />
            </button>
          </div>
        </div>
      )}

      {chList && (
        <div className="track-backdrop side" onClick={() => setChList(false)}>
          <div className="ch-panel" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Canales">
            <div className="ch-head">
              <h3>Canales</h3>
              <button className="icon-btn glass" onClick={() => setChList(false)} aria-label="Cerrar">
                <Icon name="close" />
              </button>
            </div>
            <ChannelList channels={channels} current={req.id} onPick={(c) => (c.id === req.id ? setChList(false) : zap(c))} />
          </div>
        </div>
      )}

      {airPrep && !airplaying && (
        <div className="player-error air-prep" role="dialog" aria-label="AirPlay">
          {airPrep === 'working' ? (
            <>
              <div className="player-spinner inline" />
              <p>
                Preparando el vídeo para la tele…
                <br />
                <span className="muted small">Tu cuenta solo admite una conexión: esperamos a que el proveedor suelte la del iPhone (hasta un minuto).</span>
              </p>
            </>
          ) : (
            <p>Listo. Elige tu televisor:</p>
          )}
          <div className="row-btns">
            {airPrep === 'ready' && (
              <button className="btn primary" onClick={showPicker}>
                <Icon name="airplay" size={18} /> Elegir televisor
              </button>
            )}
            <button
              className="btn"
              onClick={() => {
                setAirPrep(null)
                mkvRef.current?.holdForAirplay(0)
              }}
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      {archList && (
        <div className="track-backdrop side" onClick={() => setArchList(false)}>
          <div className="ch-panel" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Programas anteriores">
            <div className="ch-head">
              <h3>Programas anteriores</h3>
              <button className="icon-btn glass" onClick={() => setArchList(false)} aria-label="Cerrar">
                <Icon name="close" />
              </button>
            </div>
            <p className="muted small pad-x">Este canal guarda {archiveDays === 1 ? 'el último día' : `los últimos ${archiveDays} días`}.</p>
            <ArchiveList pid={pid} id={req.id} current={catchup?.start} onPick={watchProgram} />
          </div>
        </div>
      )}

      {ended && !nextReq && (
        <div className="player-error">
          <p>{catchup ? 'Fin del programa' : 'Fin de la reproducción'}</p>
          <div className="row-btns">
            {catchup && (
              <button className="btn primary" onClick={backToLive}>
                ● Volver al directo
              </button>
            )}
            <button className="btn" onClick={onClose}>
              Cerrar
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function describe(code?: number, detail?: string): string {
  if (code === 502 || code === 511 || code === 403)
    return 'El proveedor ha rechazado la conexión. Puede que otro dispositivo esté usando tu única conexión.'
  if (code === 404) return 'Este contenido no está disponible en el servidor.'
  if (detail === 'formato') return 'Tu navegador no puede reproducir este formato.'
  return `No se pudo reproducir${detail ? ` (${detail})` : ''}.`
}

/** Lista de canales dentro del reproductor; se coloca en el canal actual. */
function channelsArchive(r: PlayRequest): number {
  return r.channels?.find((c) => c.id === r.id)?.archive ?? 0
}

const dayFmt = new Intl.DateTimeFormat('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })
const hourFmt = new Intl.DateTimeFormat('es-ES', { hour: '2-digit', minute: '2-digit' })
export function dayLabel(ts: number): string {
  const d = new Date(ts * 1000)
  const today = new Date()
  const diff = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000)
  if (diff === 0) return 'Hoy'
  if (diff === 1) return 'Ayer'
  if (diff === -1) return 'Mañana'
  const s = dayFmt.format(d)
  return s[0].toUpperCase() + s.slice(1)
}
export const hhmm = (ts: number) => hourFmt.format(new Date(ts * 1000))

/** Programas ya emitidos que guarda el proveedor (los más recientes primero). */
function ArchiveList({
  pid,
  id,
  current,
  onPick,
}: {
  pid: string
  id: number
  current?: number
  onPick: (p: { start: number; end: number; title: string }) => void
}) {
  const [list, setList] = useState<EpgEntry[] | null>(null)
  const [err, setErr] = useState(false)
  useEffect(() => {
    api
      .guide(pid, id)
      .then(setList)
      .catch(() => setErr(true))
  }, [pid, id])
  if (err) return <p className="muted pad">No se pudo cargar la guía del canal.</p>
  if (!list) return <div className="player-spinner inline" />
  const now = Date.now() / 1000
  const past = list
    .filter((e) => e.archive && e.start && e.end && e.start < now - 120)
    .sort((a, b) => b.start! - a.start!)
  if (!past.length) return <p className="muted pad">El proveedor no tiene grabaciones de este canal ahora mismo.</p>
  let lastDay = ''
  return (
    <div className="ch-list arch-list">
      {past.map((e) => {
        const day = dayLabel(e.start!)
        const head = day !== lastDay ? <div className="arch-day">{(lastDay = day)}</div> : null
        const live = e.end! > now
        return (
          <div key={e.start}>
            {head}
            <button
              className={`arch-row ${current === e.start ? 'on' : ''}`}
              onClick={() => onPick({ start: e.start!, end: e.end!, title: e.title ?? 'Programa' })}
            >
              <span className="arch-time">{hhmm(e.start!)}</span>
              <span className="arch-title">
                {e.title ?? 'Programa'}
                {live && <em> · en emisión, desde el inicio</em>}
              </span>
              <Icon name="play" size={16} fill />
            </button>
          </div>
        )
      })}
    </div>
  )
}

function ChannelList({
  channels,
  current,
  onPick,
}: {
  channels: { id: number; name: string; icon: string | null }[]
  current: number
  onPick: (c: { id: number; name: string; icon: string | null }) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    box.current?.querySelector('.on')?.scrollIntoView({ block: 'center' })
  }, [])
  return (
    <div className="ch-list" ref={box}>
      {channels.map((c, i) => (
        <ChannelRow key={c.id} channel={c} num={i + 1} on={c.id === current} onClick={() => onPick(c)} />
      ))}
    </div>
  )
}

/** Vincular una tele con el código que muestra en pantalla. */
function TvPair({ playlist, onClose, onPaired }: { playlist: Playlist; onClose: () => void; onPaired: (t: LinkedTv) => void }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const link = new URL('#/receptor', location.href).href.replace(/^https?:\/\//, '')
  const tvLink = new URL('tv.html', location.href).href.replace(/^https?:\/\//, '').replace(/#.*$/, '')
  return (
    <div className="tv-pair" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="tv-pair-card"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          setErr(null)
          try {
            onPaired(await pairTv(code, playlist))
          } catch (x) {
            setErr((x as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        <Icon name="tv" size={34} />
        <h3>Enviar a la tele</h3>
        <ol>
          <li>
            En el navegador de la tele entra en <strong>{link}</strong>
            <br />
            <span className="small">Si la tele no es Android (Philips, Samsung, LG…), usa <strong>{tvLink}</strong></span>
          </li>
          <li>Escribe aquí el código de 6 cifras que aparece en la tele.</li>
        </ol>
        <input
          inputMode="numeric"
          autoComplete="off"
          maxLength={7}
          placeholder="000000"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          autoFocus
        />
        {err && <p className="form-error">{err}</p>}
        <p className="muted small">La tele recibirá tu lista una sola vez y se quedará vinculada.</p>
        <div className="row-btns">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn primary" disabled={code.length !== 6 || busy}>
            {busy ? 'Vinculando…' : 'Vincular y enviar'}
          </button>
        </div>
      </form>
    </div>
  )
}
