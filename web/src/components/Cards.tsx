import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cleanTitle, type Item } from '../api'
import { Icon } from './Icon'
import { useSheet } from './useSheet'
import { Ctx } from '../ctx'
import { useNowNext } from '../epgCache'
import { cachedCheck, isIOSDevice, onLiveCheck } from '../liveCheck'

/** Imagen con carga diferida y un marcador con iniciales si falla. */
export function Thumb({ src, alt, contain }: { src: string | null; alt: string; contain?: boolean }) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  if (!src || failed) {
    const initials = cleanTitle(alt)
      .title.split(/\s+/)
      .filter((w) => /\w/.test(w))
      .slice(0, 2)
      .map((w) => w[0])
      .join('')
      .toUpperCase()
    return <div className="thumb-fallback">{initials || '·'}</div>
  }
  return (
    <img
      className={`thumb ${contain ? 'contain' : ''} ${loaded ? 'loaded' : ''}`}
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onLoad={() => setLoaded(true)}
      onError={() => setFailed(true)}
    />
  )
}

/** Pulsación larga (o clic derecho): abre un menú en vez de abrir el elemento. */
export function useLongPress(onLong: (() => void) | undefined, onClick: () => void) {
  const timer = useRef(0)
  const fired = useRef(false)
  const start = useRef<{ x: number; y: number } | null>(null)
  if (!onLong) return { onClick }
  const cancel = () => {
    clearTimeout(timer.current)
    start.current = null
  }
  return {
    onPointerDown: (e: React.PointerEvent) => {
      fired.current = false
      start.current = { x: e.clientX, y: e.clientY }
      timer.current = window.setTimeout(() => {
        fired.current = true
        navigator.vibrate?.(15)
        onLong()
      }, 500)
    },
    onPointerMove: (e: React.PointerEvent) => {
      // si se desliza el carrusel, no es una pulsación larga
      if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault()
      if (!fired.current) onLong()
      fired.current = true
    },
    onClick: () => {
      if (fired.current) fired.current = false
      else onClick()
    },
  }
}

export function PosterCard({
  item,
  onClick,
  progress,
  sub,
  onMenu,
  busy,
  fresh,
}: {
  item: Item
  onClick: () => void
  /** resaltado (episodios nuevos) */
  fresh?: boolean
  progress?: number
  /** texto bajo el título (en lugar del año) */
  sub?: string
  /** pulsación larga */
  onMenu?: () => void
  busy?: boolean
}) {
  const { title, tag } = cleanTitle(item.name)
  const press = useLongPress(onMenu, onClick)
  return (
    <button className={`poster-card ${busy ? 'busy' : ''} ${fresh ? 'fresh' : ''}`} {...press} title={item.name}>
      <div className="poster">
        <Thumb src={item.icon} alt={item.name} />
        {item.rating ? (
          <span className="badge rating">
            <Icon name="star" size={11} fill /> {item.rating.toFixed(1)}
          </span>
        ) : null}
        {tag && <span className="badge tag">{tag}</span>}
        {progress !== undefined && (
          <div className="progress">
            <div style={{ width: `${Math.min(100, progress * 100)}%` }} />
          </div>
        )}
      </div>
      <div className="poster-title">{title}</div>
      {sub ? <div className="poster-sub">{sub}</div> : item.year && <div className="poster-sub">{item.year}</div>}
    </button>
  )
}

/** Siluetas mientras carga. */
export function SkeletonGrid({ kind, count = 12 }: { kind: 'poster' | 'channel'; count?: number }) {
  return (
    <div className={kind === 'channel' ? 'grid channels' : 'grid posters'} aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={`skel-${kind}`}>
          <div className="skel-box" />
          {kind === 'poster' && <div className="skel-line" />}
        </div>
      ))}
    </div>
  )
}

export function SkeletonRow({ title }: { title?: string }) {
  return (
    <section className="row" aria-hidden>
      <div className="row-head">{title ? <h2>{title}</h2> : <div className="skel-line skel-title" />}</div>
      <div className="row-scroll">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="skel-poster">
            <div className="skel-box" />
            <div className="skel-line" />
          </div>
        ))}
      </div>
    </section>
  )
}

