import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

export function DiagnosticsDialog({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!, focus = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => { dialog.close(); focus?.focus({ preventScroll: true }) }
  }, [])
  return <dialog ref={ref} className="diagnostics-dialog review-editor" aria-labelledby="diagnostics-title" onCancel={e => { e.preventDefault(); onClose() }}>
    <div className="event-dialog-header"><h2 id="diagnostics-title">Technical diagnostics</h2><button type="button" className="dialog-close" aria-label="Close technical diagnostics" onClick={onClose}>×</button></div>
    {children}
  </dialog>
}
