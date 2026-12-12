import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type Category, type Item, type Kind } from '../api'
import { ChannelCard, ErrorBox, PosterCard, SkeletonGrid, Spinner } from '../components/Cards'
import { CategorySheet } from '../components/CategorySheet'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { go } from '../router'
import { store, useStore } from '../store'

const TITLES: Record<Kind, string> = { live: 'TV en vivo', movie: 'Películas', series: 'Series' }
const SORTS = [
  { id: 'added', label: 'Recientes' },
  { id: 'name', label: 'A-Z' },
  { id: 'rating', label: 'Valoración' },
  { id: 'year', label: 'Año' },
]
const PAGE = 60

export function Browse({ kind, visible }: { kind: Kind; visible: boolean }) {
  const { pid, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const sortSetting = useStore((s) => (kind === 'movie' ? s.settings.sortMovies : s.settings.sortSeries))
  const sort = kind === 'live' ? '' : sortSetting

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

  // categorías
  useEffect(() => {
    if (!visible || categories) return
    api
      .categories(pid, kind)
      .then((r) => {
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
    [pid, kind, category, lang, debounced, sort],
  )

  // primera página cuando cambia el filtro
  const [loadedKey, setLoadedKey] = useState('')
  const key = `${pid}|${category}|${lang}|${debounced}|${sort}|${reload}`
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
        if (entries[0].isIntersecting && !loading && total !== null && items.length < total) load(items.length)
      },
      { root: scroller.current, rootMargin: '800px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [items.length, total, loading, load])

  const pick = (id: string | null) => {
    store.setCat(pid, kind, id)
    setSheet(false)
  }

  const catName = category ? (categories?.find((c) => c.id === category)?.name ?? 'Categoría') : 'Todas'

  const open = (it: Item) => {
    if (kind === 'live') {
      setPlaying(it.id)
      play({ kind: 'live', id: it.id, ext: 'm3u8', title: it.name, icon: it.icon, channels: items.map((c) => ({ id: c.id, name: c.name, icon: c.icon })) })
    } else if (kind === 'movie') go({ name: 'movie', id: it.id })
    else go({ name: 'show', id: it.id })
  }

  return (
    <div className="view" ref={scroller} style={{ display: visible ? undefined : 'none' }}>
      <header className="page-head sticky">
        <h1>{TITLES[kind]}</h1>
        <div className="toolbar">
          <button className="pill" onClick={() => setSheet(true)} disabled={!categories}>
            <span className="ellipsis">{catName}</span>
            <Icon name="chevronDown" size={18} />
          </button>
          {kind !== 'live' && (
            <label className="pill select">
              <Icon name="sort" size={16} />
              <select
                value={sort}
                onChange={(e) =>
                  store.setSettings(kind === 'movie' ? { sortMovies: e.target.value } : { sortSeries: e.target.value })
                }
              >
                {SORTS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="search-field">
          <Icon name="search" size={18} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={`Filtrar ${TITLES[kind].toLowerCase()}…`}
            enterKeyHint="search"
          />
          {filter && (
            <button className="icon-btn small" onClick={() => setFilter('')} aria-label="Borrar">
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
        {total !== null && <p className="muted small">{total.toLocaleString('es')} resultados</p>}
      </header>

      <div className={kind === 'live' ? 'grid channels' : 'grid posters'}>
        {items.map((it) =>
          kind === 'live' ? (
            <ChannelCard key={it.id} item={it} active={playing === it.id} onClick={() => open(it)} />
          ) : (
            <PosterCard key={it.id} item={it} onClick={() => open(it)} />
          ),
        )}
      </div>
      <div ref={sentinel} style={{ height: 1 }} />
      {loading && items.length === 0 && <SkeletonGrid kind={kind === 'live' ? 'channel' : 'poster'} count={kind === 'live' ? 12 : 18} />}
      {loading && items.length > 0 && <Spinner />}
      {error && <ErrorBox message={error} onRetry={() => setReload((r) => r + 1)} />}
      {!loading && !error && total === 0 && <p className="muted center pad">No hay nada aquí.</p>}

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
