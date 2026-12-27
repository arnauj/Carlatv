import { Component, type ReactNode } from 'react'
import { logCut } from '../playlog'

/** Si algo falla al pintar, se ofrece una salida en vez de una pantalla en blanco. */
export class ErrorBoundary extends Component<{ children: ReactNode; onClose?: () => void }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(e: unknown) {
    console.error(e)
    if (this.props.onClose) logCut('Reproductor', 0, `Fallo de la app: ${(e as Error)?.message ?? e}`)
  }

  render() {
    if (!this.state.failed) return this.props.children
    const { onClose } = this.props
    return (
      <div className={onClose ? 'player' : 'splash'}>
        <div className="error-box" role="alert">
          <p>Algo ha fallado. Tus listas y ajustes están a salvo.</p>
          <div className="row-buttons">
            {onClose && (
              <button className="btn" onClick={onClose}>
                Volver
              </button>
            )}
            <button className="btn primary" onClick={() => location.reload()}>
              Recargar la app
            </button>
          </div>
        </div>
      </div>
    )
  }
}
