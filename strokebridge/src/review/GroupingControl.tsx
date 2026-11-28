import { DEFAULT_TEMPORAL_GAP_MS, formatTemporalGap, TIME_GAP_STEPS_MS } from '../analysis/settings.ts'

export interface GroupingControlProps {
  value: number
  disabled: boolean
  busy: boolean
  count: number
  error: string
  timingWarning: boolean
  onChange: (milliseconds: number) => void
}
export function GroupingControl({ value, disabled, busy, count, error, timingWarning, onChange }: GroupingControlProps) {
  const position = TIME_GAP_STEPS_MS.reduce<number>((best, candidate, index) => Math.abs(candidate - value) < Math.abs(TIME_GAP_STEPS_MS[best] - value) ? index : best, 0)
  return <details className="grouping-control">
    <summary>Grouping · {formatTemporalGap(value)}</summary>
    <div className="grouping-value"><label htmlFor="grouping-gap">Pause between strokes</label><output htmlFor="grouping-gap">{formatTemporalGap(value)}</output></div>
    <input id="grouping-gap" type="range" min={0} max={TIME_GAP_STEPS_MS.length - 1} step={1} value={position} disabled={disabled}
      aria-valuetext={`${formatTemporalGap(value)}${value === DEFAULT_TEMPORAL_GAP_MS ? ', default' : ''}`} aria-describedby="grouping-help grouping-state" onChange={event => onChange(TIME_GAP_STEPS_MS[Number(event.target.value)])} />
    <div className="grouping-ends" aria-hidden="true"><span>Shorter pauses</span><span>Longer pauses</span></div>
    <p id="grouping-help">Shorter pauses separate writing sessions sooner. Longer pauses allow more time between strokes. Spatial checks still apply.</p>
    <div className="grouping-default"><span>Default: 4 seconds</span><button type="button" disabled={disabled || value === DEFAULT_TEMPORAL_GAP_MS} onClick={() => onChange(DEFAULT_TEMPORAL_GAP_MS)}>Reset to default</button></div>
    <p id="grouping-state" role="status">{busy ? 'Updating suggestions…' : `${count} automatic group${count === 1 ? '' : 's'}. Manual groups, kept drafts and confirmed events stay in place.`}</p>
    {timingWarning && <p className="issue">Some stroke times are missing or unusable, so changing this setting may have little effect.</p>}
    {error && <p className="issue" role="alert">{error}</p>}
  </details>
}
