import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Facets } from '../backend'
import { NO_FILTERS, type Filters } from '../store'
import { Icon } from './Icon'
import { useFitViewport } from './useFitViewport'

export const SORTS = [
  { id: 'added', label: 'Recientes' },
  { id: 'name', label: 'A-Z' },
  { id: 'rating', label: 'Nota ↓' },
  { id: 'rating_asc', label: 'Nota ↑' },
  { id: 'year', label: 'Año ↓' },
  { id: 'year_asc', label: 'Año ↑' },
]

export const SEARCH_SORTS = [{ id: '', label: 'Relevancia' }, ...SORTS]

export function ratingLabel(b: number) {
  return b === 0 ? '★ menos de 5' : b === 9 ? '★ 9 o más' : `★ ${b} a ${b + 1}`
}

export function activeCount(f: Filters) {
  return f.genres.length + f.ratings.length + f.years.length
}

function toggle<T>(list: T[], v: T): T[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v]
}

const hint = (n: number) => (n ? `· ${n} elegido${n > 1 ? 's' : ''}` : '· puedes elegir varios')

export function FilterSheet({
  value,
  sort,
  facets,
  sorts = SORTS,
  onApply,
  onClose,
}: {
  sorts?: { id: string; label: string }[]
  value: Filters
  sort: string
  /** géneros, notas y años disponibles (null = cargando) */
  facets: Facets | null
  onApply: (f: Filters, sort: string) => void
  onClose: () => void
}) {
  const [f, setF] = useState(value)
  const [s, setS] = useState(sorts.some((o) => o.id === sort) ? sort : sorts[0].id)
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    addEventListener('keydown', k)
    return () => removeEventListener('keydown', k)
  }, [onClose])

  const backdrop = useRef<HTMLDivElement>(null)
  useFitViewport(backdrop)

  // el primer año elegido, a la vista al abrir (sin scrollIntoView, que movía toda la hoja)
  const yearsRow = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const row = yearsRow.current
    const on = row?.querySelector<HTMLElement>('.chip.on')
    if (row && on) row.scrollLeft = on.offsetLeft - row.clientWidth / 2 + on.offsetWidth / 2
  }, [facets])

  const loading = facets === null && <span className="muted small">Cargando…</span>
  // años elegidos que ya no están en la lista (siguen visibles para poder quitarlos)
  const extraYears = f.years.filter((y) => !facets?.years.some((x) => x.year === y))

  return createPortal(
    <div className="sheet-backdrop" ref={backdrop} onClick={onClose}>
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
            {sorts.map((o) => (
              <button key={o.id} className={`chip ${s === o.id ? 'on' : ''}`} onClick={() => setS(o.id)}>
                {o.label}
              </button>
            ))}
          </div>

          <h4>
            Géneros <span className="muted small">{hint(f.genres.length)}</span>
          </h4>
          <div className="chips wrap">
            {loading}
            {facets?.genres.length === 0 && <span className="muted small">Esta lista no indica géneros.</span>}
            {facets?.genres.map((g) => (
              <button
                key={g.id}
                className={`chip ${f.genres.includes(g.id) ? 'on' : ''}`}
                onClick={() => setF({ ...f, genres: toggle(f.genres, g.id) })}
              >
                {g.label} <span className="chip-count">{g.count.toLocaleString('es')}</span>
              </button>
            ))}
          </div>

          <h4>
            Nota <span className="muted small">{hint(f.ratings.length)}</span>
          </h4>
          <div className="chips wrap">
            {loading}
            {facets?.ratings.map((r) => (
              <button
                key={r.band}
                className={`chip ${f.ratings.includes(r.band) ? 'on' : ''}`}
                onClick={() => setF({ ...f, ratings: toggle(f.ratings, r.band) })}
              >
                {ratingLabel(r.band)} <span className="chip-count">{r.count.toLocaleString('es')}</span>
              </button>
            ))}
          </div>

          <h4>
            Año <span className="muted small">{hint(f.years.length)} · desliza para ver más</span>
          </h4>
          <div className="chips years-row" ref={yearsRow}>
            {loading}
            {extraYears.map((y) => (
              <button key={y} className="chip on" onClick={() => setF({ ...f, years: toggle(f.years, y) })}>
                {y}
              </button>
            ))}
            {facets?.years.map((y) => (
              <button
                key={y.year}
                className={`chip ${f.years.includes(y.year) ? 'on' : ''}`}
                onClick={() => setF({ ...f, years: toggle(f.years, y.year) })}
              >
                {y.year} <span className="chip-count">{y.count.toLocaleString('es')}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="filter-actions">
          <button
            className="btn"
            onClick={() => {
              setF(NO_FILTERS)
              setS(sorts[0].id)
            }}
          >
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
