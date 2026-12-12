import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Facets } from '../backend'
import { NO_FILTERS, type Filters } from '../store'
import { Icon } from './Icon'

export const SORTS = [
  { id: 'added', label: 'Recientes' },
  { id: 'name', label: 'A-Z' },
  { id: 'rating', label: 'Nota ↓' },
  { id: 'rating_asc', label: 'Nota ↑' },
]

export const RATINGS = [0, 5, 6, 7, 8]

/** Año exacto ("2023"); los tramos antiguos ("2010-2019") se siguen entendiendo. */
export function yearRange(y: string): { yearFrom?: number; yearTo?: number } {
  if (!y) return {}
  const [a, b] = y.split('-').map(Number)
  return { yearFrom: a || undefined, yearTo: (y.includes('-') ? b : a) || undefined }
}

export function yearLabel(y: string) {
  return y.replace('-', '–')
}

export function activeCount(f: Filters) {
  return f.genres.length + (f.minRating ? 1 : 0) + (f.years ? 1 : 0)
}

export function FilterSheet({
  value,
  sort,
  facets,
  onApply,
  onClose,
}: {
  value: Filters
  sort: string
  /** géneros y años disponibles (null = cargando) */
  facets: Facets | null
  onApply: (f: Filters, sort: string) => void
  onClose: () => void
}) {
  const [f, setF] = useState(value)
  const [s, setS] = useState(SORTS.some((o) => o.id === sort) ? sort : 'added')
  const genres = facets?.genres ?? null
  const years = facets?.years ?? null
  // el año elegido, a la vista al abrir
  const yearsRow = useRef<HTMLDivElement>(null)
  useEffect(() => {
    yearsRow.current?.querySelector('.chip.on')?.scrollIntoView({ inline: 'center', block: 'nearest' })
  }, [years])
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    addEventListener('keydown', k)
    return () => removeEventListener('keydown', k)
  }, [onClose])

  const toggleGenre = (id: string) =>
    setF((x) => ({ ...x, genres: x.genres.includes(id) ? x.genres.filter((g) => g !== id) : [...x.genres, id] }))

  return createPortal(
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet filter-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Filtros">
        <div className="sheet-head">
          <h3>Filtrar y ordenar</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Cerrar">
            <Icon name="close" />
          </button>
        </div>
        <div className="sheet-list filter-body">
          <h4>Ordenar por</h4>
          <div className="chips wrap">
            {SORTS.map((o) => (
              <button key={o.id} className={`chip ${s === o.id ? 'on' : ''}`} onClick={() => setS(o.id)}>
                {o.label}
              </button>
            ))}
          </div>

          <h4>
            Géneros <span className="muted small">{f.genres.length ? `· ${f.genres.length} elegidos` : '· puedes elegir varios'}</span>
          </h4>
          <div className="chips wrap">
            {genres === null && <span className="muted small">Cargando…</span>}
            {genres?.length === 0 && <span className="muted small">Esta lista no indica géneros.</span>}
            {genres?.map((g) => (
              <button key={g.id} className={`chip ${f.genres.includes(g.id) ? 'on' : ''}`} onClick={() => toggleGenre(g.id)}>
                {g.label} <span className="chip-count">{g.count.toLocaleString('es')}</span>
              </button>
            ))}
          </div>

          <h4>Nota mínima</h4>
          <div className="chips wrap">
            {RATINGS.map((r) => (
              <button key={r} className={`chip ${f.minRating === r ? 'on' : ''}`} onClick={() => setF({ ...f, minRating: r })}>
                {r ? `★ ${r}+` : 'Cualquiera'}
              </button>
            ))}
          </div>

          <h4>
            Año <span className="muted small">· desliza para ver más</span>
          </h4>
          <div className="chips years-row" ref={yearsRow}>
            <button className={`chip ${!f.years ? 'on' : ''}`} onClick={() => setF({ ...f, years: '' })}>
              Todos
            </button>
            {years === null && <span className="muted small">Cargando…</span>}
            {f.years && !years?.some((y) => String(y.year) === f.years) && (
              <button className="chip on">{yearLabel(f.years)}</button>
            )}
            {years?.map((y) => (
              <button
                key={y.year}
                className={`chip ${f.years === String(y.year) ? 'on' : ''}`}
                onClick={() => setF({ ...f, years: String(y.year) })}
              >
                {y.year} <span className="chip-count">{y.count.toLocaleString('es')}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="filter-actions">
          <button className="btn" onClick={() => { setF(NO_FILTERS); setS('added') }}>
            Limpiar
          </button>
          <button className="btn primary" onClick={() => onApply(f, s)}>
            Ver resultados
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
