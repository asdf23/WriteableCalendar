import { useRef } from 'react'
import { GroupingControl } from './GroupingControl.tsx'
import type { GroupingControlProps } from './GroupingControl.tsx'

export function WorkspaceMenu({ month, monthLabel, months, locked, diagnosticsAvailable, needsReview, onDiagnostics, remote = false, readOnly = false, nextMonth, onDiscardDrafts, grouping }: {
  month: string; monthLabel: string; months: { month: string; label: string }[]; locked: boolean
  diagnosticsAvailable: boolean; needsReview: boolean; onDiagnostics: () => void
  remote?: boolean; readOnly?: boolean; nextMonth?: string
  onDiscardDrafts?: () => void
  grouping?: GroupingControlProps
}) {
  const menu = useRef<HTMLDivElement>(null)
  return <>
    <button type="button" className="workspace-menu-button" popoverTarget="workspace-menu" aria-label="Open workspace menu" title="Month, download and diagnostics"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg></button>
    <span className="workspace-month">{monthLabel}</span>
    <div id="workspace-menu" ref={menu} popover="auto" className="workspace-menu">
      <div className="menu-heading"><strong>StrokeBridge</strong><button type="button" popoverTarget="workspace-menu" popoverTargetAction="hide" aria-label="Close workspace menu">×</button></div>
      <span className="local-badge"><i /> {remote ? readOnly ? 'CalDAV preview · read only' : 'CalDAV · saves to server' : 'Local · source ink read only'}</span>
      <form method="get" className="month-form"><label htmlFor="menu-month">Month page</label><div><input type="month" id="menu-month" name="d" defaultValue={month} required /><button type="submit" disabled={locked}>Open</button></div></form>
      <nav className="menu-months" aria-label="Available handwriting pages">{months.toSorted((a, b) => a.month.localeCompare(b.month)).map(m => <a key={m.month} href={`/?d=${m.month}`} aria-current={m.month === month ? 'page' : undefined}>{m.label}</a>)}</nav>
      {grouping && <GroupingControl {...grouping} />}
      {nextMonth && <a className="menu-action" href={`/?d=${nextMonth}`}>Next month needing review</a>}
      {!remote && <a className="menu-action" href="/api/export">Download combined ICS</a>}
      <button className="menu-action" type="button" disabled={locked} onClick={() => window.location.reload()}>{remote ? 'Reload calendar' : 'Reload source & reset drafts'}</button>
      {onDiscardDrafts && <button className="menu-action" type="button" disabled={locked} onClick={() => { menu.current?.hidePopover(); onDiscardDrafts() }}>Discard month drafts</button>}
      <button className="menu-action" type="button" disabled={!diagnosticsAvailable || locked} onClick={() => { menu.current?.hidePopover(); onDiagnostics() }}>Technical diagnostics{needsReview ? ' · needs review' : ''}</button>
      <p>Choose a group, then use Add or Remove on the calendar. Orange handwriting belongs to the selected group.</p><p>{remote ? readOnly ? 'Existing confirmations are read from CalDAV. Publishing events is not available in this preview. Unsaved group edits reset on reload.' : 'Done keeps an event as a draft. Publish month sends the prepared changes to CalDAV. Kept drafts survive reload; unkept group edits reset. Your original handwriting stays unchanged.' : 'Confirmed links survive reload. Unsaved edits reset. Your original handwriting stays unchanged.'}</p>
    </div>
  </>
}
