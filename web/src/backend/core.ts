// Lógica de catálogo compartida por el modo directo (Web Worker) — es el
// equivalente en TypeScript de server/src/xtream.rs.

import type { Category, EpgEntry, Item, Kind, MovieInfo, SeriesInfo } from '../api'

type Raw = Record<string, unknown>

// ---------- lectura tolerante (los paneles mezclan números y strings) ----------

export const vStr = (v: unknown): string | null =>
  typeof v === 'string' ? (v === '' ? null : v) : typeof v === 'number' ? String(v) : null
export const vNum = (v: unknown): number | null => {
  if (typeof v === 'number') return isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim().replace(',', '.'))
    return isFinite(n) ? n : null
  }
  return null
}
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {})
const firstStr = (v: unknown): string | null => (Array.isArray(v) ? (v.map(vStr).find(Boolean) ?? null) : vStr(v))

// ---------- texto ----------

export function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function yearFromName(name: string): number | null {
  const all = [...name.matchAll(/(?<!\d)(\d{4})(?!\d)/g)].map((m) => Number(m[1])).filter((y) => y >= 1900 && y <= 2100)
  return all.length ? all[all.length - 1] : null
}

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

/** La primera palabra de la categoría indica el idioma ("ES - …", "ES| …", "ESPAÑA …"). */
export function matchesLang(categoryName: string, lang: string): boolean {
  if (!lang) return true
  const l = normalize(lang)
  const first = normalize(categoryName).split(' ')[0]
  return first === l || (ALIASES[l] ?? []).includes(first)
}

// ---------- catálogo ----------

export interface CItem {
  id: number
  name: string
  icon: string | null
  cats: string[]
  rating: number | null
  ext: string | null
  added: number
  year: number | null
  norm: string
  num: number
}

export interface Catalog {
  kind: Kind
  categories: Category[]
  items: CItem[]
}

export function buildCatalog(kind: Kind, rawCats: unknown, rawItems: unknown): Catalog {
  const items: CItem[] = []
  for (const r of Array.isArray(rawItems) ? (rawItems as Raw[]) : []) {
    const id = vNum(kind === 'series' ? r.series_id : r.stream_id)
    if (id === null) continue
    const name = (vStr(r.name) ?? '').trim()
    const cats: string[] = Array.isArray(r.category_ids) ? (r.category_ids.map(vStr).filter(Boolean) as string[]) : []
    const c = vStr(r.category_id)
    if (c && !cats.includes(c)) cats.unshift(c)
    let year = yearFromName(name) ?? vNum(r.year)
    if (!year) {
      const rd = vStr(r.releaseDate)
      year = rd ? yearFromName(rd) : null
    }
    const rating = vNum(r.rating)
    items.push({
      id,
      name,
      icon: vStr(kind === 'series' ? r.cover : r.stream_icon),
      cats,
      rating: rating && rating > 0 ? rating : null,
      ext: vStr(r.container_extension),
      added: vNum(r.added) ?? vNum(r.last_modified) ?? 0,
      year: year && year >= 1900 && year <= 2100 ? year : null,
      norm: normalize(name),
      num: vNum(r.num) ?? Number.MAX_SAFE_INTEGER,
    })
  }
  if (kind === 'live') items.sort((a, b) => a.num - b.num)

  const counts = new Map<string, number>()
  for (const it of items) for (const c of it.cats) counts.set(c, (counts.get(c) ?? 0) + 1)
  const categories: Category[] = []
  for (const c of Array.isArray(rawCats) ? (rawCats as Raw[]) : []) {
    const id = vStr(c.category_id)
    if (!id || !counts.get(id)) continue
    categories.push({ id, name: vStr(c.category_name) ?? id, count: counts.get(id)! })
  }
  return { kind, categories, items }
}

export function filterItems(cat: Catalog, category?: string | null, lang?: string | null): CItem[] {
  let langIds: Set<string> | null = null
  if (lang && !category) langIds = new Set(cat.categories.filter((c) => matchesLang(c.name, lang)).map((c) => c.id))
  return cat.items.filter(
    (i) => (!category || i.cats.includes(category)) && (!langIds || i.cats.some((c) => langIds!.has(c))),
  )
}

function stripPrefix(n: string) {
  const sp = n.indexOf(' ')
  if (sp > 0 && sp <= 3 && /^[a-z]+$/.test(n.slice(0, sp))) return n.slice(sp + 1)
  return n
}

