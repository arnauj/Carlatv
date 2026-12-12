// Fotos del reparto desde Wikipedia (una sola consulta por ficha, con caché).
const KEY = 'carlatv:people'
type Cache = Record<string, string | 0>
let cache: Cache | null = null
const load = (): Cache => {
  if (cache) return cache
  try {
    cache = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Cache
  } catch {
    cache = {}
  }
  return cache
}
const save = () => {
  try {
    const e = Object.entries(load())
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(e.slice(-600))))
  } catch {
    /* lleno */
  }
}

const PERSON = /act(or|riz|ress)|intérprete|cantante|singer|comedian|humorista|presentador|presenter|model|director|cineasta|filmmaker|músic|musician|rapper|dobla|voice|writer|escritor|deportista|player/i

async function lookup(wiki: string, names: string[]): Promise<Record<string, string | 0>> {
  const u = new URL(`https://${wiki}.wikipedia.org/w/api.php`)
  u.search = new URLSearchParams({
    action: 'query',
    titles: names.join('|'),
    prop: 'pageimages|description',
    piprop: 'thumbnail',
    pithumbsize: '200',
    redirects: '1',
    format: 'json',
    formatversion: '2',
    origin: '*',
  }).toString()
  const r = await fetch(u)
  if (!r.ok) throw new Error(String(r.status))
  const d = (await r.json()) as {
    query?: {
      normalized?: { from: string; to: string }[]
      redirects?: { from: string; to: string }[]
      pages?: { title: string; missing?: boolean; description?: string; thumbnail?: { source: string } }[]
    }
  }
  const q = d.query ?? {}
  const back = new Map<string, string>()
  for (const n of names) back.set(n, n)
  for (const m of [...(q.normalized ?? []), ...(q.redirects ?? [])])
    for (const [orig, cur] of back) if (cur === m.from) back.set(orig, m.to)
  const out: Record<string, string | 0> = {}
  for (const [orig, title] of back) {
    const p = q.pages?.find((x) => x.title === title)
    out[orig] = p && !p.missing && p.thumbnail && PERSON.test(p.description ?? '') ? p.thumbnail.source : 0
  }
  return out
}

/** Foto de cada nombre ('' si no la hay). */
export async function castPhotos(names: string[]): Promise<Record<string, string>> {
  const c = load()
  const todo = names.filter((n) => !(n in c))
  if (todo.length) {
    try {
      const es = await lookup('es', todo)
      const miss = todo.filter((n) => !es[n])
      const en = miss.length ? await lookup('en', miss).catch(() => ({}) as Record<string, string | 0>) : {}
      for (const n of todo) c[n] = es[n] || en[n] || 0
      save()
    } catch {
      /* sin conexión o límite: sin fotos esta vez */
    }
  }
  return Object.fromEntries(names.map((n) => [n, c[n] || '']))
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
}

/** "Tom Hanks, Robin Wright / Gary Sinise" → nombres */
export function splitCast(cast: string | null | undefined, max = 12): string[] {
  if (!cast) return []
  return [...new Set(cast.split(/\s*[,;/|]\s*|\s+y\s+|\s+and\s+/).map((s) => s.trim()).filter((s) => s.length > 2 && s.length < 50))].slice(0, max)
}

/** id de YouTube a partir de lo que dé el proveedor (id suelto o URL). */
export function youtubeId(t: string | null | undefined): string | null {
  if (!t) return null
  const s = t.trim()
  if (/^[\w-]{11}$/.test(s)) return s
  const m = s.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([\w-]{11})/)
  return m ? m[1] : null
}
