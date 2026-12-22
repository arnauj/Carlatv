// Router mínimo basado en el hash (#/peliculas, #/serie/123...). Funciona
// sin configuración en el servidor y con el botón "atrás" de Android.

import { useEffect, useState } from 'react'

export type Route =
  | { name: 'home' }
  | { name: 'live' }
  | { name: 'movies' }
  | { name: 'series' }
  | { name: 'search' }
  | { name: 'settings' }
  | { name: 'playlist'; id?: string }
  | { name: 'movie'; id: number }
  | { name: 'show'; id: number }
  | { name: 'guide' }
  | { name: 'receiver' }

export function parse(hash: string): Route {
  const [, a = '', b] = hash.replace(/^#/, '').split('/')
  switch (a) {
    case 'tv':
      return { name: 'live' }
    case 'peliculas':
      return { name: 'movies' }
    case 'series':
      return { name: 'series' }
    case 'buscar':
      return { name: 'search' }
    case 'ajustes':
      return { name: 'settings' }
    case 'playlist':
      return { name: 'playlist', id: b }
    case 'pelicula':
      return Number(b) > 0 ? { name: 'movie', id: Number(b) } : { name: 'movies' }
    case 'serie':
      return Number(b) > 0 ? { name: 'show', id: Number(b) } : { name: 'series' }
    case 'guia':
      return { name: 'guide' }
    case 'receptor':
      return { name: 'receiver' }
    default:
      return { name: 'home' }
  }
}

export function href(r: Route): string {
  switch (r.name) {
    case 'home':
      return '#/'
    case 'live':
      return '#/tv'
    case 'movies':
      return '#/peliculas'
    case 'series':
      return '#/series'
    case 'search':
      return '#/buscar'
    case 'settings':
      return '#/ajustes'
    case 'playlist':
      return r.id ? `#/playlist/${r.id}` : '#/playlist'
    case 'movie':
      return `#/pelicula/${r.id}`
    case 'show':
      return `#/serie/${r.id}`
    case 'receiver':
      return '#/receptor'
    case 'guide':
      return '#/guia'
  }
}

export const go = (r: Route) => {
  location.hash = href(r)
}

export const back = () => {
  if (history.length > 1) history.back()
  else go({ name: 'home' })
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.hash))
  useEffect(() => {
    const on = () => setRoute(parse(location.hash))
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return route
}
