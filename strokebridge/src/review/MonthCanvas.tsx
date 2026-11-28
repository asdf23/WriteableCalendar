import { useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { MonthResponse, Stroke } from '../analysis/types.ts'
import type { ReviewGroup } from './groups.ts'
import type { MembershipOperation, SelectionTool } from './InkTools.tsx'
import { penHits, prepareHitStrokes, rectangleHits, selectionBox } from './hit-testing.ts'
import type { InkPoint } from './hit-testing.ts'
import { groupColor } from './colors.ts'
function path(stroke: Stroke) {
  const points = stroke.points
  const commands = points.map((p, i) => `${i ? 'L' : 'M'}${p.x * 1400},${p.y * 840}`)
  if (points.every(p => p.x === points[0].x && p.y === points[0].y)) commands.push('l0.001,0')
  return commands.join(' ')
}
interface Gesture { pointerId: number; context: string; start: InkPoint; last: InkPoint; trail: InkPoint[]; hits: Set<number> }

export function MonthCanvas({ data, groups, selected, selection, overlays, operation, tool, disabled, onEdit }: {
  data: MonthResponse; groups: ReviewGroup[]; selected: string | null; selection: number[]; overlays: boolean
  operation: MembershipOperation; tool: SelectionTool; disabled: boolean; onEdit: (hits: number[]) => void
}) {
  const { page, analysis } = data
  const paths = useMemo(() => page.strokes.map(path), [page])
  const strokes = useMemo(() => prepareHitStrokes(page.strokes), [page])
  const drag = useRef<Gesture | null>(null)
  const [preview, setPreview] = useState<Gesture | null>(null)
  const locked = disabled || selected === null
  const membership = new Map<number, number>()
  groups.forEach((g, i) => g.sourceIndices.forEach(index => membership.set(index, i)))
  const selectedGroup = groups.find(g => g.id === selected)
  const previewMembers = new Set(selection)
  if (preview) for (const i of preview.hits) { if (operation === 'add') previewMembers.add(i); else previewMembers.delete(i) }
  const accent = operation === 'add' ? '#27804b' : '#bb353b'
  const context = `${selected}/${operation}/${tool}`

  function point(event: ReactPointerEvent<SVGSVGElement>): InkPoint {
    const svg = event.currentTarget, matrix = svg.getScreenCTM()
    const p = svg.createSVGPoint(); p.x = event.clientX; p.y = event.clientY
    return matrix ? p.matrixTransform(matrix.inverse()) : { x: 0, y: 0 }
  }
  function move(event: ReactPointerEvent<SVGSVGElement>) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    if (locked || current.context !== context) { drag.current = null; setPreview(null); return }
    const next = point(event)
    if (tool === 'pen') {
      const matrix = event.currentTarget.getScreenCTM()
      const radius = matrix ? 7 / Math.hypot(matrix.a, matrix.b) : 7
      for (const hit of penHits(strokes, current.last, next, radius)) current.hits.add(hit)
    } else current.hits = new Set(rectangleHits(strokes, current.start, next))
    current.last = next
    current.trail.push(next)
    setPreview({ ...current })
  }
  function start(event: ReactPointerEvent<SVGSVGElement>) {
    if (locked || drag.current || event.button !== 0) return
    event.preventDefault()
    const p = point(event)
    drag.current = { pointerId: event.pointerId, context, start: p, last: p, trail: [p], hits: new Set() }
    event.currentTarget.setPointerCapture(event.pointerId)
    move(event)
  }
  function finish(event: ReactPointerEvent<SVGSVGElement>, cancelled = false) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    if (!cancelled) {
      move(event)
      if (drag.current === current) onEdit([...current.hits])
    }
    drag.current = null; setPreview(null)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  function inkLayer(overlay: boolean): ReactNode {
    let nodes: ReactNode[] = []
    page.strokes.forEach((stroke, i) => {
      if (stroke.tool === 'eraser') { nodes = [<g mask={`url(#erase-${i})`} key={`erase-${i}`}>{nodes}</g>]; return }
      const groupIndex = membership.get(stroke.sourceIndex)
      const member = selected !== null && previewMembers.has(stroke.sourceIndex)
      if (overlay && !member && !overlays) return
      nodes.push(<path key={i} d={paths[i]} fill="none" stroke={overlay ? member ? '#e19529' : groupColor(groupIndex ?? 0) : '#171a1b'}
        strokeWidth={overlay ? member ? 12 : 8 : 2.5} strokeLinecap="round" strokeLinejoin="round"
        opacity={overlay ? member ? .65 : selected ? .06 : .32 : 1} />)
    })
    return <g pointerEvents="none">{nodes}</g>
  }
  const box = preview && selectionBox(preview.start, preview.last)
  return <div className="calendar-scroll"><div className="calendar-page">
    <div className="weekdays" aria-hidden="true">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => <span key={d}>{d}</span>)}</div>
    <svg className={`calendar membership-canvas ${locked ? 'locked' : operation}`} viewBox="0 0 1400 840" role="img" aria-label="Calendar handwriting; edit the highlighted group with the tools above"
      onPointerDown={start} onPointerMove={move} onPointerUp={event => finish(event)} onPointerCancel={event => finish(event, true)} onLostPointerCapture={event => finish(event, true)}>
      <defs><pattern id="adjacent" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="#f5f5f1" /><path d="M0 8L8 0" stroke="#e5e5df" strokeWidth="0.65" /></pattern>
        {page.strokes.map((s, i) => s.tool === 'eraser' && <mask id={`erase-${i}`} key={i} maskUnits="userSpaceOnUse" x="0" y="0" width="1400" height="840"><rect width="1400" height="840" fill="white" /><path d={paths[i]} fill="none" stroke="black" strokeWidth="18" strokeLinecap="round" strokeLinejoin="round" /></mask>)}
      </defs>
      <rect width="1400" height="840" fill="white" />
      {analysis.cells.map(c => <g key={c.date}>
        <rect x={c.x * 1400} y={c.y * 840} width={200} height={140} fill={c.inMonth ? 'white' : 'url(#adjacent)'} />
        {selectedGroup?.suggestion.dates.includes(c.date) && <rect x={c.x * 1400} y={c.y * 840} width={200} height={140} fill={groupColor(groups.indexOf(selectedGroup))} opacity="0.08" />}
        <text x={c.x * 1400 + 14} y={c.y * 840 + 25} fill={c.inMonth ? '#292d2e' : '#7d827d'} fontSize="19" fontWeight="600">{Number(c.date.slice(-2))}</text>
      </g>)}
      <g stroke="#b5b9b4" strokeWidth="1.5">{Array.from({ length: 8 }, (_, i) => <line key={`v${i}`} x1={i * 200} x2={i * 200} y1="0" y2="840" />)}{Array.from({ length: 7 }, (_, i) => <line key={`h${i}`} y1={i * 140} y2={i * 140} x1="0" x2="1400" />)}</g>
      {inkLayer(true)}{inkLayer(false)}
      {preview && <g pointerEvents="none" stroke={accent} strokeWidth="2.5" fill={accent}>
        {tool === 'rectangle' && box ? <rect x={box.left} y={box.top} width={box.right - box.left} height={box.bottom - box.top} fillOpacity=".1" strokeDasharray="8 5" /> : <polyline points={preview.trail.map(p => `${p.x},${p.y}`).join(' ')} fill="none" strokeWidth="14" opacity=".3" strokeLinecap="round" strokeLinejoin="round" />}
      </g>}
    </svg>
  </div></div>
}
