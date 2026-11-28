export type MembershipOperation = 'add' | 'remove'
export type SelectionTool = 'pen' | 'rectangle'

export function InkTools({ operation, tool, onOperation, onTool, onNewGroup, selectionAvailable, disabled, children, publication }: {
  operation: MembershipOperation; tool: SelectionTool; onOperation: (value: MembershipOperation) => void; onTool: (value: SelectionTool) => void
  onNewGroup: () => void; selectionAvailable: boolean; disabled: boolean
  children?: ReactNode
  publication?: { count: number; busy: boolean; disabled: boolean; retry: boolean; onPublish: () => void }
}) {
  return <div className="ink-tools" aria-label="Handwriting group tools">
    {children}
    <div className={`membership-toggle ${operation}`} role="group" aria-label="Add or remove handwriting">
      <span className="toggle-thumb" aria-hidden="true" />
      <button type="button" aria-pressed={operation === 'add'} disabled={disabled} onClick={() => onOperation('add')}><span aria-hidden="true">＋</span> Add</button>
      <button type="button" aria-pressed={operation === 'remove'} disabled={disabled} onClick={() => onOperation('remove')}><span aria-hidden="true">−</span> Remove</button>
    </div>
    <div className="selection-tools" role="group" aria-label="Selection tool" style={{ gap: 0 }}>
      <button type="button" aria-pressed={tool === 'pen'} disabled={disabled} onClick={() => onTool('pen')} title="Drag over handwriting" style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16-1 5 5-1L21 7l-4-4L4 16Zm10-10 4 4M4 16l4 4" /></svg> Pen
      </button>
      <button type="button" aria-pressed={tool === 'rectangle'} disabled={disabled} onClick={() => onTool('rectangle')} title="Draw a rectangle across handwriting" style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0 }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="1" strokeDasharray="3 3" /></svg> Select
      </button>
    </div>
    <div className="month-actions">
      <button type="button" className="new-selection-group" onClick={onNewGroup} disabled={disabled || !selectionAvailable} title="Make a new group from the highlighted handwriting">＋ New group from selection</button>
      {publication && <button type="button" className="publish-month" disabled={publication.disabled} onClick={publication.onPublish} title={publication.count ? 'Publish this month’s prepared events to CalDAV' : 'Choose Done in an event editor to prepare events for this month'}>{publication.busy ? 'Publishing…' : publication.retry ? 'Retry publish month' : 'Publish month'}{publication.count > 0 && !publication.busy && <span className="publish-count">{publication.count}</span>}</button>}
    </div>
  </div>
}
import type { ReactNode } from 'react'