export function search(items: CItem[], query: string): CItem[] {
  const q = normalize(query)
  const tokens = q.split(' ').filter(Boolean)
  if (!tokens.length) return items
  const hits: [number, CItem][] = []
  for (const it of items) {
    if (!tokens.every((t) => it.norm.includes(t))) continue
    const s = stripPrefix(it.norm)
    const score = s === q ? 0 : s.startsWith(q) ? 1 : it.norm.split(' ').some((w) => w.startsWith(tokens[0])) ? 2 : 3
    hits.push([score, it])
  }
  hits.sort((a, b) => a[0] - b[0] || b[1].added - a[1].added)
  return hits.map((h) => h[1])
}

export function sortItems(list: CItem[], sort?: string): CItem[] {
  const l = [...list]
  switch (sort) {
    case 'added':
      return l.sort((a, b) => b.added - a.added)
    case 'name':
      return l.sort((a, b) => (a.norm < b.norm ? -1 : a.norm > b.norm ? 1 : 0))
    case 'rating':
      return l.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
    case 'year':
      return l.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || b.added - a.added)
    default:
      return l
  }
}

export function toItem(i: CItem, kind: Kind, img: (u: string | null) => string | null): Item {
  return { id: i.id, kind, name: i.name, icon: img(i.icon), rating: i.rating, ext: i.ext, year: i.year, added: i.added }
}

// ---------- fichas ----------

export function movieInfo(raw: unknown, id: number, img: (u: string | null) => string | null): MovieInfo {
  const info = obj(obj(raw).info)
  const data = obj(obj(raw).movie_data)
  return {
    id,
    name: vStr(info.name) ?? vStr(data.name),
    plot: vStr(info.plot) ?? vStr(info.description),
    cover: img(firstStr(info.cover_big)) ?? img(firstStr(info.movie_image)),
    backdrop: img(firstStr(info.backdrop_path)),
    genre: vStr(info.genre),
    director: vStr(info.director),
    cast: vStr(info.cast) ?? vStr(info.actors),
    release: vStr(info.releasedate) ?? vStr(info.release_date),
    duration: vStr(info.duration),
    duration_secs: vNum(info.duration_secs),
    rating: vNum(info.rating),
    trailer: vStr(info.youtube_trailer),
    ext: vStr(data.container_extension),
  }
}

export function seriesInfo(raw: unknown, id: number, img: (u: string | null) => string | null): SeriesInfo {
  const info = obj(obj(raw).info)
  const seasons = new Map<number, SeriesInfo['seasons'][number]['episodes']>()
  const push = (key: number | null, eps: unknown) => {
    if (!Array.isArray(eps)) return
    for (const ep of eps as Raw[]) {
      const ei = obj(ep.info)
      const s = vNum(ep.season) ?? key ?? 1
      const list = seasons.get(s) ?? []
      list.push({
        id: vNum(ep.id) ?? 0,
        num: vNum(ep.episode_num),
        title: vStr(ep.title),
        ext: vStr(ep.container_extension),
        plot: vStr(ei.plot),
        image: img(firstStr(ei.movie_image)),
        duration: vStr(ei.duration),
        duration_secs: vNum(ei.duration_secs),
      })
      seasons.set(s, list)
    }
  }
  const eps = obj(raw).episodes
  if (Array.isArray(eps)) eps.forEach((e) => push(null, e))
  else for (const [k, v] of Object.entries(obj(eps))) push(vNum(k), v)

  return {
    id,
    name: vStr(info.name),
    plot: vStr(info.plot),
    cover: img(firstStr(info.cover)),
    backdrop: img(firstStr(info.backdrop_path)),
    genre: vStr(info.genre),
    director: vStr(info.director),
    cast: vStr(info.cast),
    release: vStr(info.releaseDate) ?? vStr(info.release_date),
    rating: vNum(info.rating),
    trailer: vStr(info.youtube_trailer),
    seasons: [...seasons.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([season, episodes]) => ({ season, episodes: episodes.sort((a, b) => (a.num ?? 0) - (b.num ?? 0)) })),
  }
}

function b64utf8(s: string | null): string | null {
  if (!s) return null
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))
  } catch {
    return s
  }
}

export function epg(raw: unknown): EpgEntry[] {
  const list = obj(raw).epg_listings
  if (!Array.isArray(list)) return []
  return (list as Raw[]).map((e) => ({
    title: b64utf8(vStr(e.title)),
    description: b64utf8(vStr(e.description)),
    start: vNum(e.start_timestamp),
    end: vNum(e.stop_timestamp),
  }))
}
