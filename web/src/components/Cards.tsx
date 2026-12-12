import { useState, type ReactNode } from 'react'
import { cleanTitle, type Item } from '../api'
import { Icon } from './Icon'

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

export function PosterCard({ item, onClick, progress }: { item: Item; onClick: () => void; progress?: number }) {
  const { title, tag } = cleanTitle(item.name)
  return (
    <button className="poster-card" onClick={onClick} title={item.name}>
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
      {item.year && <div className="poster-sub">{item.year}</div>}
    </button>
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

export function ChannelCard({ item, onClick, active }: { item: Item; onClick: () => void; active?: boolean }) {
  return (
    <button className={`channel-card ${active ? 'active' : ''}`} onClick={onClick} title={item.name}>
      <div className="channel-logo">
        <Thumb src={item.icon} alt={item.name} contain />
      </div>
      <div className="channel-name">{item.name}</div>
    </button>
  )
}

export function Row({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="row">
      <div className="row-head">
        <h2>{title}</h2>
        {action}
      </div>
      <div className="row-scroll">{children}</div>
    </section>
  )
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="spinner-wrap">
      <div className="spinner" />
      {label && <p>{label}</p>}
    </div>
  )
}

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="error-box">
      <p>{message}</p>
      {onRetry && (
        <button className="btn" onClick={onRetry}>
          <Icon name="refresh" size={18} /> Reintentar
        </button>
      )}
    </div>
  )
}
