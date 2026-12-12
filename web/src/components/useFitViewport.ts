import { useEffect, type RefObject } from 'react'

/**
 * Ajusta un elemento fijo a la zona visible de verdad (visualViewport): en el
 * iPhone, con el teclado abierto o en la app instalada, «inset: 0» no siempre
 * coincide con lo que se ve y la parte de abajo queda tapada.
 */
export function useFitViewport(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const vv = window.visualViewport
    const el = ref.current
    if (!vv || !el) return
    const fit = () => {
      el.style.top = `${vv.offsetTop}px`
      el.style.height = `${vv.height}px`
      el.style.bottom = 'auto'
    }
    fit()
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    return () => {
      vv.removeEventListener('resize', fit)
      vv.removeEventListener('scroll', fit)
    }
  }, [ref])
}
