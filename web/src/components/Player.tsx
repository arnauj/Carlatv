import Hls from 'hls.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, cleanTitle, formatTime, type EpgEntry } from '../api'
import { useApp, type PlayRequest } from '../ctx'
import { store, useStore } from '../store'
import { Icon } from './Icon'
import { MkvPlayer, mseAvailable } from '../mkv/player'
import { hlsKnown, hlsUrlFor, probeHls } from '../hlsBridge'
import { castLoad, castSeek, castStop, castToggle, initCast, onCast, requestCast, type CastState } from '../cast'

/** direct: el navegador abre el fichero · compat: remux en el servidor · mse: remux .mkv en el propio navegador */
type Mode = 'direct' | 'compat' | 'mse'

/** Hemos visto algún receptor AirPlay en esta sesión (en modo .mkv Safari no lo indica). */
let airplaySeen = false
if ('WebKitPlaybackTargetAvailabilityEvent' in window) probeHls()

const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const nativeHls = () => document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== ''

/** Formatos que el navegador suele reproducir directamente. */
function directPlayable(ext: string) {
  const e = ext.toLowerCase()
  if (['mp4', 'm4v', 'mov', 'm3u8'].includes(e)) return true
  if (e === 'webm' || e === 'mkv') return !isIOS // Chrome/Android sí, Safari no
  return false
}

