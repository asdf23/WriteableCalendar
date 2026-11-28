import type { ReviewState } from '../review/types.ts'
export interface Point { x: number; y: number; pressure: number; time: number }
export interface Box { x: number; y: number; width: number; height: number }
export interface Stroke {
  id: string | null
  sourceIndex: number
  tool: 'pen' | 'mouse' | 'finger' | 'eraser'
  points: Point[]
}
export interface MonthPage {
  calendarId: string | null
  uid: string | null
  month: string
  strokes: Stroke[]
  warnings: string[]
}
export interface Cell extends Box { date: string; inMonth: boolean; row: number; column: number }
export interface DateEvidence {
  date: string
  inkFraction: number
  enclosure: number
}
export interface DateSuggestion {
  kind: 'single' | 'range' | 'candidates' | 'unknown'
  dates: string[]
  confidence: 'high' | 'medium' | 'low'
  reasons: string[]
  evidence: DateEvidence[]
}
export interface Link {
  from: number
  to: number
  reason: string
  gapMs: number | null
  distanceCells: number
}
export interface Proposal {
  id: string
  indices: number[]
  strokeIds: (string | null)[]
  ranges: [number, number][]
  spatialFragments: [number, number][][]
  bounds: Box
  startTime: number | null
  endTime: number | null
  maxGapMs: number | null
  sessions: number
  links: Link[]
  reasons: string[]
  suggestion: DateSuggestion
}
export interface Analysis {
  version: string
  thresholds: Record<string, number>
  cells: Cell[]
  order: number[]
  groups: Proposal[]
  warnings: string[]
}
export interface MonthResponse {
  page: MonthPage
  analysis: Analysis
  months: MonthSummary[]
  sourceSha256: string
  review: ReviewState
  source?: SourceInfo
}
export interface MonthSummary {
  month: string
  strokeCount: number
  pendingCount?: number
  issueCount?: number
  draftCount?: number
}
export interface SourceInfo { kind: 'file' | 'caldav'; readOnly: boolean }
export interface WorkspaceResponse {
  month: MonthResponse | null
  months: MonthSummary[]
  source: SourceInfo
}
