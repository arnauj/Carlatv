import { useEffect, useRef, useState } from 'react'
import { formatTime } from '../api'

/**
 * Barra de progreso táctil. Mientras se arrastra solo se mueve el punto (y se
 * ve el tiempo); el salto se hace al soltar. Tras saltar mantiene el punto en
 * el destino hasta que el vídeo llega, para que no vuelva atrás.
 */
export function SeekBar({ position, duration, onSeek, onActivity }: { position: number; duration: number; onSeek: (t: number) => void; onActivity?: () => void }) {
  const track = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<number | null>(null)
  const [pending, setPending] = useState<{ t: number; at: number } | null>(null)

  // el vídeo ya ha llegado (o han pasado 10 s): volvemos a seguir la reproducción
  useEffect(() => {
    if (pending && (Math.abs(position - pending.t) < 2 || Date.now() - pending.at > 10000)) setPending(null)
  }, [position, pending])

  const fromX = (x: number) => {
    const r = track.current!.getBoundingClientRect()
    return Math.max(0, Math.min(1, (x - r.left) / r.width)) * duration
  }
  const shown = drag ?? pending?.t ?? position
  const pct = duration ? Math.min(100, (shown / duration) * 100) : 0

  return (
    <div className="seek">
      <span>{formatTime(shown)}</span>
      <div
        ref={track}
        className={`seek-track ${drag !== null ? 'dragging' : ''}`}
        role="slider"
        aria-label="Posición"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={formatTime(shown)}
        onPointerDown={(e) => {
          if (!duration) return
          e.currentTarget.setPointerCapture(e.pointerId)
          setDrag(fromX(e.clientX))
          onActivity?.()
        }}
        onPointerMove={(e) => {
          if (drag === null) return
          setDrag(fromX(e.clientX))
          onActivity?.()
        }}
        onPointerUp={(e) => {
          if (drag === null) return
          const t = fromX(e.clientX)
          setDrag(null)
          setPending({ t, at: Date.now() })
          onSeek(t)
        }}
        onPointerCancel={() => setDrag(null)}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="seek-rail">
          <div className="seek-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="seek-thumb" style={{ left: `${pct}%` }} />
        {drag !== null && (
          <div className="seek-bubble" style={{ left: `clamp(28px, ${pct}%, calc(100% - 28px))` }}>
            {formatTime(drag)}
          </div>
        )}
      </div>
      <span>{duration ? formatTime(duration) : '--:--'}</span>
    </div>
  )
}