export function Player({ req, onClose, onNext }: { req: PlayRequest; onClose: () => void; onNext: (r: PlayRequest) => void }) {
  const { pid, playlist, ffmpeg } = useApp()
  const forceCompat = useStore((s) => s.settings.forceCompat)
  const favs = useStore((s) => s.favorites[pid])
  const isFav = !!favs?.some((f) => f.kind === req.kind && f.id === req.id)

  const video = useRef<HTMLVideoElement>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const hls = useRef<Hls | null>(null)
  const hideTimer = useRef<number>(0)

  const live = req.kind === 'live'
  const canMse = !live && ['mkv', 'webm'].includes(req.ext.toLowerCase()) && mseAvailable()
  const initialMode: Mode =
    !live && ffmpeg && (forceCompat || !directPlayable(req.ext))
      ? 'compat'
      : canMse && !directPlayable(req.ext)
        ? 'mse'
        : 'direct'
  const [mode, setMode] = useState<Mode>(initialMode)
  /** en modo compat, segundo del contenido en el que empieza el stream */
  const [offset, setOffset] = useState(0)
  const [startAt, setStartAt] = useState(req.resume ?? 0)
  const [playing, setPlaying] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(req.duration ?? 0)
  const [controls, setControls] = useState(true)
  const [epg, setEpg] = useState<EpgEntry[]>([])
  const [ended, setEnded] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)

  const { title } = cleanTitle(req.title)

  // ---------- Chromecast ----------
  const [cast, setCast] = useState<CastState | null>(null)
  const [castReady, setCastReady] = useState(false)
  const casting = !!cast?.connected
  const castTime = useRef(0)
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
    const wireless = () => setAirplaying(!!(v as HTMLVideoElement & { webkitCurrentPlaybackTargetIsWireless?: boolean }).webkitCurrentPlaybackTargetIsWireless)
    v.addEventListener('webkitplaybacktargetavailabilitychanged', avail)
    v.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', wireless)
    return () => {
      v.removeEventListener('webkitplaybacktargetavailabilitychanged', avail)
      v.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', wireless)
    }
  }, [airplaySupported])
  const airplay = () => {
    if (mode === 'mse' && !airplayRef.current) {
      setNotice(
        'Este vídeo (.mkv) no se puede enviar por AirPlay: el Apple TV no abre ese formato. Usa «Duplicar pantalla» desde el Centro de control.',
      )
      return
    }
    const v = video.current as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void }) | null
    v?.webkitShowPlaybackTargetPicker?.()
  }

  /** última posición vista aquí (para empezar en la tele desde el mismo punto) */
  const localPos = useRef(req.resume ?? 0)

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
    setError(null)
    setWaiting(true)
    setEnded(false)

    let currentSrc = ''
    const attach = (src: string, isHls: boolean, seek: number) => {
      currentSrc = src
      // Safari (iPhone/iPad) reproduce HLS de forma nativa; en el resto usamos hls.js
      if (isHls && Hls.isSupported() && !(isIOS && nativeHls())) {
        const h = new Hls({
          lowLatencyMode: false,
          backBufferLength: 30,
          maxBufferLength: live ? 20 : 60,
          startPosition: seek > 0 ? seek : -1,
        })
        hls.current = h
        h.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal) return
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && data.details !== 'manifestLoadError') h.startLoad()
          else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) h.recoverMediaError()
          else fail(describe(data.response?.code, data.details))
        })
        h.loadSource(src)
        h.attachMedia(v)
      } else {
        v.src = src
        if (seek > 0) {
          const onMeta = () => {
            v.currentTime = seek
            v.removeEventListener('loadedmetadata', onMeta)
          }
          v.addEventListener('loadedmetadata', onMeta)
        }
      }
      v.play().catch(() => {
        /* el usuario tendrá que pulsar play (política de autoplay) */
        setWaiting(false)
      })
    }

    const fail = async (msg: string) => {
      if (cancelled) return
      // ¿El servidor devolvió un error (proveedor caído, límite de conexiones...)?
      const serverError = await api.diagnose!(currentSrc)
      if (cancelled) return
      // si el fichero llega bien pero el navegador no lo entiende, probamos el modo compatible
      if (!serverError && mode === 'direct' && !live && ffmpeg) {
        setMode('compat')
        return
      }
      // sin servidor: re-empaquetamos el .mkv en el propio navegador
      if (!serverError && mode === 'direct' && canMse) {
        setMode('mse')
        return
      }
      if (mode === 'mse') {
        setError(msg)
        setWaiting(false)
        return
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
    ;(v as HTMLVideoElement & { _fail?: (m: string) => void })._fail = fail

    let mkv: MkvPlayer | null = null
    if (live) {
      attach(api.playUrl(pid, 'live', req.id, 'm3u8'), true, 0)
    } else if (mode === 'mse') {
      setOffset(0)
      setNotice(null)
      currentSrc = api.playUrl(pid, req.kind, req.id, req.ext)
      currentSrcRef.current = currentSrc
      const src = currentSrc
      const begin = () => {
        if (cancelled) return
        const airplayUrl = airplaySupported ? hlsUrlFor(src) : null
        airplayRef.current = !!airplayUrl
        mkv = new MkvPlayer(v, src, {
          durationHint: req.duration,
          airplayUrl,
          onError: (m) => {
            if (!cancelled) {
              setError(m)
              setWaiting(false)
            }
          },
          onWarning: (m) => !cancelled && setNotice(m),
          onRemote: () => {
            if (cancelled) return
            setError(null)
            setWaiting(false)
            setAirplaying(true)
          },
          onLocalAgain: (t) => {
            if (cancelled) return
            setStartAt(t)
            setAttempt((a) => a + 1)
          },
        })
        mkv.start(startAt)
        v.play().catch(() => setWaiting(false))
      }
      // la versión para AirPlay tiene que estar desde el principio: sin ella
      // Safari solo envía el sonido al Apple TV
      if (!airplaySupported || hlsKnown()) begin()
      else probeHls().then(begin)
    } else if (mode === 'direct') {
      setOffset(0)
      attach(api.playUrl(pid, req.kind, req.id, req.ext), req.ext === 'm3u8', startAt)
    } else {
      api
        .transcode(pid, { kind: req.kind, id: req.id, ext: req.ext, start: Math.max(0, Math.floor(startAt)) })
        .then((r) => {
          if (cancelled) return
          setOffset(r.start)
          attach(r.url, true, 0)
        })
        .catch((e) => {
          if (!cancelled) {
            setError(e.message)
            setWaiting(false)
          }
        })
    }

    return () => {
      cancelled = true
      mkv?.destroy()
      hls.current?.destroy()
      hls.current = null
      v.removeAttribute('src')
      v.load()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, req.kind, req.id, req.ext, mode, startAt, attempt, casting])

  // al cerrar: liberar el remux en el servidor (límite de 1 conexión)
  useEffect(() => () => void api.stopTranscode(pid), [pid])

  // EPG de canales
  useEffect(() => {
    if (!live) return
    api
      .epg(pid, req.id)
      .then(setEpg)
      .catch(() => setEpg([]))
  }, [pid, live, req.id])

  // ---------- progreso ----------
  const position = casting && cast ? cast.time : offset + time
  if (!casting && position > 0) localPos.current = position
  const saveProgress = useCallback(() => {
    if (live || !position || position < 5) return
    const total = duration || 0
    if (total && position > total * 0.95) {
      store.removeProgress(pid, req.kind, req.id)
      return
    }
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
    })
  }, [live, position, duration, pid, req])

  const saveRef = useRef(saveProgress)
  saveRef.current = saveProgress
  useEffect(() => {
    const t = setInterval(() => saveRef.current(), 5000)
    return () => {
      clearInterval(t)
      saveRef.current()
    }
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
    if (casting) return void castToggle()
    const v = video.current
    if (!v) return
    if (v.paused) v.play().catch(() => {})
    else v.pause()
    poke()
  }

  const seekTo = (target: number) => {
    if (casting) {
      if (!live) castSeek(Math.max(0, duration ? Math.min(target, duration - 1) : target))
      return
    }
    const v = video.current
    if (!v || live) return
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

  // teclado (escritorio / TV)
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.key === 'k') {
        e.preventDefault()
        toggle()
      } else if (e.key === 'ArrowRight') seekTo(position + 10)
      else if (e.key === 'ArrowLeft') seekTo(position - 10)
      else if (e.key === 'f') fullscreen()
      else if (e.key === 'Escape' && !document.fullscreenElement) onClose()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  })

  // enlace para reproductores externos (conexión directa al proveedor)
  const directUrl = `${playlist.url.replace(/\/$/, '')}/${req.kind === 'movie' ? 'movie' : req.kind}/${playlist.username}/${playlist.password}/${req.id}.${live ? 'ts' : req.ext}`
  const externalUrl = isIOS
    ? `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(directUrl)}`
    : /Android/.test(navigator.userAgent)
      ? `intent:${directUrl}#Intent;package=org.videolan.vlc;type=video/*;end`
      : directUrl

  // dirección que abre el propio Chromecast (conecta él con el proveedor)
  const castExt = live ? 'm3u8' : req.ext
  const castUrl =
    api.mode === 'direct'
      ? `${playlist.url.trim().replace(/\/+$/, '')}/${req.kind}/${encodeURIComponent(playlist.username)}/${encodeURIComponent(playlist.password)}/${req.id}.${castExt}`
      : api.playUrl(pid, req.kind, req.id, castExt)
  const castType =
    castExt === 'm3u8' ? 'application/x-mpegurl' : castExt === 'mkv' ? 'video/x-matroska' : castExt === 'webm' ? 'video/webm' : 'video/mp4'

  useEffect(() => {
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

  const now = Date.now() / 1000
  const current = epg.find((e) => e.start && e.end && e.start <= now && e.end > now)
  const upcoming = epg.find((e) => e.start && e.start > now)

  const shownDuration = (casting && cast?.duration) || duration || (video.current && isFinite(video.current.duration) ? offset + video.current.duration : 0)

  return (
    <div
      className={`player ${controls ? 'show-controls' : ''}`}
      ref={wrap}
      onMouseMove={poke}
      onClick={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).tagName === 'VIDEO') {
          if (controls) toggle()
          else poke()
        }
      }}
    >
      <video
        ref={video}
        x-webkit-airplay="allow"
        playsInline
        autoPlay
        preload="auto"
        onPlay={() => setPlaying(true)}
        onPause={() => {
          setPlaying(false)
          setControls(true)
        }}
        onWaiting={() => setWaiting(true)}
        onPlaying={() => setWaiting(false)}
        onCanPlay={() => setWaiting(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration
          if (!req.duration && isFinite(d) && mode !== 'compat') setDuration(d)
        }}
        onEnded={() => {
          setEnded(true)
          store.removeProgress(pid, req.kind, req.id)
          if (req.next) onNext(req.next)
        }}
        onError={(e) => {
          if (hls.current || airplayRef.current) return
          const err = e.currentTarget.error
          const f = (e.currentTarget as HTMLVideoElement & { _fail?: (m: string) => void })._fail
          f?.(describe(undefined, err?.code === 4 ? 'formato' : err?.message))
        }}
      />

      {waiting && !error && !casting && <div className="player-spinner" />}
      {airplaying && !casting && (
        <div className="cast-banner">
          <Icon name="airplay" size={40} />
          <strong>Reproduciendo por AirPlay</strong>
        </div>
      )}
      {casting && (
        <div className="cast-banner">
          <Icon name="cast" size={40} />
          <strong>Reproduciendo en {cast?.device ?? 'el televisor'}</strong>
          <button className="btn small" onClick={castStop}>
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
          {notice && <span className="player-notice">{notice}</span>}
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
              kind: req.series ? 'series' : req.kind,
              id: req.series ? req.series.id : req.id,
              name: req.series ? req.series.name : req.title,
              icon: req.series ? req.series.icon : req.icon,
              ext: req.ext,
            })
          }
        >
          <Icon name="heart" fill={isFav} />
        </button>
      </div>

      {error ? (
        <div className="player-error">
          <p>{error}</p>
          <div className="row-buttons">
            <button className="btn" onClick={() => setAttempt((a) => a + 1)}>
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
      ) : (
        <div className="player-center">
          {!live && (
            <button className="icon-btn big glass" onClick={() => seekTo(position - 10)} aria-label="Retroceder 10 s">
              <Icon name="rewind" size={28} />
            </button>
          )}
          <button className="icon-btn huge glass" onClick={toggle} aria-label={(casting ? cast?.playing : playing) ? 'Pausa' : 'Reproducir'}>
            <Icon name={(casting ? cast?.playing : playing) ? 'pause' : 'play'} size={36} fill />
          </button>
          {!live && (
            <button className="icon-btn big glass" onClick={() => seekTo(position + 10)} aria-label="Avanzar 10 s">
              <Icon name="forward" size={28} />
            </button>
          )}
        </div>
      )}

      <div className="player-bottom">
        {!live ? (
          <div className="seek">
            <span>{formatTime(position)}</span>
            <input
              type="range"
              min={0}
              max={shownDuration || 1}
              step={1}
              value={Math.min(position, shownDuration || 1)}
              onChange={(e) => seekTo(Number(e.target.value))}
              style={{ ['--p' as string]: `${shownDuration ? (position / shownDuration) * 100 : 0}%` }}
            />
            <span>{shownDuration ? formatTime(shownDuration) : '--:--'}</span>
          </div>
        ) : (
          <div className="live-badge">● EN DIRECTO</div>
        )}
        <div className="player-actions">
          {mode === 'compat' && <span className="muted small">Modo compatible</span>}
          {mode === 'mse' && <span className="muted small">MKV → MP4</span>}
          {req.next && (
            <button className="btn small" onClick={() => onNext(req.next!)}>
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
          {castReady && (cast?.available || casting) && (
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

      {ended && !req.next && (
        <div className="player-error">
          <p>Fin de la reproducción</p>
          <button className="btn" onClick={onClose}>
            Cerrar
          </button>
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