/** Menú sencillo de acciones (abajo en el móvil). */
export function ActionSheet({
  title,
  actions,
  onClose,
}: {
  title: string
  actions: { label: string; danger?: boolean; onClick: () => void }[]
  onClose: () => void
}) {
  useSheet(onClose)
  return createPortal(
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="action-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title}>
        <p className="action-title">{title}</p>
        {actions.map((a) => (
          <button
            key={a.label}
            className={`action ${a.danger ? 'danger' : ''}`}
            onClick={() => {
              a.onClick()
              onClose()
            }}
          >
            {a.label}
          </button>
        ))}
        <button className="action cancel" onClick={onClose}>
          Cancelar
        </button>
      </div>
    </div>,
    document.body,
  )
}

/** Tarjeta de top 10: número grande detrás de la carátula. */
export function RankCard({ item, rank, onClick }: { item: Item; rank: number; onClick: () => void }) {
  const { title } = cleanTitle(item.name)
  return (
    <button className="rank-card" onClick={onClick} title={item.name}>
      <span className="rank-num" aria-hidden>
        {rank}
      </span>
      <div className="poster">
        <Thumb src={item.icon} alt={item.name} />
      </div>
      <span className="sr-only">
        {rank}. {title}
      </span>
    </button>
  )
}

const HUES = [212, 152, 262, 28, 340, 188, 96, 300, 48, 4]

/** Color estable por canal: las variantes (HD, FHD, 4K, 1, 2…) comparten color. */
export function channelHue(name: string) {
  const base = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^[a-z]{2,3}(-[a-z]{2})?\s*[-|:]\s*/, '') // prefijo de idioma "ES - "
    .replace(/\b(uhd|fhd|hd|sd|4k|hevc|h265|1080p?|720p?|backup|bk|alt)\b/g, '')
    .replace(/[^a-z]+/g, '')
  let h = 0
  for (let i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) >>> 0
  return HUES[h % HUES.length]
}

