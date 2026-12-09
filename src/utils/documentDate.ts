// The date a sales document is dated on when staff enter it late — a paper
// delivery receipt or invoice typed in days or months after the fact. The
// ledger books the sale on that date (gl_project_events reads the row's
// created_at / approved_at as a date), so it lands in the month it happened.
//
// Stored as a bare 'YYYY-MM-DD', which Postgres reads as midnight UTC: its
// ::date is exactly the day picked, and it shows as that same day in Manila.

import { toLocalISODate } from '@/utils/helpers'

/**
 * What to store for the picked day: undefined for today, so today's document
 * keeps its real time — EXCEPT before 8am Manila, when the server's (UTC) date
 * is still yesterday and the real time would book the sale a day early.
 */
export function storedDocumentDate(day: string | null | undefined): string | undefined {
  if (!day) return undefined
  const now = new Date()
  if (day === toLocalISODate(now) && now.toISOString().slice(0, 10) === day) return undefined
  return day
}

/**
 * A document date for display. A bare 'YYYY-MM-DD' (a picked invoice date) is
 * shown as that calendar day: `new Date('2026-11-30')` is midnight UTC, which
 * a browser west of UTC would show as Nov 29. Timestamps display as usual.
 */
export function formatDocumentDate(value: string | null | undefined): string {
  if (!value) return '—'
  const bare = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  return bare
    ? new Date(Number(bare[1]), Number(bare[2]) - 1, Number(bare[3])).toLocaleDateString()
    : new Date(value).toLocaleDateString()
}

/**
 * Why the picked day can't be used, or null. `label` names it in the message
 * ("delivery date"); `notBefore` is the ISO timestamp of the document it
 * follows from — a delivery can't precede its order.
 */
export function documentDateProblem(
  day: string | null | undefined,
  label: string,
  notBefore?: { at: string | null | undefined; what: string },
): string | null {
  if (!day) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return `Enter a valid ${label}.`
  if (day > toLocalISODate(new Date())) return `The ${label} cannot be in the future.`
  if (notBefore?.at) {
    const floor = toLocalISODate(new Date(notBefore.at))
    if (day < floor) return `The ${label} cannot be before the ${notBefore.what} (${floor}).`
  }
  return null
}
