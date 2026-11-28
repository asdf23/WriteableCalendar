export interface EventForm {
  title: string
  allDay: boolean
  start: string
  end: string
  timezone: string
  description: string
}
export interface ReviewEvent {
  uid: string
  title: string
  start: string
  end: string
  origin: 'source' | 'local'
  attachable: boolean
  details?: EventForm
  editConflict?: boolean
  draft?: boolean
}
export interface Association {
  calendarId: string
  pageUid: string
  month: string
  strokeId: string
  eventUid: string
  strokeHash: string
}
export interface ReviewedAssociation extends Association {
  status: 'present' | 'missing' | 'ambiguous' | 'changed'
}
export interface ReviewState {
  revision: number
  events: ReviewEvent[]
  associations: ReviewedAssociation[]
  identityReady: boolean
  pendingPublication?: { month: string; command: ReviewCommand; batch?: boolean }
  monthDraft?: { requestId: string; eventCount: number; conflict?: string }
}
export interface ReviewCommand {
  requestId: string
  revision: number
  sourceSha256: string
  strokeIds: string[]
  action: 'create' | 'attach' | 'detach' | 'replace' | 'update'
  eventUid?: string
  event?: EventForm
  reassignFrom?: { strokeId: string; eventUid: string }[]
  preserveOtherStrokes?: boolean
}
