import { useEffect, useRef, useState } from 'react'
import { api, type Kind, type SearchResult } from '../api'
import { ChannelCard, ErrorBox, PosterCard, Spinner } from '../components/Cards'
import { Icon } from '../components/Icon'
import { useApp } from '../ctx'
import { go } from '../router'
import { useStore } from '../store'

const LABEL: Record<Kind, string> = { live: 'TV en vivo', movie: 'Películas', series: 'Series' }

export function Search({ visible }: { visible: boolean }) {
  const { pid, play } = useApp()
  const lang = useStore((s) => s.settings.lang)
  const [q, setQ] = useState(() => sessionStorage.getItem('search') ?? '')
  const [onlyLang, setOnlyLang] = useState(true)
  const [res, setRes] = useState<SearchResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<Kind | 'all'>('all')
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (visible && !q) input.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])

  useEffect(() => {
    sessionStorage.setItem('search', q)
    if (q.trim().length < 2) {
      setRes(null)
      return
    }
    let off = false
    const t = setTimeout(() => {
      setLoading(true)
      setError(null)
      api
        .search(pid, q, onlyLang && lang ? lang : undefined, 60)
        .then((r) => !off && setRes(r))
        .catch((e) => !off && setError(e.message))
        .finally(() => !off && setLoading(false))
    }, 350)
    return () => {
      off = true
      clearTimeout(t)
    }
  }, [q, pid, lang, onlyLang])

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
            onChange={(e) => setQ(e.target.value)}
            placeholder="Canales, películas, series…"
            enterKeyHint="search"
            autoCorrect="off"
            autoCapitalize="off"
          />
          {q && (
            <button className="icon-btn small" onClick={() => setQ('')} aria-label="Borrar">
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
      </header>

      {loading && <Spinner />}
      {error && <ErrorBox message={error} />}
      {!res && !loading && <p className="muted center pad">Escribe al menos 2 letras para buscar en toda la lista.</p>}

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
                      onClick={() => play({ kind: 'live', id: it.id, ext: 'm3u8', title: it.name, icon: it.icon })}
                    />
                  ) : (
                    <PosterCard
                      key={it.id}
                      item={it}
                      onClick={() => go(k === 'movie' ? { name: 'movie', id: it.id } : { name: 'show', id: it.id })}
                    />
                  ),
                )}
              </div>
            </section>
          ),
        )}
      {res && totalAll === 0 && !loading && <p className="muted center pad">Sin resultados para «{q}».</p>}
    </div>
  )
}
