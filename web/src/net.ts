/**
 * fetch con tiempo límite. Con `bodyToo` el límite cubre también la lectura del
 * cuerpo; sin él solo la espera de la respuesta (descargas grandes).
 * (AbortSignal.timeout no existe en el navegador de las Smart TV.)
 */
export async function fetchJson<T = unknown>(url: string | URL, ms: number, bodyToo = true): Promise<{ status: number; ok: boolean; json: () => Promise<T> }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    const r = await fetch(url, { signal: ctrl.signal })
    if (!bodyToo || !r.ok) return { status: r.status, ok: r.ok, json: () => r.json() }
    const text = await r.text()
    return { status: r.status, ok: true, json: async () => JSON.parse(text) as T }
  } finally {
    clearTimeout(timer)
  }
}
