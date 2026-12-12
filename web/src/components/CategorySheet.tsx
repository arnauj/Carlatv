import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Category } from '../api'
import { Icon } from './Icon'

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

const ALIASES: Record<string, string[]> = {
  es: ['es', 'esp', 'espana', 'spain', 'spanish', 'espanol', 'castellano', 'spa'],
  en: ['en', 'eng', 'uk', 'us', 'usa', 'english'],
  fr: ['fr', 'fra', 'france', 'french', 'francais'],
  it: ['it', 'ita', 'italy', 'italia', 'italian', 'italiano'],
  de: ['de', 'ger', 'germany', 'deutsch', 'deutschland', 'german'],
  pt: ['pt', 'por', 'portugal', 'portuguese', 'portugues', 'br', 'brasil', 'brazil'],
  ar: ['ar', 'ara', 'arab', 'arabic'],
  lat: ['lat', 'latino', 'latam', 'latin', 'latinoamerica'],
}

/** Igual que en el servidor: la primera palabra de la categoría indica el idioma. */
export function matchesLang(name: string, lang: string) {
  if (!lang) return true
  const l = norm(lang)
  const first = norm(name).split(' ')[0]
  return first === l || (ALIASES[l] ?? []).includes(first)
}

export function CategorySheet({
  categories,
  selected,
  lang,
  total,
  onSelect,
  onClose,
}: {
  categories: Category[]
  selected: string | null
  lang: string
  total: number
  onSelect: (id: string | null) => void
  onClose: () => void
}) {
  const [q, setQ] = useState('')
  const [onlyLang, setOnlyLang] = useState(!!lang)
  const list = useMemo(() => {
    const nq = norm(q)
    return categories.filter((c) => (!onlyLang || matchesLang(c.name, lang)) && (!nq || norm(c.name).includes(nq)))
  }, [categories, q, onlyLang, lang])

  // con el teclado abierto, el iPhone reduce la zona visible: ajustamos la hoja
  // a ese hueco para que la lista no quede tapada
  const backdrop = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const vv = window.visualViewport
    const el = backdrop.current
    if (!vv || !el) return
    const fit = () => {
      el.style.top = `${vv.offsetTop}px`
      el.style.height = `${vv.height}px`
      el.style.bottom = 'auto'
    }
    fit()
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    return () => {
      vv.removeEventListener('resize', fit)
      vv.removeEventListener('scroll', fit)
    }
  }, [])

  // fuera de la página: por encima de la barra de navegación
  return createPortal(
    <div className="sheet-backdrop" ref={backdrop} onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Categorías">
        <div className="sheet-head">
          <h3>Categorías</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Cerrar">
            <Icon name="close" />
          </button>
        </div>
        <div className="sheet-tools">
          <div className="search-field">
            <Icon name="search" size={18} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar categoría" />
          </div>
          {lang && (
            <button className={`chip ${onlyLang ? 'on' : ''}`} onClick={() => setOnlyLang(!onlyLang)}>
              Solo {lang.toUpperCase()}
            </button>
          )}
        </div>
        <div className="sheet-list">
          {!q && (
            <button className={`sheet-item ${selected === null ? 'on' : ''}`} onClick={() => onSelect(null)}>
              <span>Todas{lang ? ` (${lang.toUpperCase()})` : ''}</span>
              <span className="count">{lang ? '' : total.toLocaleString('es')}</span>
            </button>
          )}
          {list.map((c) => (
            <button key={c.id} className={`sheet-item ${selected === c.id ? 'on' : ''}`} onClick={() => onSelect(c.id)}>
              <span>{c.name}</span>
              <span className="count">{c.count.toLocaleString('es')}</span>
            </button>
          ))}
          {list.length === 0 && <p className="muted center pad">Sin resultados</p>}
        </div>
      </div>
    </div>,
    document.body,
  )
}
