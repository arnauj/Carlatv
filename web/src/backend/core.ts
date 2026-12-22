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
  /** id de TMDB (el mismo título repetido en varias secciones lo comparte) */
  tmdb: string | null
  /** géneros normalizados (ids de GENRES) */
  genres: string[]
  /** TV en vivo: días de archivo (0 = sin programas anteriores) */
  archive: number
}

/** Géneros comunes, reconocidos en varios idiomas (y en nombres de categoría). */
export const GENRES: { id: string; label: string; re: RegExp }[] = [
  { id: 'accion', label: 'Acción y aventura', re: /action|acci[oó]n|aventur|adventure|azione|abenteuer/i },
  { id: 'animacion', label: 'Animación', re: /anima|anime|zeichentrick|dibujos/i },
  { id: 'comedia', label: 'Comedia', re: /comed|kom[oö]d|com[eé]die|commedia|humor/i },
  { id: 'crimen', label: 'Crimen', re: /crime|crimen|krimi|crimin|polic[ií]a|gangster/i },
  { id: 'documental', label: 'Documental', re: /docu|dokument/i },
  { id: 'drama', label: 'Drama', re: /drama|drame|dramat/i },
  { id: 'suspense', label: 'Suspense y misterio', re: /myster|misterio|myst[eè]re|thriller|suspen/i },
  { id: 'cifi', label: 'Ciencia ficción y fantasía', re: /sci-?fi|ciencia|science|fantas|fantasy/i },
  { id: 'terror', label: 'Terror', re: /horror|terror|horreur|miedo/i },
  { id: 'romance', label: 'Romance', re: /roman(ce|tic|ti[ck])|rom[aá]nti/i },
  { id: 'familia', label: 'Infantil y familia', re: /family|famil|kids|infantil|ni[nñ]os|enfant|kinder/i },
  { id: 'belico', label: 'Bélico y política', re: /\bwar\b|b[eé]lic|guerra|politic|krieg/i },
  { id: 'historia', label: 'Historia', re: /histor/i },
  { id: 'western', label: 'Western', re: /western|oeste/i },
  { id: 'musica', label: 'Música', re: /music|m[uú]sic|musik|concierto/i },
  { id: 'reality', label: 'Reality', re: /reality|telerrealidad/i },
  { id: 'navidad', label: 'Navidad', re: /navidad|christmas|weihnacht|no[eë]l/i },
]

export function genresOf(text: string | null | undefined): string[] {
  if (!text) return []
  return GENRES.filter((g) => g.re.test(text)).map((g) => g.id)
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
      tmdb: (() => {
        const t = vStr(r.tmdb) ?? vStr(r.tmdb_id)
        return t && t !== '0' ? t : null
      })(),
      genres: genresOf(vStr(r.genre)),
      archive: vNum(r.tv_archive) === 1 ? (vNum(r.tv_archive_duration) ?? 1) : 0,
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
  // las películas no traen género: lo sacamos de categorías como "ES - PELÍCULAS TERROR"
  if (kind !== 'live') {
    const catGenres = new Map<string, string[]>()
    for (const c of categories) {
      const g = genresOf(c.name.replace(/^[^-]*-\s*/, '')) // sin el prefijo de idioma
      if (g.length) catGenres.set(c.id, g)
    }
    if (catGenres.size)
      for (const it of items)
        for (const c of it.cats) for (const g of catGenres.get(c) ?? []) if (!it.genres.includes(g)) it.genres.push(g)
  }
  return { kind, categories, items }
}

export interface Facets {
  /** géneros elegidos (vale cualquiera de ellos) */
  genres?: string[]
  /** tramos de nota (ver ratingBand), cualquiera de ellos */
  ratings?: number[]
  /** años exactos, cualquiera de ellos */
  years?: number[]
}

/** 0 = menos de 5; 5…8 = de N a N+1; 9 = 9 o más */
export function ratingBand(r: number): number {
  return r < 5 ? 0 : Math.min(9, Math.floor(r))
}

export function filterItems(cat: Catalog, category?: string | null, lang?: string | null, f: Facets = {}): CItem[] {
  let langIds: Set<string> | null = null
  if (lang && !category) langIds = new Set(cat.categories.filter((c) => matchesLang(c.name, lang)).map((c) => c.id))
  const gs = f.genres?.length ? f.genres : null
  const rs = f.ratings?.length ? f.ratings : null
  const ys = f.years?.length ? f.years : null
  return cat.items.filter(
    (i) =>
      (!category || i.cats.includes(category)) &&
      (!langIds || i.cats.some((c) => langIds!.has(c))) &&
      (!gs || i.genres.some((g) => gs.includes(g))) &&
      (!rs || (i.rating !== null && rs.includes(ratingBand(i.rating)))) &&
      (!ys || (i.year !== null && ys.includes(i.year))),
  )
}

