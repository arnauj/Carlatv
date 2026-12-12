// Comprobación de la VPN: por qué país sale la conexión de este dispositivo.
// Una web no puede activar una VPN: eso lo hace la app VPN del sistema.

export interface Exit {
  ip: string
  country: string
}

let last: { at: number; exit: Exit } | null = null

export async function checkExit(force = false): Promise<Exit> {
  if (!force && last && Date.now() - last.at < 5 * 60 * 1000) return last.exit
  const r = await fetch('https://api.country.is/', { cache: 'no-store' })
  if (!r.ok) throw new Error(`No se pudo comprobar (${r.status})`)
  const j = (await r.json()) as Exit
  last = { at: Date.now(), exit: j }
  return j
}

let names: Intl.DisplayNames | null = null
export function countryName(code: string): string {
  try {
    names ??= new Intl.DisplayNames(['es'], { type: 'region' })
    return names.of(code.toUpperCase()) ?? code
  } catch {
    return code
  }
}

export const flag = (code: string) =>
  code.length === 2 ? String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1a5 + c.charCodeAt(0))) : ''

/** Sin VPN: la conexión sale por el país de casa. */
export const HOME_COUNTRY = 'ES'
