import { useEffect, useRef } from 'react'

/**
 * Comportamiento común de las hojas y menús: Escape los cierra, también al
 * cambiar de pantalla (botón atrás), y al cerrar el foco vuelve a su sitio.
 */
export function useSheet(onClose: () => void) {
  const close = useRef(onClose)
  useEffect(() => {
    close.current = onClose
  })
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close.current()
    const onHash = () => close.current()
    window.addEventListener('keydown', onKey)
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('hashchange', onHash)
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
}
