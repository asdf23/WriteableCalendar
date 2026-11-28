import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { validMonth } from './analysis/calendar.ts'
import type { Analysis, DateSuggestion, MonthResponse, Proposal, WorkspaceResponse } from './analysis/types.ts'
import { DEFAULT_TEMPORAL_GAP_MS, validTemporalGap } from './analysis/settings.ts'
import './App.css'
import { editMembership, eventForGroup, groupFromSelection, membershipChanged, reconcileMembershipEdit, reconcileProposals, reviewGroups, sortReviewGroups } from './review/groups.ts'
import { WorkspaceMenu } from './review/WorkspaceMenu.tsx'
import { DiagnosticsDialog } from './review/DiagnosticsDialog.tsx'
import { EventDialog, EventIcon } from './review/EventDialog.tsx'
import { InkTools } from './review/InkTools.tsx'
import type { MembershipOperation, SelectionTool } from './review/InkTools.tsx'
import { MonthCanvas } from './review/MonthCanvas.tsx'
import { groupColor as color } from './review/colors.ts'
import type { ReviewGroup } from './review/groups.ts'
import type { EventForm, ReviewCommand, ReviewState } from './review/types.ts'

const labelMonth = (month: string) => new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-01T00:00:00Z`))
const labelDate = (date: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`))
function dateLabel(group: { suggestion: DateSuggestion }) {
  const { dates, kind } = group.suggestion
  if (!dates.length) return 'Date unclear'
  if (kind === 'range') return `${labelDate(dates[0])} – ${labelDate(dates.at(-1)!)}`
  return dates.map(labelDate).join(' / ')
}
const rangeLabel = (ranges: [number, number][]) => ranges.map(([a, b]) => a === b ? `${a}` : `${a}–${b}`).join(', ')
const duration = (ms: number | null) => ms === null ? 'Unavailable' : ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60000).toFixed(1)} min`
function Diagnostics({ group, data }: { group: Proposal; data: MonthResponse }) {
  const { suggestion } = group
  return <section className="diagnostics" aria-label="Selected group diagnostics">
    <div className="section-heading"><div><p className="eyebrow">Selected proposal</p><h2>{dateLabel(group)}</h2></div><span className={`confidence ${suggestion.confidence}`}>{suggestion.confidence} geometric confidence</span></div>
    {suggestion.kind === 'range' && <p className="range-note">{suggestion.dates.length} days · both endpoints included</p>}
    <div className="metrics"><div><span>Chronological strokes</span><strong>{rangeLabel(group.ranges)}</strong></div><div><span>Temporal sessions</span><strong>{group.sessions}</strong></div><div><span>Largest internal pause</span><strong>{duration(group.maxGapMs)}</strong></div><div><span>Drawing duration</span><strong>{duration(group.endTime !== null && group.startTime !== null ? group.endTime - group.startTime : null)}</strong></div></div>
    <h3>Why this group</h3><ul>{group.reasons.length ? group.reasons.map(r => <li key={r}>{r}</li>) : <li>Isolated stroke; no spatial connection passed the thresholds.</li>}</ul>
    {group.spatialFragments.length > 1 && <p>Spatial fragments before week-wrap: {group.spatialFragments.map(rangeLabel).join(' + ')}.</p>}
    <h3>Why these dates</h3><ul>{suggestion.reasons.map(r => <li key={r}>{r}</li>)}</ul>
    <details><summary>Cell evidence · {suggestion.evidence.length} cells</summary><div className="table-scroll"><table><thead><tr><th>Date</th><th>Ink length</th><th>Envelope coverage</th></tr></thead><tbody>{suggestion.evidence.map(e => <tr key={e.date}><td>{e.date}</td><td>{(e.inkFraction * 100).toFixed(1)}%</td><td>{(e.enclosure * 100).toFixed(1)}%</td></tr>)}</tbody></table></div></details>
    <details><summary>Spatial links · {group.links.length} connections</summary><div className="table-scroll"><table><thead><tr><th>Strokes</th><th>Time gap</th><th>Distance¹</th><th>Reason</th></tr></thead><tbody>{group.links.map((l, i) => <tr key={i}><td>{l.from} → {l.to}</td><td>{duration(l.gapMs)}</td><td>{l.distanceCells.toFixed(3)}</td><td>{l.reason}</td></tr>)}</tbody></table></div><p>¹ Cell units. Proximity links use resampled paths; week-wrap links use bounding-box distance.</p></details>
    <details><summary>Source stroke IDs & timestamps</summary><div className="table-scroll"><table><thead><tr><th>Time index</th><th>Source index</th><th>Stable ID</th><th>Start (UTC)</th><th>Gap from previous</th></tr></thead><tbody>{group.indices.map((index, i) => {
      const s = data.page.strokes[data.analysis.order[index - 1]]
      const previous = i ? data.page.strokes[data.analysis.order[group.indices[i - 1] - 1]] : null
      const time = s.points[0].time
      return <tr key={index}><td>{index}</td><td>{s.sourceIndex + 1}</td><td><code>{s.id ?? 'MISSING'}</code></td><td>{time > 0 && Number.isFinite(new Date(time).getTime()) ? new Date(time).toISOString() : 'Unavailable'}</td><td>{previous ? duration(Math.max(0, time - previous.points.at(-1)!.time)) : '—'}</td></tr>
    })}</tbody></table></div></details>
  </section>
}
function App() {
  const [defaultMonth] = useState(() => {
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  })
  const [request] = useState(() => { const params = new URLSearchParams(window.location.search); return { month: params.get('d'), gap: params.get('gap') } })
  const requestedMonth = request.month
  const [data, setData] = useState<MonthResponse | null>(null)
  const [workspace, setWorkspace] = useState<WorkspaceResponse | null>(null)
  const savedGroups = useMemo(() => data ? reviewGroups(data) : [], [data])
  const month = data?.page.month ?? requestedMonth ?? defaultMonth
  const remote = workspace?.source.kind === 'caldav'
  const readOnly = Boolean(workspace?.source.readOnly)
  const [groups, setGroups] = useState<ReviewGroup[]>([])
  const orderedGroups = sortReviewGroups(groups, data?.review.events ?? [])
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [operation, setOperation] = useState<MembershipOperation>('add')
  const [tool, setTool] = useState<SelectionTool>('pen')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [overlays, setOverlays] = useState(true)
  const [eventUid, setEventUid] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<ReviewCommand | null>(null)
  const [pendingMonth, setPendingMonth] = useState<string | null>(null)
  const [gapMs, setGapMs] = useState(DEFAULT_TEMPORAL_GAP_MS)
  const [groupingBusy, setGroupingBusy] = useState(false)
  const [groupingError, setGroupingError] = useState('')
  const groupingRequest = useRef<{ timer?: number; controller?: AbortController; token: number }>({ token: 0 })
  const [form, setForm] = useState<EventForm>({ title: '', allDay: true, start: `${month}-01`, end: `${month}-01`, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, description: '' })
  const install = (body: MonthResponse) => {
    window.clearTimeout(groupingRequest.current.timer); groupingRequest.current.controller?.abort(); groupingRequest.current.token++
    setGroupingBusy(false)
    setData(body); setGroups(reviewGroups(body)); setSelected(null); setDialogOpen(false)
    setGapMs(body.analysis.thresholds.temporalGapMs); setGroupingError('')
    const publication = body.review.pendingPublication?.month === body.page.month ? body.review.pendingPublication : undefined
    setPending(publication && !publication.batch ? publication.command : null)
    setPendingMonth(publication?.batch ? publication.command.requestId : null)
  }
  useEffect(() => {
    if (requestedMonth !== null && !validMonth(requestedMonth)) return
    const controller = new AbortController()
    const query = new URLSearchParams({ current: defaultMonth })
    if (requestedMonth !== null) query.set('d', requestedMonth)
    if (request.gap !== null) query.set('gap', request.gap)
    fetch(`/api/workspace?${query}`, { signal: controller.signal }).then(async response => {
      const body = await response.json() as WorkspaceResponse & { error?: string }
      if (!response.ok) throw new Error(body.error || 'Unable to load the month.')
      if (controller.signal.aborted) return
      setWorkspace(body)
      if (body.month) install(body.month)
    }).catch(e => { if (!controller.signal.aborted) setLoadError(e instanceof Error ? e.message : 'Unable to load the calendar.') })
    return () => controller.abort()
  }, [requestedMonth, defaultMonth, request, loadAttempt])
  useEffect(() => () => { window.clearTimeout(groupingRequest.current.timer); groupingRequest.current.controller?.abort(); groupingRequest.current.token++ }, [])
  const active = groups.find(g => g.id === selected)
  const selection = active?.sourceIndices ?? []
  const activeEvent = active && data ? eventForGroup(active, data) : undefined
  const diagnostic = data?.analysis.groups.find(g => g.id === selected)
  const selectedLinks = data?.review.associations.filter(a => selection.some(i => data.page.strokes[i].id === a.strokeId)) ?? []
  const stableMembership = data && selection.every(i => {
    const s = data.page.strokes[i]
    return s.id && data.page.strokes.filter(other => other.id === s.id).length === 1
  })
  const workflowLocked = busy || Boolean(pending) || Boolean(pendingMonth) || Boolean(data?.review.pendingPublication)
  const locked = workflowLocked || groupingBusy
  const canCommit = Boolean(!readOnly && data?.review.identityReady && stableMembership && selection.length && !locked)
  const changed = Boolean(active && data && membershipChanged(active, data, savedGroups))
  const canSave = Boolean(!readOnly && active?.eventUid && changed && stableMembership && data?.review.identityReady && !locked)
  function choose(group: ReviewGroup) {
    setSelected(group.id)
    const dates = group.suggestion.dates
    if (dates.length && group.status !== 'confirmed') setForm(previous => ({ ...previous, start: dates[0], end: group.suggestion.kind === 'range' ? dates.at(-1)! : dates[0], allDay: true }))
    setEventUid(group.eventUid ?? '')
  }
  function applyGesture(hits: number[]) {
    if (!data || !active || locked) return
    const updated = editMembership(groups, active.id, hits, operation, data)
    if (updated === groups) return
    setGroups(updated); setError(''); setNotice('')
    if (active.status !== 'confirmed' && !active.sourceIndices.length) {
      const populated = updated.find(g => g.id === active.id)
      if (populated) choose(populated)
    }
  }
  function newGroup() {
    if (!data || locked || !selection.length) return
    const id = `draft-${crypto.randomUUID()}`
    const updated = groupFromSelection(groups, selection, data, id)
    setGroups(updated)
    const group = updated.find(g => g.id === id)
    if (group) choose(group)
    setNotice('')
  }
  function openEvent(group: ReviewGroup, current = data) {
    if (!current || locked) return
    choose(group)
    const existing = eventForGroup(group, current)
    const dates = group.suggestion.dates
    setForm(existing?.details ? { ...existing.details } : { title: existing?.title ?? '', allDay: true, start: dates[0] ?? `${month}-01`, end: group.suggestion.kind === 'range' ? dates.at(-1)! : dates[0] ?? `${month}-01`, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, description: '' })
    setEventUid(existing?.uid ?? '')
    setError(''); setDialogOpen(true)
  }
  function adjustGrouping(nextGap: number) {
    if (!data || workflowLocked || !validTemporalGap(nextGap)) return
    const request = groupingRequest.current, token = ++request.token
    window.clearTimeout(request.timer); request.controller?.abort()
    setGapMs(nextGap); setGroupingError(''); setNotice('')
    if (nextGap === data.analysis.thresholds.temporalGapMs) { setGroupingBusy(false); return }
    const previousSelection = new Set(selection)
    setGroupingBusy(true)
    request.timer = window.setTimeout(async () => {
      const controller = new AbortController(); request.controller = controller
      try {
        const response = await fetch(`/api/grouping?d=${data.page.month}`, { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceSha256: data.sourceSha256, temporalGapMs: nextGap }) })
        const body = await response.json()
        if (!response.ok) throw new Error(body.error || 'Cannot update the grouping suggestions.')
        if (request.token !== token || controller.signal.aborted) return
        const updated = { ...data, analysis: body as Analysis }, next = reconcileProposals(groups, updated)
        const retained = next.find(group => group.id === selected)
        const closest = retained ?? next.reduce<ReviewGroup | undefined>((best, group) => {
          const overlap = group.sourceIndices.filter(index => previousSelection.has(index)).length
          const bestOverlap = best?.sourceIndices.filter(index => previousSelection.has(index)).length ?? 0
          return overlap > bestOverlap ? group : best
        }, undefined)
        setData(updated); setGroups(next); setSelected(closest?.id ?? null)
        setWorkspace(previous => previous ? { ...previous, month: updated } : previous)
        const url = new URL(window.location.href)
        url.searchParams.set('d', data.page.month)
        if (nextGap === DEFAULT_TEMPORAL_GAP_MS) url.searchParams.delete('gap'); else url.searchParams.set('gap', String(nextGap))
        window.history.replaceState(null, '', url)
      } catch (error) {
        if (request.token !== token || controller.signal.aborted) return
        setGapMs(data.analysis.thresholds.temporalGapMs); setGroupingError((error as Error).message)
      } finally { if (request.token === token) setGroupingBusy(false) }
    }, 300)
  }
  async function commit(action: ReviewCommand['action'], retry?: ReviewCommand, ids?: string[], nextGroup = false) {
    if (!data || busy || readOnly) return
    const command: ReviewCommand = retry ?? { requestId: crypto.randomUUID(), revision: data.review.revision, sourceSha256: data.sourceSha256,
      strokeIds: ids ?? selection.map(i => data.page.strokes[i].id!), action,
      ...(action === 'update' ? { event: form, eventUid: activeEvent?.uid, preserveOtherStrokes: !active?.eventUid } : action === 'create' ? { event: form, ...(selectedLinks.length ? { reassignFrom: selectedLinks.map(a => ({ strokeId: a.strokeId, eventUid: a.eventUid })) } : {}) } : action === 'replace' ? { eventUid: active?.eventUid } : action === 'attach' ? { eventUid } : {}) }
    setBusy(true); setError(''); setNotice(''); setPending(command)
    try {
      const legacyRetry = remote && Boolean(retry && data.review.pendingPublication && !data.review.pendingPublication.batch)
      const response = await fetch(`${remote && !legacyRetry ? '/api/drafts' : '/api/review'}?d=${month}${legacyRetry ? `&current=${defaultMonth}&gap=${data.analysis.thresholds.temporalGapMs}` : ''}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) })
      const body = await response.json()
      if (!response.ok) {
        setPending(body.pendingPublication?.month === month ? body.pendingPublication.command : null)
        if (remote) setData(previous => previous ? { ...previous, review: { ...previous.review, pendingPublication: body.pendingPublication } } : previous)
        throw new Error(body.error || 'Save failed.')
      }
      const review = legacyRetry ? (body as MonthResponse).review : body as ReviewState
      const confirmed = new Set(review.associations.filter(a => a.status === 'present').map(a => a.strokeId))
      const months = data.months.map(m => m.month !== month ? m : { ...m, pendingCount: data.page.strokes.filter(s => s.tool !== 'eraser' && (!s.id || !confirmed.has(s.id))).length, issueCount: review.associations.filter(a => a.status !== 'present').length, draftCount: review.monthDraft?.eventCount ?? 0 })
      const updated = legacyRetry ? body as MonthResponse : { ...data, review, months }
      setWorkspace(previous => previous ? { ...previous, month: updated, months: updated.months } : previous)
      const touchedIds = [...command.strokeIds, ...(['replace', 'update'].includes(command.action) ? data.review.associations.filter(a => a.eventUid === command.eventUid).map(a => a.strokeId) : [])]
      const sameStrokes = data.page.strokes === updated.page.strokes || data.sourceSha256 === updated.sourceSha256
      const next = sameStrokes ? reconcileMembershipEdit(groups, updated, touchedIds) : reviewGroups(updated)
      const savedEventUid = command.eventUid ?? updated.review.associations.find(a => command.strokeIds.includes(a.strokeId))?.eventUid
      setGroups(next); setData(updated); setDialogOpen(false); setSelected(next.find(g => g.eventUid === savedEventUid)?.id ?? null); setPending(null)
      const following = nextGroup ? sortReviewGroups(next, updated.review.events).find(group => !group.eventUid && group.sourceIndices.length) : undefined
      if (following) openEvent(following, updated)
      setNotice(remote && !legacyRetry ? nextGroup ? '' : 'Draft kept. Use Publish month when you’re ready.' : remote ? 'Published to CalDAV.' : 'Saved. Download the combined ICS to use the confirmed events in BOOX or another calendar.')
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  async function publishMonth() {
    const requestId = pendingMonth ?? data?.review.monthDraft?.requestId
    if (!data || !remote || readOnly || busy || groupingBusy || pending || !requestId) return
    setBusy(true); setError(''); setNotice(''); setPendingMonth(requestId)
    try {
      const response = await fetch(`/api/month/publish?d=${month}&current=${defaultMonth}&gap=${data.analysis.thresholds.temporalGapMs}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }) })
      const body = await response.json()
      if (!response.ok) {
        const publication = body.pendingPublication
        if (response.status < 500 && !publication) setPendingMonth(null)
        setData(previous => previous ? { ...previous, review: { ...previous.review, pendingPublication: publication, ...(response.status === 409 && !publication && previous.review.monthDraft ? { monthDraft: { ...previous.review.monthDraft, conflict: body.error } } : {}) } } : previous)
        throw new Error(body.error || 'Cannot publish this month.')
      }
      install(body as MonthResponse)
      setWorkspace(previous => previous ? { ...previous, month: body, months: body.months } : previous)
      setNotice((body as MonthResponse).review.associations.some(link => link.status !== 'present') ? 'Month published. Some source handwriting needs review.' : 'Month published to CalDAV. Sync BOOX or your other calendar client to see the updates.')
    } catch (error) { setError((error as Error).message) } finally { setBusy(false) }
  }
  async function discardDrafts() {
    const requestId = data?.review.monthDraft?.requestId
    if (!requestId || busy || locked) return
    setBusy(true); setError('')
    try {
      const response = await fetch(`/api/drafts/discard?d=${month}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }) })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error || 'Cannot discard the month drafts.')
      window.location.reload()
    } catch (error) { setError((error as Error).message); setBusy(false) }
  }
  async function reviewCurrentCalendar() {
    const command = pending ?? data?.review.pendingPublication?.command
    const requestId = pendingMonth ?? command?.requestId
    if (!remote || !requestId || busy) return
    setBusy(true); setError('')
    try {
      const response = await fetch('/api/publication/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }) })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error || 'Cannot review the current calendar.')
      window.location.reload()
    } catch (error) { setError((error as Error).message); setBusy(false) }
  }
  const invalid = requestedMonth !== null && !validMonth(requestedMonth)
  const availableMonths = (data?.months ?? workspace?.months ?? []).map(m => ({ month: m.month, label: `${labelMonth(m.month)}${m.draftCount ? ` · ${m.draftCount} drafts` : m.pendingCount ? ` · ${m.pendingCount} to review` : m.issueCount ? ' · needs review' : ''}` }))
  const nextMonth = (data?.months ?? []).find(m => m.month !== month && (m.pendingCount || m.issueCount || m.draftCount))?.month
  const draftCount = data?.review.monthDraft?.eventCount ?? 0
  return <div className="app-shell">
    <main className="workspace-main">
      {error && <div className="workspace-alert error" role="alert">{error}<button aria-label="Dismiss error" onClick={() => setError('')}>×</button></div>}{notice && <div className="workspace-alert notice" role="status">{notice}<button aria-label="Dismiss notification" onClick={() => setNotice('')}>×</button></div>}
      {pending && !busy && <div className="workspace-alert warning">This save needs confirmation. Retry this exact save safely before making further edits. <button onClick={() => void commit(pending.action, pending)}>Retry save</button>{remote ? <><button onClick={() => void reviewCurrentCalendar()}>Review current calendar</button><span>Reviewing stops remaining updates and keeps events already published.</span></> : <button onClick={() => window.location.reload()}>Reload saved state</button>}</div>}
      {pendingMonth && !busy && <div className="workspace-alert warning">Month publication needs confirmation. <button onClick={() => void publishMonth()}>Retry publish month</button><button onClick={() => void reviewCurrentCalendar()}>Review current calendar</button><button onClick={() => window.location.reload()}>Reload saved state</button><span>Reviewing stops remaining updates and keeps events already published.</span></div>}
      {!pending && !pendingMonth && data?.review.pendingPublication && <div className="workspace-alert warning">An earlier save needs attention. <a href={`/?d=${data.review.pendingPublication.month}`}>Return to {labelMonth(data.review.pendingPublication.month)} to finish it</a>.</div>}
      {(invalid || !data) && <div className="workspace-start"><WorkspaceMenu month={invalid ? defaultMonth : month} monthLabel={invalid ? 'Choose a month' : loadError ? 'Calendar unavailable' : workspace ? workspace.months.length ? 'Review complete' : 'No handwriting pages' : labelMonth(month)} months={availableMonths} remote={remote} locked={locked} diagnosticsAvailable={false} needsReview={false} onDiagnostics={() => setDiagnosticsOpen(true)} />{invalid ? <p className="error">Use a valid month, such as November 2026.</p> : loadError ? <section className="error workspace-load-error" role="alert"><h2>Calendar couldn’t be loaded</h2><p>{loadError}</p><button type="button" onClick={() => { setLoadError(''); setLoadAttempt(attempt => attempt + 1) }}>Retry loading calendar</button></section> : <p className="loading" role="status">{workspace ? workspace.months.length ? 'No handwriting needs review. Browse a month or reload to check for new strokes.' : 'No BOOX handwriting pages were found in this calendar. Sync BOOX with this calendar, then reload.' : 'Checking calendar for handwriting to review…'}</p>}</div>}
      {data && !invalid && <>
        <div className="workspace"><section className="canvas-panel" aria-label="Month page">
          <InkTools operation={operation} tool={tool} onOperation={setOperation} onTool={setTool} onNewGroup={newGroup} selectionAvailable={selection.length > 0} disabled={locked}
            publication={remote && !readOnly ? { count: draftCount, busy: busy && Boolean(pendingMonth), retry: Boolean(pendingMonth), disabled: busy || groupingBusy || Boolean(pending) || Boolean(data.review.pendingPublication && data.review.pendingPublication.month !== month) || !pendingMonth && (!draftCount || Boolean(data.review.monthDraft?.conflict)), onPublish: () => void publishMonth() } : undefined}>
            <WorkspaceMenu month={month} monthLabel={labelMonth(month)} months={availableMonths} remote={remote} readOnly={readOnly} nextMonth={nextMonth} onDiscardDrafts={draftCount ? () => void discardDrafts() : undefined} locked={locked} diagnosticsAvailable needsReview={data.analysis.warnings.length > 0 || data.review.associations.some(a => a.status !== 'present')} onDiagnostics={() => setDiagnosticsOpen(true)}
              grouping={{ value: gapMs, disabled: workflowLocked, busy: groupingBusy, count: groups.filter(group => group.status === 'proposed').length, error: groupingError, timingWarning: data.analysis.warnings.some(warning => warning.includes('timing is unusable')), onChange: adjustGrouping }} />
          </InkTools>
          <div className="canvas-edit-hint" role="status">{!active ? 'Choose a review group to begin.' : operation === 'add' ? tool === 'pen' ? 'Drag the pen across handwriting to add it to this group.' : 'Draw a rectangle across handwriting to add it to this group.' : tool === 'pen' ? 'Drag the pen across highlighted handwriting to remove it from this group.' : 'Draw a rectangle across highlighted handwriting to remove it from this group.'}</div>
          <MonthCanvas data={data} groups={orderedGroups} selected={selected} selection={selection} overlays={overlays} operation={operation} tool={tool} disabled={locked || dialogOpen || diagnosticsOpen} onEdit={applyGesture} />
          <div className="canvas-caption"><span>{active ? 'Orange handwriting belongs to the selected group.' : 'Original handwriting stays visible.'}</span><label className="overlay-toggle"><input type="checkbox" checked={overlays} onChange={e => setOverlays(e.target.checked)} /> Show other groups</label></div>
          {active?.eventUid && changed && <div className="canvas-save-row"><span>Unsaved changes to this event’s handwriting</span><button disabled={!canSave} onClick={() => void commit('replace')}>{remote ? 'Keep group changes' : 'Save group changes'}</button></div>}
        </section><aside className="groups-panel" aria-label="Review groups"><div className="group-heading"><h2>Review groups</h2></div><p className="group-help">{draftCount ? `${draftCount} event${draftCount === 1 ? '' : 's'} ready for Publish month. Drafts are kept through reloads.` : 'Choose a group to highlight its handwriting. Then use Add or Remove above the calendar.'}</p>{data.review.monthDraft?.conflict && <p className="issue">{data.review.monthDraft.conflict} Open the affected event and choose Done again, or discard the month drafts from the menu.</p>}
          <div className="group-list">{orderedGroups.map((g, i) => {
            const associated = eventForGroup(g, data)
            const label = associated ? 'Edit event' : 'Let’s make this an event'
            return <article className={`group-card ${selected === g.id ? 'selected' : ''}`} style={{ '--group-color': color(i) } as CSSProperties} key={g.id}>
              <button disabled={locked} className="group-select" aria-pressed={selected === g.id} onClick={() => choose(g)}><span className="card-top"><span className="group-number"><i /> {membershipChanged(g, data, savedGroups) ? 'Unsaved changes' : g.status === 'confirmed' ? 'Confirmed' : g.status === 'draft' ? 'Draft' : 'Proposed'}</span>{selected === g.id && <span className="editing-label">Editing</span>}</span><strong className="group-date">{associated ? associated.title : g.loose ? 'Unassigned handwriting' : dateLabel(g)}</strong><span className="card-meta">{associated ? `${associated.draft ? 'Draft' : 'Event'} · ${associated.start}` : 'Dates suggested · ready for your review'}</span>{g.issues.length > 0 && <span className="issue">Some source handwriting needs review.</span>}</button>
              <button type="button" className="group-event-button" aria-label={label} title={label} disabled={locked || !g.sourceIndices.length && !associated} onClick={() => openEvent(g)}><EventIcon /></button>
            </article>
          })}</div>
          {!groups.length && <p className="empty-state">No handwriting on this page.</p>}
        </aside></div>
        {dialogOpen && active && <EventDialog key={active.id} event={activeEvent} form={form} onForm={setForm} review={data.review} eventUid={eventUid} onEventUid={setEventUid}
          canCommit={canCommit} canEdit={Boolean(!readOnly && activeEvent?.details && activeEvent.attachable && stableMembership && data.review.identityReady && !locked)} membershipChanged={changed} movesHandwriting={selectedLinks.length > 0}
          busy={busy} locked={locked} error={error} pending={Boolean(pending)} caldav={remote} readOnly={readOnly} nextAvailable={Boolean(remote && groups.some(group => group.id !== active.id && !group.eventUid && group.sourceIndices.length))} onReviewCurrent={remote && data.review.pendingPublication ? () => void reviewCurrentCalendar() : undefined} onRetry={() => { if (pending) void commit(pending.action, pending) }} onClose={() => setDialogOpen(false)} onCommit={(action, next) => void commit(action, undefined, undefined, next)} />}
        {diagnosticsOpen && <DiagnosticsDialog onClose={() => setDiagnosticsOpen(false)}>
        {data.review.associations.some(a => a.status !== 'present') && <section className="review-editor"><details><summary>Source links needing review</summary>{data.review.associations.filter(a => a.status !== 'present').map(a => <div className="control-row" key={a.strokeId}><span>{a.status} · {data.review.events.find(e => e.uid === a.eventUid)?.title ?? 'Event unavailable'}</span><button disabled={readOnly || locked} onClick={() => void commit('detach', undefined, [a.strokeId])}>Detach this retained link</button></div>)}</details></section>}
        {data.analysis.warnings.length > 0 && <details className="warning"><summary>Source uncertainty</summary><ul>{data.analysis.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></details>}
        <section className="source-details">{diagnostic && <Diagnostics group={diagnostic} data={data} />}<p>Automatic grouping and date inference: <code>{data.analysis.version}</code>. Predictions are recomputed; confirmed IDs remain separate.</p><dl><dt>Calendar ID</dt><dd><code>{data.page.calendarId ?? 'Missing'}</code></dd><dt>Page UID</dt><dd><code>{data.page.uid ?? 'Missing'}</code></dd><dt>Source SHA-256</dt><dd><code>{data.sourceSha256}</code></dd><dt>Saved review revision</dt><dd>{data.review.revision}</dd></dl></section>
        </DiagnosticsDialog>}
      </>}
    </main>
  </div>
}
export default App
