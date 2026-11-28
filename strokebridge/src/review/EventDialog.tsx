import { useEffect, useRef } from 'react'
import type { EventForm, ReviewCommand, ReviewEvent, ReviewState } from './types.ts'

export function EventIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v5M3 9h17M7 2v4M16 2v4M8 13h3M8 16h2" /><path d="m13 18 6-6 3 3-6 6-4 1 1-4Zm4-4 3 3" /></svg>
}
export function EventDialog({ event, form, onForm, review, eventUid, onEventUid, canCommit, canEdit, membershipChanged, movesHandwriting, busy, locked, error, pending, onRetry, onClose, onCommit, caldav = false, readOnly = false, onReviewCurrent, nextAvailable = false }: {
  event?: ReviewEvent; form: EventForm; onForm: (form: EventForm) => void; review: ReviewState; eventUid: string; onEventUid: (uid: string) => void
  canCommit: boolean; canEdit: boolean; membershipChanged: boolean; movesHandwriting: boolean; busy: boolean; locked: boolean; error: string; pending: boolean
  onRetry: () => void; onClose: () => void; onCommit: (action: ReviewCommand['action'], next?: boolean) => void
  caldav?: boolean; readOnly?: boolean; onReviewCurrent?: () => void
  nextAvailable?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    const focus = document.activeElement as HTMLElement | null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.showModal()
    dialog.querySelector<HTMLInputElement>('input[name="event-title"]')?.focus({ preventScroll: true })
    return () => { dialog.close(); document.body.style.overflow = previousOverflow; focus?.focus({ preventScroll: true }) }
  }, [])
  const dates = form.start === form.end ? form.start : `${form.start} – ${form.end}`
  const supported = !event || Boolean(event.details && event.attachable)
  return <dialog ref={ref} className="event-dialog review-editor" aria-labelledby="event-dialog-title" onCancel={e => { e.preventDefault(); if (!busy) onClose() }} onClick={e => { if (e.target === ref.current && !busy) { const bounds = ref.current!.getBoundingClientRect(); if (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom) onClose() } }}>
    <div className="event-dialog-header"><div><p className="eyebrow">Selected handwriting</p><h2 id="event-dialog-title">{event ? 'Edit event' : 'Let’s make this an event'}</h2></div><button type="button" className="dialog-close" aria-label="Close event editor" disabled={busy} onClick={onClose}>×</button></div>
    {error && <p className="error" role="alert">{error}</p>}
    {caldav && <p className={readOnly ? 'issue' : 'event-save-target'}>{readOnly ? 'You can edit this form, but changes cannot be saved in this preview.' : 'Done keeps this event as a draft. Use Publish month above the calendar when you’re ready.'}</p>}
    {event?.editConflict && <p className="issue">The source event has changed since your last edit. This form shows the source’s current details; review and save them to resolve the conflict.</p>}
    {!supported && <p className="issue">This event’s recurrence or date format cannot be edited safely here. You can still review its handwriting.</p>}
    {!review.identityReady && <p className="issue">The source page needs unique identities before it can be saved.</p>}
    {movesHandwriting && !event && <p className="issue">{caldav ? 'Publishing this month' : 'Saving'} will move this handwriting from its previous event.</p>}
    {pending && !busy && <div className="warning">This save needs confirmation. <button type="button" onClick={onRetry}>Retry save</button> {onReviewCurrent ? <><button type="button" onClick={onReviewCurrent}>Review current calendar</button><p>Reviewing stops remaining updates and keeps events already published.</p></> : <button type="button" onClick={() => window.location.reload()}>Reload saved state</button>}</div>}
    <fieldset disabled={locked || !supported}>
      <form className="event-form" aria-busy={busy} onSubmit={e => { e.preventDefault(); if (!readOnly && (event ? canEdit : canCommit)) onCommit(event ? 'update' : 'create') }}>
        <label>Title<input name="event-title" required maxLength={500} value={form.title} onChange={e => onForm({ ...form, title: e.target.value })} /></label>
        <details className="event-dates"><summary><span>{dates}</span><span className="change-dates">Change dates / time</span></summary>
          <label className="check-label"><input type="checkbox" checked={form.allDay} onChange={e => onForm({ ...form, allDay: e.target.checked, start: form.start.slice(0, 10) + (e.target.checked ? '' : 'T09:00'), end: form.end.slice(0, 10) + (e.target.checked ? '' : 'T10:00') })} /> All day</label>
          <div className="control-row"><label>Start<input required type={form.allDay ? 'date' : 'datetime-local'} value={form.start} onChange={e => onForm({ ...form, start: e.target.value })} /></label><label>{form.allDay ? 'Last day (inclusive)' : 'End'}<input required type={form.allDay ? 'date' : 'datetime-local'} value={form.end} onChange={e => onForm({ ...form, end: e.target.value })} /></label></div>
          {!form.allDay && <label>Timezone (IANA)<input required value={form.timezone} onChange={e => onForm({ ...form, timezone: e.target.value })} /></label>}
        </details>
        <label>Details<textarea maxLength={20000} value={form.description} onChange={e => onForm({ ...form, description: e.target.value })} /></label>
        <div className="dialog-actions"><button type="button" onClick={onClose}>Cancel</button>{caldav && nextAvailable && <button type="button" disabled={readOnly || (event ? !canEdit : !canCommit)} onClick={() => { if (ref.current?.querySelector<HTMLFormElement>('form')?.reportValidity()) onCommit(event ? 'update' : 'create', true) }}>Next group</button>}<button className="primary-button" type="submit" disabled={readOnly || (event ? !canEdit : !canCommit)}>{busy ? caldav ? 'Keeping draft…' : 'Saving…' : caldav ? 'Done' : event ? 'Save event' : 'Create event'}</button></div>
      </form>
    </fieldset>
    <details className="link-existing"><summary>{event ? 'Move handwriting to another event' : 'Link to an existing event instead'}</summary><fieldset disabled={locked}><div className="control-row"><label>Existing event<select value={eventUid} onChange={e => onEventUid(e.target.value)}><option value="">Choose an event</option>{review.events.map((candidate, i) => <option key={`${candidate.uid}-${i}`} value={candidate.uid} disabled={!candidate.attachable}>{candidate.title} · {candidate.start}</option>)}</select></label><button type="button" disabled={!canCommit || !eventUid || membershipChanged} onClick={() => onCommit('attach')}>{caldav ? 'Keep link in month' : 'Link group to event'}</button></div>{membershipChanged && <p>Keep the group changes before moving it to another event.</p>}</fieldset></details>
  </dialog>
}
