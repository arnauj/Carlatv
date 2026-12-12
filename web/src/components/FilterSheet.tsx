import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GenreCount } from '../backend'
import { NO_FILTERS, type Filters } from '../store'
import { Icon } from './Icon'

export const SORTS = [
  { id: 'added', label: 'Recientes' },
  { id: 'name', label: 'A-Z' },
  { id: 'rating', label: 'Nota ↓' },
  { id: 'rating_asc', label: 'Nota ↑' },
  { id: 'year', label: 'Año ↓' },
  { id: 'year_asc', label: 'Año ↑' },
]

export const RATINGS = [0, 5, 6, 7, 8]

const THIS_YEAR = new Date().getFullYear()
export const YEARS = [
  { id: '', label: 'Todos' },
  { id: `${THIS_YEAR - 1}`, label: `${THIS_YEAR - 1} y ${THIS_YEAR}` },
  { id: '2020', label: 'Desde 2020' },
  { id: '2010-2019', label: '2010–2019' },
  { id: '2000-2009', label: '2000–2009' },
  { id: '1990-1999', label: 'Años 90' },
  { id: '1980-1989', label: 'Años 80' },
  { id: '0-1979', label: 'Antes de 1980' },
]

/** "2010-2019" → { yearFrom: 2010, yearTo: 2019 }; "2020" → desde 2020 */
export function yearRange(y: string): { yearFrom?: number; yearTo?: number } {
  if (!y) return {}
  const [a, b] = y.split('-').map(Number)
  return { yearFrom: a || undefined, yearTo: b || undefined }
}

export function yearLabel(y: string) {
  return YEARS.find((x) => x.id === y)?.label ?? y
}

export function activeCount(f: Filters) {
  return f.genres.length + (f.minRating ? 1 : 0) + (f.years ? 1 : 0)
}

export function FilterSheet({
  value,
  sort,
  genres,
  onApply,
  onClose,
}: {
  value: Filters
  sort: string
  /** géneros disponibles (null = cargando) */
  genres: GenreCount[] | null
  onApply: (f: Filters, sort: string) => void
  onClose: () => void
}) {
  const [f, setF] = useState(value)
  const [s, setS] = useState(sort)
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

          <h4>Año</h4>
          <div className="chips wrap">
            {YEARS.map((y) => (
              <button key={y.id} className={`chip ${f.years === y.id ? 'on' : ''}`} onClick={() => setF({ ...f, years: y.id })}>
                {y.label}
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