/** Títulos en cada tramo de nota. */
export function ratingCounts(list: CItem[]): { band: number; count: number }[] {
  const n = new Map<number, number>()
  for (const it of list) if (it.rating !== null) n.set(ratingBand(it.rating), (n.get(ratingBand(it.rating)) ?? 0) + 1)
  return [9, 8, 7, 6, 5, 0].filter((b) => n.get(b)).map((band) => ({ band, count: n.get(band)! }))
}

/** Años presentes (con cuántos títulos), del más reciente al más antiguo. */
export function yearCounts(list: CItem[]): { year: number; count: number }[] {
  const n = new Map<number, number>()
  for (const it of list) if (it.year) n.set(it.year, (n.get(it.year) ?? 0) + 1)
  return [...n].sort((a, b) => b[0] - a[0]).map(([year, count]) => ({ year, count }))
}

/** Géneros presentes (con cuántos títulos) para lo que se está viendo. */
export function genreCounts(list: CItem[]): { id: string; label: string; count: number }[] {
  const n = new Map<string, number>()
  for (const it of list) for (const g of it.genres) n.set(g, (n.get(g) ?? 0) + 1)
  return GENRES.filter((g) => n.get(g.id)).map((g) => ({ id: g.id, label: g.label, count: n.get(g.id)! }))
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
      return l.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || b.added - a.added)
    case 'rating_asc':
      // sin nota, al final
      return l.sort((a, b) => (a.rating ?? 99) - (b.rating ?? 99) || b.added - a.added)
    case 'year':
      return l.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || b.added - a.added)
    case 'year_asc':
      return l.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || b.added - a.added)
    default:
      return l
  }
}

export function toItem(i: CItem, kind: Kind, img: (u: string | null) => string | null): Item {
  const it: Item = { id: i.id, kind, name: i.name, icon: img(i.icon), rating: i.rating, ext: i.ext, year: i.year, added: i.added }
  if (i.archive) it.archive = i.archive
  return it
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
    archive: vNum(e.has_archive) === 1 || undefined,
  }))
}

// ---------- Inicio: estrenos por plataforma y top 10 ----------

export interface HomeRow {
  key: string
  title: string
  /** carrusel numerado (top 10) */
  ranked?: boolean
  items: Item[]
}

const PLATFORMS: { key: string; name: string; re: RegExp }[] = [
  { key: 'netflix', name: 'Netflix', re: /netflix/i },
  { key: 'prime', name: 'Prime Video', re: /\bprime\b|amazon/i },
  { key: 'disney', name: 'Disney+', re: /disney/i },
  { key: 'hbo', name: 'HBO Max', re: /\bhbo\b/i },
  { key: 'apple', name: 'Apple TV+', re: /apple/i },
  { key: 'movistar', name: 'Movistar+', re: /movistar/i },
  { key: 'skyshowtime', name: 'SkyShowtime', re: /sky ?showtime/i },
]
/** secciones que no son estrenos "normales" */
const SIDE = /kids|infantil|docu|podcast|stand.?up|music|wwe|adult|reality|asia|anim|produktion|concierto|teatro|deport|sport|xxx|navidad/i

/** De entre las copias de un título, la "normal" (sin 4K, Dolby…) es la más ligera. */
const plainScore = (name: string) => (/^[^-]*(4k|hdr|dv|do|uhd|3840)[^-]* - /i.test(name) ? 1 : 0)

function dedupe(list: CItem[]): CItem[] {
  const best = new Map<string, CItem>()
  const order: string[] = []
  for (const it of list) {
    const k = it.tmdb ?? it.norm
    const cur = best.get(k)
    if (!cur) {
      best.set(k, it)
      order.push(k)
    } else if (plainScore(it.name) < plainScore(cur.name)) best.set(k, it)
  }
  return order.map((k) => best.get(k)!)
}

function platformCats(cat: Catalog, re: RegExp, lang?: string | null): Set<string> {
  const cands = cat.categories.filter((c) => re.test(c.name) && !SIDE.test(c.name))
  const pick = lang
    ? cands.filter((c) => matchesLang(c.name, lang))
    : cands.filter((c) => re.test(c.name.trim().split(/\s+/)[0])) // "NETFLIX MOVIES": la general
  return new Set(pick.map((c) => c.id))
}

