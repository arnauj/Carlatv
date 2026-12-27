import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type Category, type Item, type Kind } from '../api'
import { ChannelCard, ErrorBox, PosterCard, SkeletonGrid, Spinner } from '../components/Cards'
import { CategorySheet } from '../components/CategorySheet'
import { activeCount, FilterSheet, ratingLabel, SORTS } from '../components/FilterSheet'
import { CATALOG_EVENT, type Facets } from '../backend'
import { GENRES } from '../backend/core'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { go } from '../router'
import { cleanFilters, NO_FILTERS, store, useStore, type Filters } from '../store'

const TITLES: Record<Kind, string> = { live: 'TV en vivo', movie: 'Películas', series: 'Series' }
const PAGE = 60
const GENRE_LABELS: Record<string, string> = Object.fromEntries(GENRES.map((g) => [g.id, g.label]))

export function Browse({ kind, visible }: { kind: Kind; visible: boolean }) {
  const { pid, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const sortSetting = useStore((s) => (kind === 'movie' ? s.settings.sortMovies : s.settings.sortSeries))
  const sort = kind === 'live' ? '' : sortSetting
  const savedFilters = useStore((s) => s.filters[kind])
  const filters: Filters = useMemo(
    () => (kind === 'live' || !savedFilters ? NO_FILTERS : cleanFilters(savedFilters)),
    [kind, savedFilters],
  )
  const [fsheet, setFsheet] = useState(false)
  const [facets, setFacets] = useState<Facets | null>(null)

  const [categories, setCategories] = useState<Category[] | null>(null)
  const [catTotal, setCatTotal] = useState(0)
  // la categoría elegida se recuerda entre sesiones
  const category = useStore((s) => s.cats[`${pid}:${kind}`] ?? null)
  const [sheet, setSheet] = useState(false)
  const [filter, setFilter] = useState('')
  const [debounced, setDebounced] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [playing, setPlaying] = useState<number | null>(null)
  const reqId = useRef(0)
  const sentinel = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const t = setTimeout(() => setDebounced(filter), 300)
    return () => clearTimeout(t)
  }, [filter])

  // catálogo renovado: lo mostramos al momento, salvo que se esté a mitad de la
  // lista (saltaría al principio); entonces, al volver a entrar en la sección
  const stale = useRef(false)
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== pid) return
      if ((scroller.current?.scrollTop ?? 0) > 200) stale.current = true
      else setReload((n) => n + 1)
    }
    window.addEventListener(CATALOG_EVENT, on)
    return () => window.removeEventListener(CATALOG_EVENT, on)
  }, [pid])
  useEffect(() => {
    if (!visible || !stale.current) return
    stale.current = false
    setReload((n) => n + 1)
  }, [visible])

  // categorías
  const catsFor = useRef(-1)
  useEffect(() => {
    if (!visible || (categories && catsFor.current === reload)) return
    api
      .categories(pid, kind)
      .then((r) => {
        catsFor.current = reload
        setCategories(r.categories)
        setCatTotal(r.total)
      })
      .catch((e) => setError(e.message))
  }, [pid, kind, visible, categories, reload])

  // la categoría recordada ya no existe (el proveedor cambió la lista)
  useEffect(() => {
    if (categories && category && !categories.some((c) => c.id === category)) store.setCat(pid, kind, null)
  }, [categories, category, pid, kind])

  const load = useCallback(
    async (offset: number) => {
      const id = ++reqId.current
      setLoading(true)
      setError(null)
      try {
        const page = await api.items(pid, kind, {
          category: category ?? undefined,
          lang: category ? undefined : lang || undefined,
          q: debounced || undefined,
          sort: debounced ? undefined : sort,
          offset,
          limit: PAGE,
          genres: filters.genres.length ? filters.genres : undefined,
          ratings: filters.ratings.length ? filters.ratings : undefined,
          years: filters.years.length ? filters.years : undefined,
        })
        if (id !== reqId.current) return
        setItems((prev) => (offset === 0 ? page.items : [...prev, ...page.items]))
        setTotal(page.total)
      } catch (e) {
        if (id === reqId.current) setError((e as Error).message)
      } finally {
        if (id === reqId.current) setLoading(false)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pid, kind, category, lang, debounced, sort, JSON.stringify(filters)],
  )

  // primera página cuando cambia el filtro
  const [loadedKey, setLoadedKey] = useState('')
  const key = `${pid}|${category}|${lang}|${debounced}|${sort}|${JSON.stringify(filters)}|${reload}`

  // géneros disponibles para la categoría / idioma actuales
  useEffect(() => {
    if (!fsheet || kind === 'live') return
    setFacets(null)
    let off = false
    api
      .genres(pid, kind, category ?? undefined, category ? undefined : lang || undefined)
      .then((g) => !off && setFacets(g))
      .catch(() => !off && setFacets({ genres: [], ratings: [], years: [] }))
    return () => {
      off = true
    }
  }, [fsheet, pid, kind, category, lang])

  const setSort = (v: string) => store.setSettings(kind === 'movie' ? { sortMovies: v } : { sortSeries: v })
  const nf = activeCount(filters)
  const genreLabel = (id: string) => facets?.genres.find((g) => g.id === id)?.label ?? GENRE_LABELS[id] ?? id
  const sortLabel = SORTS.find((s) => s.id === sort)?.label ?? 'Recientes'

  useEffect(() => {
    if (!visible || key === loadedKey) return
    setLoadedKey(key)
    setItems([])
    setTotal(null)
    scroller.current?.scrollTo({ top: 0 })
    load(0)
  }, [visible, key, loadedKey, load])

  // scroll infinito
  useEffect(() => {
    const el = sentinel.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && !loading && !error && total !== null && items.length < total) load(items.length)
      },
      { root: scroller.current, rootMargin: '800px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [items.length, total, loading, error, load])

  const pick = (id: string | null) => {
    store.setCat(pid, kind, id)
    setSheet(false)
  }

  const catName = category ? (categories?.find((c) => c.id === category)?.name ?? 'Categoría') : 'Todas'

  // la rejilla puede tener miles de tarjetas: solo se repinta si cambian los datos
  // (no al escribir en el filtro o abrir una hoja)
  const grid = useMemo(() => {
    const open = (it: Item) => {
      if (kind === 'live') {
        setPlaying(it.id)
        play({ kind: 'live', id: it.id, ext: 'm3u8', title: it.name, icon: it.icon, archiveDays: it.archive ?? 0, channels: items.map((c) => ({ id: c.id, name: c.name, icon: c.icon, archive: c.archive })) })
      } else if (kind === 'movie') go({ name: 'movie', id: it.id })
      else go({ name: 'show', id: it.id })
    }
    return items.map((it) =>
      kind === 'live' ? (
        <ChannelCard key={it.id} item={it} active={playing === it.id} onClick={() => open(it)} />
      ) : (
        <PosterCard key={it.id} item={it} onClick={() => open(it)} />
      ),
    )
  }, [items, kind, playing, play])

  return (
    <div className="view" ref={scroller} style={{ display: visible ? undefined : 'none' }}>
      <header className="page-head sticky">
        <h1>{TITLES[kind]}</h1>
        <div className="toolbar">
          <button className="pill" onClick={() => setSheet(true)} disabled={!categories}>
            <span className="ellipsis">{catName}</span>
            <Icon name="chevronDown" size={18} />
          </button>
          {kind === 'live' && (
            <button className="pill filter-pill" onClick={() => go({ name: 'guide' })}>
              <Icon name="guide" size={16} />
              <span>Guía</span>
            </button>
          )}
          {kind !== 'live' && (
            <button className={`pill filter-pill ${nf ? 'on' : ''}`} onClick={() => setFsheet(true)}>
              <Icon name="filter" size={16} />
              <span>{nf ? `Filtros · ${nf}` : sortLabel}</span>
            </button>
          )}
        </div>
        {kind !== 'live' && (nf > 0 || sort !== 'added') && (
          <div className="chips active-filters">
            {sort !== 'added' && (
              <button className="chip on small" onClick={() => setSort('added')}>
                <Icon name="sort" size={14} /> {sortLabel} <Icon name="close" size={12} />
              </button>
            )}
            {filters.genres.map((g) => (
              <button
                key={g}
                className="chip on small"
                onClick={() => store.setFilters(kind, { ...filters, genres: filters.genres.filter((x) => x !== g) })}
              >
                {genreLabel(g)} <Icon name="close" size={12} />
              </button>
            ))}
            {filters.ratings.map((r) => (
              <button
                key={r}
                className="chip on small"
                onClick={() => store.setFilters(kind, { ...filters, ratings: filters.ratings.filter((x) => x !== r) })}
              >
                {ratingLabel(r)} <Icon name="close" size={12} />
              </button>
            ))}
            {filters.years.map((y) => (
              <button
                key={y}
                className="chip on small"
                onClick={() => store.setFilters(kind, { ...filters, years: filters.years.filter((x) => x !== y) })}
              >
                {y} <Icon name="close" size={12} />
              </button>
            ))}
          </div>
        )}
        <div className="search-field">
          <Icon name="search" size={18} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={`Filtrar ${kind === 'live' ? 'canales' : TITLES[kind].toLowerCase()}…`}
            aria-label={`Filtrar ${kind === 'live' ? 'canales' : TITLES[kind].toLowerCase()}`}
            enterKeyHint="search"
          />
          {filter && (
            <button className="icon-btn small" onClick={() => setFilter('')} aria-label="Borrar">
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
        {total !== null && <p className="muted small">{total.toLocaleString('es')} {total === 1 ? 'resultado' : 'resultados'}</p>}
      </header>

      <div className={kind === 'live' ? 'grid channels' : 'grid posters'}>
        {grid}
      </div>
      <div ref={sentinel} style={{ height: 1 }} />
      {loading && items.length === 0 && <SkeletonGrid kind={kind === 'live' ? 'channel' : 'poster'} count={kind === 'live' ? 12 : 18} />}
      {loading && items.length > 0 && <Spinner />}
      {error && <ErrorBox message={error} onRetry={() => (items.length ? load(items.length) : setReload((r) => r + 1))} />}
      {!loading && !error && total === 0 && (
        <div className="empty">
          <p className="muted">{debounced ? `Nada coincide con «${debounced}».` : nf ? 'Nada coincide con estos filtros.' : 'No hay nada aquí.'}</p>
          {(debounced || nf > 0) && (
            <button
              className="btn small"
              onClick={() => {
                setFilter('')
                if (nf) store.setFilters(kind, null)
              }}
            >
              {nf ? 'Quitar filtros' : 'Borrar búsqueda'}
            </button>
          )}
        </div>
      )}

      {fsheet && (
        <FilterSheet
          value={filters}
          sort={sort}
          facets={facets}
          onClose={() => setFsheet(false)}
          onApply={(f, s) => {
            store.setFilters(kind, activeCount(f) ? f : null)
            setSort(s)
            setFsheet(false)
          }}
        />
      )}

      {sheet && categories && (
        <CategorySheet
          categories={categories}
          selected={category}
          lang={lang}
          total={catTotal}
          onSelect={pick}
          onClose={() => setSheet(false)}
        />
      )}
    </div>
  )
}
