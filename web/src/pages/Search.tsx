import { useEffect, useMemo, useRef, useState } from 'react'
import { CATALOG_EVENT } from '../backend'
import { api, type Kind, type SearchResult } from '../api'
import { ChannelCard, ErrorBox, PosterCard, Spinner } from '../components/Cards'
import { activeCount, FilterSheet, ratingLabel, SEARCH_SORTS } from '../components/FilterSheet'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { go } from '../router'
import { GENRES } from '../backend/core'
import { cleanFilters, NO_FILTERS, store, useStore } from '../store'

const GENRE_LABELS: Record<string, string> = Object.fromEntries(GENRES.map((g) => [g.id, g.label]))
const PAGE = 60
const LABEL: Record<Kind, string> = { live: 'TV en vivo', movie: 'Películas', series: 'Series' }

export function Search({ visible }: { visible: boolean }) {
  const { pid, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const recent = useStore((s) => s.searches)
  const [q, setQ] = useState(() => sessionStorage.getItem('search') ?? '')
  const [onlyLang, setOnlyLang] = useState(true)
  const [res, setRes] = useState<SearchResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<Kind | 'all'>('all')
  /** resultados que se piden de cada tipo («Ver más» pide otros tantos) */
  const [limit, setLimit] = useState(PAGE)
  const [retry, setRetry] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const saved = useStore((s) => s.filters.search)
  const filters = useMemo(() => (saved ? cleanFilters(saved) : NO_FILTERS), [saved])
  const sort = useStore((s) => s.settings.sortSearch ?? '')
  const [fsheet, setFsheet] = useState(false)
  const nf = activeCount(filters)
  const fkey = JSON.stringify([filters, sort])

  useEffect(() => {
    if (visible && !q) input.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])

  useEffect(() => {
    sessionStorage.setItem('search', q)
    if (q.trim().length < 2) {
      setRes(null)
      setError(null)
      setLoading(false)
      return
    }
    let off = false
    const t = setTimeout(() => {
      setLoading(true)
      setError(null)
      api
        .search(pid, q, onlyLang && lang ? lang : undefined, limit, {
          genres: filters.genres,
          ratings: filters.ratings,
          years: filters.years,
          sort: sort || undefined,
        })
        .then((r) => !off && setRes(r))
        .catch((e) => !off && setError(e.message))
        .finally(() => !off && setLoading(false))
    }, 350)
    return () => {
      off = true
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, pid, lang, onlyLang, fkey, limit, retry])
  // catálogo renovado: se repite la búsqueda cuando se vea esta pantalla
  const [stale, setStale] = useState(false)
  useEffect(() => {
    const on = (e: Event) => (e as CustomEvent<string>).detail === pid && setStale(true)
    window.addEventListener(CATALOG_EVENT, on)
    return () => window.removeEventListener(CATALOG_EVENT, on)
  }, [pid])
  useEffect(() => {
    if (!visible || !stale) return
    setStale(false)
    setRetry((n) => n + 1)
  }, [visible, stale])

  // otra búsqueda: volvemos a la primera página
  const search = (v: string) => {
    setQ(v)
    setLimit(PAGE)
  }
  const setF = (f: typeof filters) => store.setFilters('search', activeCount(f) ? f : null)
  const sortLabel = SEARCH_SORTS.find((s) => s.id === sort)?.label ?? 'Relevancia'

  // sugerencias del historial mientras se escribe
  const ql = q.trim().toLowerCase()
  const suggest = ql ? recent.filter((s) => s.toLowerCase().startsWith(ql) && s.toLowerCase() !== ql).slice(0, 5) : []

  const kinds: Kind[] = tab === 'all' ? ['live', 'movie', 'series'] : [tab]
  const totalAll = res ? res.live.total + res.movie.total + res.series.total : 0

  return (
    <div className="view" style={{ display: visible ? undefined : 'none' }}>
      <header className="page-head sticky">
        <h1>Buscar</h1>
        <div className="search-field big">
          <Icon name="search" size={20} />
          <input
            ref={input}
            value={q}
            onChange={(e) => search(e.target.value)}
            aria-label="Buscar"
            placeholder="Canales, películas, series…"
            enterKeyHint="search"
            autoCorrect="off"
            autoCapitalize="off"
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                store.addSearch(q)
                e.currentTarget.blur()
              }
            }}
          />
          {q && (
            <button className="icon-btn small" onClick={() => search('')} aria-label="Borrar">
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
        {res && (
          <div className="chips">
            <button className={`chip ${tab === 'all' ? 'on' : ''}`} onClick={() => setTab('all')}>
              Todo · {totalAll.toLocaleString('es')}
            </button>
            {(['live', 'movie', 'series'] as Kind[]).map((k) => (
              <button key={k} className={`chip ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>
                {LABEL[k]} · {res[k].total.toLocaleString('es')}
              </button>
            ))}
            {lang && (
              <button className={`chip ${onlyLang ? 'on' : ''}`} onClick={() => setOnlyLang(!onlyLang)}>
                Solo {lang.toUpperCase()}
              </button>
            )}
          </div>
        )}
        {(res || nf > 0) && (
          <div className="chips active-filters">
            <button className={`chip small filter-chip ${nf || sort ? 'on' : ''}`} onClick={() => setFsheet(true)}>
              <Icon name="filter" size={14} /> {nf ? `Filtros · ${nf}` : 'Filtrar y ordenar'}
            </button>
            {sort && (
              <button className="chip on small" onClick={() => store.setSettings({ sortSearch: '' })}>
                <Icon name="sort" size={14} /> {sortLabel} <Icon name="close" size={12} />
              </button>
            )}
            {filters.genres.map((g) => (
              <button key={g} className="chip on small" onClick={() => setF({ ...filters, genres: filters.genres.filter((x) => x !== g) })}>
                {res?.facets?.genres.find((x) => x.id === g)?.label ?? GENRE_LABELS[g] ?? g} <Icon name="close" size={12} />
              </button>
            ))}
            {filters.ratings.map((r) => (
              <button key={r} className="chip on small" onClick={() => setF({ ...filters, ratings: filters.ratings.filter((x) => x !== r) })}>
                {ratingLabel(r)} <Icon name="close" size={12} />
              </button>
            ))}
            {filters.years.map((y) => (
              <button key={y} className="chip on small" onClick={() => setF({ ...filters, years: filters.years.filter((x) => x !== y) })}>
                {y} <Icon name="close" size={12} />
              </button>
            ))}
          </div>
        )}
        {nf > 0 && res && <p className="muted small filter-note">Con filtros solo se muestran películas y series.</p>}
      </header>

      {suggest.length > 0 && (
        <div className="chips suggest">
          {suggest.map((s) => (
            <button key={s} className="chip" onClick={() => search(s)}>
              <Icon name="clock" size={14} /> {s}
            </button>
          ))}
        </div>
      )}

      {loading && <Spinner />}
      {error && <ErrorBox message={error} onRetry={() => setRetry((n) => n + 1)} />}
      {!res && !loading && q.trim() === '' && recent.length > 0 && (
        <section className="recent">
          <div className="row-head">
            <h2>Búsquedas recientes</h2>
            <button className="link small" onClick={() => store.removeSearch(null)}>
              Borrar
            </button>
          </div>
          {recent.map((s) => (
            <div key={s} className="recent-item">
              <button className="recent-q" onClick={() => search(s)}>
                <Icon name="clock" size={16} /> {s}
              </button>
              <button className="icon-btn small" onClick={() => store.removeSearch(s)} aria-label={`Quitar «${s}»`}>
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
        </section>
      )}
      {!res && !loading && !error && (q.trim() !== '' || recent.length === 0) && (
        <p className="muted center pad">Escribe al menos 2 letras para buscar en toda la lista.</p>
      )}

      {res &&
        kinds.map((k) =>
          res[k].items.length === 0 ? null : (
            <section key={k} className="search-section">
              <h2>
                {LABEL[k]} <span className="muted">({res[k].total.toLocaleString('es')})</span>
              </h2>
              <div className={k === 'live' ? 'grid channels' : 'grid posters'}>
                {res[k].items.map((it) =>
                  k === 'live' ? (
                    <ChannelCard
                      key={it.id}
                      item={it}
                      onClick={() => {
                        store.addSearch(q)
                        play({
                          kind: 'live',
                          id: it.id,
                          ext: 'm3u8',
                          title: it.name,
                          icon: it.icon,
                          archiveDays: it.archive ?? 0,
                          channels: res[k].items.map((c) => ({ id: c.id, name: c.name, icon: c.icon, archive: c.archive })),
                        })
                      }}
                    />
                  ) : (
                    <PosterCard
                      key={it.id}
                      item={it}
                      onClick={() => {
                        store.addSearch(q)
                        go(k === 'movie' ? { name: 'movie', id: it.id } : { name: 'show', id: it.id })
                      }}
                    />
                  ),
                )}
              </div>
              {res[k].total > res[k].items.length && res[k].items.length >= limit && (
                <button className="btn small more" disabled={loading} onClick={() => setLimit(limit + PAGE * 2)}>
                  Ver más
                </button>
              )}
            </section>
          ),
        )}
      {res && totalAll === 0 && !loading && (
        <p className="muted center pad">
          Sin resultados para «{q}»{nf ? ' con estos filtros' : ''}.
        </p>
      )}

      {fsheet && (
        <FilterSheet
          value={filters}
          sort={sort}
          sorts={SEARCH_SORTS}
          facets={res?.facets ?? (res ? { genres: [], ratings: [], years: [] } : null)}
          onClose={() => setFsheet(false)}
          onApply={(f, s) => {
            setF(f)
            store.setSettings({ sortSearch: s })
            setFsheet(false)
          }}
        />
      )}
    </div>
  )
}