function topOf(cat: Catalog, kind: Kind, lang: string | null | undefined, img: (u: string | null) => string | null): Item[] {
  // popularidad aproximada: en cuántas secciones aparece el mismo título
  const copies = new Map<string, number>()
  for (const it of cat.items) if (it.tmdb) copies.set(it.tmdb, (copies.get(it.tmdb) ?? 0) + 1)
  const side = new Set(cat.categories.filter((c) => SIDE.test(c.name)).map((c) => c.id))
  const year = new Date().getFullYear()
  const cands = filterItems(cat, null, lang).filter(
    (it) =>
      it.tmdb &&
      it.rating !== null &&
      it.rating >= 5.5 &&
      it.year !== null &&
      it.year >= year - 1 &&
      it.year <= year &&
      !it.cats.every((c) => side.has(c)),
  )
  // la nota sin número de votos engaña (un 10 suele ser de pocos votos): la limitamos
  // y lo recién añadido (o con episodios nuevos) pesa más, para que el top se renueve
  const now = Date.now() / 1000
  const recency = (it: CItem) => 0.25 + 0.75 * Math.exp(-Math.max(0, now - it.added) / (30 * 86400))
  const score = (it: CItem) => Math.min(it.rating!, 8.5) * Math.log(1 + (copies.get(it.tmdb!) ?? 1)) * recency(it)
  return dedupe(cands.sort((a, b) => score(b) - score(a)))
    .slice(0, 10)
    .map((i) => toItem(i, kind, img))
}

export function homeRows(movies: Catalog, series: Catalog, lang: string | null | undefined, img: (u: string | null) => string | null): HomeRow[] {
  const rows: HomeRow[] = []
  const tm = topOf(movies, 'movie', lang, img)
  const ts = topOf(series, 'series', lang, img)
  if (tm.length >= 5) rows.push({ key: 'top-movies', title: 'Top 10 películas', ranked: true, items: tm })
  if (ts.length >= 5) rows.push({ key: 'top-series', title: 'Top 10 series', ranked: true, items: ts })
  for (const p of PLATFORMS) {
    const mc = platformCats(movies, p.re, lang)
    const sc = platformCats(series, p.re, lang)
    const pick = (cat: Catalog, ids: Set<string>, kind: Kind) =>
      dedupe(cat.items.filter((i) => i.cats.some((c) => ids.has(c))).sort((a, b) => b.added - a.added))
        .slice(0, 20)
        .map((i) => toItem(i, kind, img))
    // series y películas alternadas, para que se vean las dos
    const pm = pick(movies, mc, 'movie')
    const ps = pick(series, sc, 'series')
    const items: Item[] = []
    for (let i = 0; items.length < 20 && (i < pm.length || i < ps.length); i++) {
      if (i < ps.length) items.push(ps[i])
      if (i < pm.length && items.length < 20) items.push(pm[i])
    }
    if (items.length >= 4) rows.push({ key: p.key, title: `Novedades en ${p.name}`, items })
  }
  return rows
}

// ---------- «Más como esta» ----------

/** Títulos con géneros en común y años cercanos, de mejor a peor nota. */
export function similarItems(cat: Catalog, id: number, genres: string[], year: number | null, lang?: string | null): CItem[] {
  const self = cat.items.find((i) => i.id === id)
  const gs = new Set([...genres, ...(self?.genres ?? [])])
  const y = year ?? self?.year ?? null
  const tmdb = self?.tmdb
  const base = self ? normalize(self.name.replace(/\(.*$/, '')) : ''
  const seen = new Set<string>()
  const scored: { it: CItem; score: number }[] = []
  for (const it of filterItems(cat, null, lang)) {
    if (it.id === id || (tmdb && it.tmdb === tmdb)) continue
    const shared = it.genres.filter((g) => gs.has(g)).length
    if (gs.size && !shared) continue
    // el mismo título en otra sección (4K, VOSE…) no cuenta
    const key = it.tmdb ?? normalize(it.name.replace(/\(.*$/, ''))
    if (seen.has(key) || (base && key === base)) continue
    seen.add(key)
    const dy = y && it.year ? Math.abs(y - it.year) : 8
    const score = shared * 3 - Math.min(dy, 10) * 0.6 + (it.rating ?? 5) * 0.5
    scored.push({ it, score })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 20).map((s) => s.it)
}

/** "4K-ES-HDR - Spider-Man (2026)" → "spider man" */
const bareTitle = (name: string) =>
  normalize(name.replace(/^[A-Z0-9]{1,4}(?:[-|][A-Z0-9]{1,4}){0,3}\s*[-|:]\s+/, '').replace(/\((19|20)\d{2}\).*$/, ''))

/** El mismo título en otras secciones (otra calidad, otro audio…). */
export function versionsOf(cat: Catalog, id: number): CItem[] {
  const self = cat.items.find((i) => i.id === id)
  if (!self) return []
  const t = bareTitle(self.name)
  return cat.items
    .filter((i) => i.id !== id && ((self.tmdb && i.tmdb === self.tmdb) || (bareTitle(i.name) === t && (!self.year || !i.year || i.year === self.year))))
    .slice(0, 8)
}