/** Clave para encontrar otras versiones del mismo canal ("M+: LA 1 RAW" ≈ "ES - LA 1 HD"). */
export function channelKey(name: string) {
  return name
    .normalize('NFKC') // «ᴴᴰ», «ᴿᴬᵂ» → «HD», «RAW»
    .toLowerCase()
    .replace(/^[a-z]{2,3}(-[a-z]{2})?\s*[-|:]\s*/, '')
    .replace(/^(m\+|movistar\+?)\s*:?\s*/, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\b(raw|uhd|fhd|hd|sd|4k|hevc|h265|h264|\d{3,4}p|backup|bk|alt|multi|50fps)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

const hhmm = (t: number | null) =>
  t ? new Date(t * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : ''

/**
 * Canal en horizontal y con su color: logo, nombre, programa actual (con el
 * avance del programa de fondo) y, si cabe, el siguiente.
 */
export function ChannelCard({ item, onClick, active, guide = true }: { item: Item; onClick: () => void; active?: boolean; guide?: boolean }) {
  const ctx = useContext(Ctx)
  const { ref, now, next } = useNowNext(ctx?.pid ?? '', item.id, guide && !!ctx)
  const pct = now?.start && now.end ? Math.min(100, Math.max(0, ((Date.now() / 1000 - now.start) / (now.end - now.start)) * 100)) : 0
  // en el iPhone, marcamos los canales que ya sabemos que no se ven
  const [, bump] = useState(0)
  useEffect(() => (isIOSDevice ? onLiveCheck(() => bump((n) => n + 1)) : undefined), [])
  const bad = isIOSDevice && ctx ? cachedCheck(ctx.pid, item.id)?.ios === false : false
  return (
    <button
      ref={ref}
      className={`channel-strip ${active ? 'active' : ''} ${bad ? 'bad' : ''}`}
      onClick={onClick}
      title={item.name}
      style={{ ['--h' as string]: channelHue(item.name) }}
    >
      <span className="cs-logo">
        <Thumb src={item.icon} alt={item.name} contain />
      </span>
      <span className="cs-body">
        <span className="cs-now">
          <span className="cs-fill" style={{ width: `${pct}%` }} />
          <span className="cs-meta">
            {bad && <span className="cs-bad">No se ve en iPhone</span>}
            {!!item.archive && (
              <span className="cs-arch" title={`Programas anteriores: ${item.archive} días`}>
                ⟲ {item.archive} d
              </span>
            )}
            <span className="cs-name">{item.name.replace(/^[A-Za-z]{2,3}(-[A-Za-z]{2})?\s*[-|:]\s*/, '')}</span>
            {now?.start && <span className="cs-time">{hhmm(now.start)}</span>}
          </span>
          <span className="cs-title">{now?.title ?? (guide ? '\u00a0' : '')}</span>
        </span>
        {next?.title && (
          <span className="cs-next">
            <span className="cs-meta">
              <span className="cs-time">{hhmm(next.start)}</span>
            </span>
            <span className="cs-title">{next.title}</span>
          </span>
        )}
      </span>
    </button>
  )
}

/** Tarjeta pequeña de canal (carrusel de favoritos de Inicio). */
export function ChannelTile({ item, onClick, active, guide = true }: { item: Item; onClick: () => void; active?: boolean; guide?: boolean }) {
  const ctx = useContext(Ctx)
  const { ref, now } = useNowNext(ctx?.pid ?? '', item.id, guide && !!ctx)
  const pct = now?.start && now.end ? Math.min(100, Math.max(0, ((Date.now() / 1000 - now.start) / (now.end - now.start)) * 100)) : null
  return (
    <button ref={ref} className={`channel-card ${active ? 'active' : ''}`} onClick={onClick} title={item.name}>
      <div className="channel-logo">
        <Thumb src={item.icon} alt={item.name} contain />
        {pct !== null && (
          <div className="progress">
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <div className="channel-name">{item.name}</div>
      {now?.title && <div className="channel-now">{now.title}</div>}
    </button>
  )
}

/** Fila de canal (lista del reproductor): logo, nombre y programa actual. */
export function ChannelRow({
  channel,
  num,
  on,
  onClick,
}: {
  channel: { id: number; name: string; icon: string | null }
  num: number
  on: boolean
  onClick: () => void
}) {
  const ctx = useContext(Ctx)
  const { ref, now } = useNowNext(ctx?.pid ?? '', channel.id, !!ctx)
  return (
    <button ref={ref} className={`ch-row ${on ? 'on' : ''}`} onClick={onClick}>
      <span className="ch-num">{num}</span>
      <span className="ch-logo">
        <Thumb src={channel.icon} alt={channel.name} contain />
      </span>
      <span className="ch-text">
        <strong>{channel.name}</strong>
        {now?.title && <span className="muted small">{now.title}</span>}
      </span>
    </button>
  )
}

export function Row({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null)
  const [overflows, setOverflows] = useState(false)
  useEffect(() => {
    const el = scroller.current
    if (el) setOverflows(el.scrollWidth > el.clientWidth + 4)
  }, [children])
  const page = (dir: 1 | -1) => {
    const el = scroller.current
    el?.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: 'smooth' })
  }
  return (
    <section className="row">
      <div className="row-head">
        <h2>{title}</h2>
        {action}
        {/* con ratón no se puede deslizar: flechas (ocultas en móvil y tele) */}
        <div className="row-arrows" hidden={!overflows}>
          <button className="icon-btn small" tabIndex={-1} onClick={() => page(-1)} aria-label={`${title}: anteriores`}>
            <Icon name="chevronLeft" size={18} />
          </button>
          <button className="icon-btn small" tabIndex={-1} onClick={() => page(1)} aria-label={`${title}: siguientes`}>
            <Icon name="chevronRight" size={18} />
          </button>
        </div>
      </div>
      <div className="row-scroll" ref={scroller}>
        {children}
      </div>
    </section>
  )
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="spinner-wrap" role="status" aria-label={label ?? 'Cargando'}>
      <div className="spinner" />
      {label && <p>{label}</p>}
    </div>
  )
}

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="error-box" role="alert">
      <p>{message}</p>
      {onRetry && (
        <button className="btn" onClick={onRetry}>
          <Icon name="refresh" size={18} /> Reintentar
        </button>
      )}
    </div>
  )
}
