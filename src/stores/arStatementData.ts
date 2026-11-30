import { ref } from 'vue'
import type { Ref } from 'vue'
import { defineStore } from 'pinia'
import { supabase } from '@/lib/supabase'
import { getErrorMessage, isConsignmentTerm, parseTermDays } from '@/utils/helpers'
import { creditMemo, isCreditSettlement, paymentDiscount, returnCredit } from '@/utils/paymentMethods'
import { fetchAllRows, fetchAllRowsForIds } from '@/stores/shared/paging'
import type { ARAgingTerm } from '@/stores/financeData'
import { originalInvoiceNo } from '@/stores/shared/orderRefs'

// ─────────────────────────────────────────────────────────────────────────────
// AR Statement of Accounts register — the accountant's Excel "STATEMENT OF
// ACCOUNTS" sheet, rebuilt off live data.
//
// GRAIN: one row per DELIVERY RECEIPT, not per order. This is the difference
// from financeData.ts's fetchStatementOfAccount (a per-customer running-balance
// ledger) and from fetchARAging (order-level buckets) — both stay as they are;
// this is a third, wider view over the same underlying receivables.
//
// ⚠️ THE ALLOCATION IS DERIVED, NOT RECORDED. Payments live in `collections`
// against the ORDER (collections.transaction_id -> transactions.id); nothing in
// the schema says which OR settled which DR. This store applies each order's
// payments to its DRs OLDEST-DR-FIRST (the chosen convention). So:
//   * a DR's OR/AR figures can SHIFT if an earlier DR is added, back-dated, or
//     a payment is voided — they are a projection, not a stored fact;
//   * order-level totals always tie out exactly; per-DR ones tie out only under
//     this convention.
// If the accountant ever needs the DR-to-OR link stated explicitly, that means
// a delivery_receipt_id on `collections` and a picker on the collection form —
// at which point this allocation becomes the fallback for legacy rows.
//
// CREDIT: issued credit memos (and returned-goods credits), read from their
// `collections` rows (payment_method 'credit_memo' / 'return_credit'). They are
// applied to DRs oldest-first exactly like ORs, but land in this column, not in
// the OR columns — a credit memo is not a payment.
// NOT SOURCED: the PDC (post-dated cheques) column has no table behind it and
// renders blank in the register.
// ─────────────────────────────────────────────────────────────────────────────

export type SOARegisterRow = {
  // identity
  delivery_receipt_id: number
  order_id: number | null
  source: 'inhouse_order' | 'ethical_order' | null

  // customer
  customer_id: number | null
  customer_name: string | null
  area: string | null

  // documents
  dr_date: string
  dr_no: string | null
  so_no: string | null        // the parent order's own number (IH-/EO-YYYY-###)
  po_no: string | null        // government PR number (In-House), else our company PO
  po_amount: number | null    // government PR amount (In-House), documentation only

  // money
  dr_amount: number
  discount: number            // order-level discount, pro-rated across its DRs
  or_date: string | null      // latest OR applied (see or_count)
  or_no: string | null
  or_amount: number           // TOTAL applied to this DR, across every OR
  or_count: number            // how many ORs touched it (>1 => or_no is partial)
  credit: number              // credit memos applied to this DR (not payments)
  accounts_receivable: number // dr_amount - discount - or_amount - credit

  // aging
  due_date: string | null
  days_outstanding: number | null  // since DR date
  days_overdue: number | null      // past due date — what the buckets key off
  amount_unpaid: number
  /**
   * The bucket. For a consignment customer — no due date, they pay as they
   * sell — it is the age since delivery (days_outstanding) instead.
   */
  term: ARAgingTerm
  consignment: boolean
  bucket_1_30: number
  bucket_31_60: number
  bucket_61_90: number
  bucket_91_180: number
  bucket_180_plus: number
}

export type SOARegisterTotals = {
  dr_amount: number
  discount: number
  or_amount: number
  credit: number
  accounts_receivable: number
  bucket_1_30: number
  bucket_31_60: number
  bucket_61_90: number
  bucket_91_180: number
  bucket_180_plus: number
}

export type SOARegisterFilters = {
  customerId?: number | null
  /** Every record filed under one customer name (the book repeats names). */
  customerIds?: number[] | null
  area?: string | null
  source?: 'inhouse_order' | 'ethical_order' | null
  dateFrom?: string | null
  dateTo?: string | null
  outstandingOnly?: boolean
}

function daysBetween(fromISO: string, to: number): number {
  return Math.floor((to - new Date(fromISO).getTime()) / 86400000)
}

function termFor(daysOverdue: number | null): ARAgingTerm {
  if (daysOverdue == null) return 'no-term'
  if (daysOverdue <= 0) return 'current'
  if (daysOverdue <= 30) return '1-30'
  if (daysOverdue <= 60) return '31-60'
  if (daysOverdue <= 90) return '61-90'
  if (daysOverdue <= 180) return '91-180'
  return '180+'
}

function addDays(dateISO: string, days: number): string {
  const d = new Date(dateISO)
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}

const EMPTY_TOTALS: SOARegisterTotals = {
  dr_amount: 0, discount: 0, or_amount: 0, credit: 0, accounts_receivable: 0,
  bucket_1_30: 0, bucket_31_60: 0, bucket_61_90: 0,
  bucket_91_180: 0, bucket_180_plus: 0,
}

/** The register's totals over any set of its rows (the page's search narrows them). */
export function sumSOATotals(rows: readonly SOARegisterRow[]): SOARegisterTotals {
  return rows.reduce<SOARegisterTotals>((acc, r) => ({
    dr_amount: acc.dr_amount + r.dr_amount,
    discount: acc.discount + r.discount,
    or_amount: acc.or_amount + r.or_amount,
    credit: acc.credit + r.credit,
    accounts_receivable: acc.accounts_receivable + r.accounts_receivable,
    bucket_1_30: acc.bucket_1_30 + r.bucket_1_30,
    bucket_31_60: acc.bucket_31_60 + r.bucket_31_60,
    bucket_61_90: acc.bucket_61_90 + r.bucket_61_90,
    bucket_91_180: acc.bucket_91_180 + r.bucket_91_180,
    bucket_180_plus: acc.bucket_180_plus + r.bucket_180_plus,
  }), { ...EMPTY_TOTALS })
}

export const useARStatementDataStore = defineStore('arStatementData', () => {
  const register: Ref<SOARegisterRow[]> = ref([])
  const totals: Ref<SOARegisterTotals> = ref({ ...EMPTY_TOTALS })
  const loading = ref(false)
  const error = ref('')

  function handleError(err: unknown, defaultMessage: string) {
    error.value = err ? getErrorMessage(err) : defaultMessage
    console.error(defaultMessage, err)
  }

  // One token per build: a slower build for an earlier selection must not
  // replace the rows of a newer one.
  let latestBuild = 0

  async function fetchSOARegister(filters: SOARegisterFilters = {}) {
    const build = ++latestBuild
    loading.value = true
    error.value = ''
    try {
      // Every query below is paged: a response past PostgREST's row cap is cut
      // off without an error, and a statement missing rows reads as complete.

      // 1. Delivery receipts + their lines, the parent order, and the customer.
      const drData = await fetchAllRows<any>(() => {
        let drQuery = supabase
          .from('delivery_receipts')
          .select(
            'id, created_at, dr_no, order_id, source, customer_id, po_no, ' +
            'delivery_receipt_items(line_total), ' +
            'customer:customer_id(id, name, area, term_days), ' +
            'order:order_id(id, transaction_type, inhouse_no, ethical_no, po_no, po_amount, ' +
            'inhouse_details(govt_po_no), ethical_details(discount_amount, due_date))',
          )
        if (filters.customerIds) drQuery = drQuery.in('customer_id', filters.customerIds)
        else if (filters.customerId) drQuery = drQuery.eq('customer_id', filters.customerId)
        if (filters.source) drQuery = drQuery.eq('source', filters.source)
        if (filters.dateFrom) drQuery = drQuery.gte('created_at', filters.dateFrom)
        if (filters.dateTo) drQuery = drQuery.lte('created_at', `${filters.dateTo}T23:59:59.999`)
        return drQuery.order('created_at', { ascending: true }).order('id', { ascending: true })
      })

      // No early return when this is empty: orders with no delivery receipt
      // (every opening receivable) are added below, and returning here hid
      // them all whenever no DR matched — which on a system with no DRs yet
      // meant the whole statement came back blank.
      const drRows = drData

      const orderIds = [...new Set(drRows.map((d) => d.order_id).filter(Boolean))] as number[]

      // 2. The payments against those orders. Fetched in id batches, so put
      // back into date order: payments are applied oldest first.
      const collectionData = (await fetchAllRowsForIds<any>(orderIds, (batch) => supabase
        .from('collections')
        .select('id, transaction_id, created_at, amount, reference_no, payment_method')
        .in('transaction_id', batch)
        .is('voided_at', null) // a voided payment never settled anything
        .order('created_at', { ascending: true })
        .order('id', { ascending: true }),
      )).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.id - b.id)

      // 3. Group the DRs by order — allocation is per-order, oldest DR first.
      const drsByOrder = new Map<number, any[]>()
      for (const dr of drRows) {
        if (dr.order_id == null) continue
        const list = drsByOrder.get(dr.order_id) ?? []
        list.push(dr)
        drsByOrder.set(dr.order_id, list)
      }
      for (const list of drsByOrder.values()) {
        list.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
      }

      // Per-DR accumulators.
      const grossOf = new Map<number, number>()      // sum of line totals
      const discountOf = new Map<number, number>()
      const paidOf = new Map<number, number>()
      const creditOf = new Map<number, number>()
      const orCountOf = new Map<number, number>()
      const lastOrOf = new Map<number, { date: string; no: string | null }>()

      for (const dr of drRows) {
        const gross = ((dr.delivery_receipt_items ?? []) as any[])
          .reduce((sum, li) => sum + (li.line_total ?? 0), 0)
        grossOf.set(dr.id, gross)
        discountOf.set(dr.id, 0)
        paidOf.set(dr.id, 0)
        creditOf.set(dr.id, 0)
        orCountOf.set(dr.id, 0)
      }

      // 3a. Order-level discount, pro-rated across that order's DRs by value.
      // (A discount is agreed on the order, not on a single delivery, so
      // spreading it by DR share is the only split that keeps each DR's own
      // net proportional to what it actually delivered.)
      for (const list of drsByOrder.values()) {
        const order = list[0]?.order
        const ed = Array.isArray(order?.ethical_details) ? order?.ethical_details[0] : order?.ethical_details
        const discount = ed?.discount_amount ?? 0
        if (!discount) continue
        const orderGross = list.reduce((sum, dr) => sum + (grossOf.get(dr.id) ?? 0), 0)
        if (orderGross <= 0) continue
        let allocated = 0
        list.forEach((dr, i) => {
          // Last DR absorbs the rounding remainder so the split sums exactly.
          const share = i === list.length - 1
            ? discount - allocated
            : Math.round(((grossOf.get(dr.id) ?? 0) / orderGross) * discount * 100) / 100
          discountOf.set(dr.id, share)
          allocated += share
        })
      }

      // 3b. Payments — oldest DR first, oldest OR first.
      for (const c of collectionData) {
        const list = drsByOrder.get(c.transaction_id) ?? []
        let remaining = c.amount ?? 0
        for (const dr of list) {
          if (remaining <= 0) break
          const room =
            (grossOf.get(dr.id) ?? 0) -
            (discountOf.get(dr.id) ?? 0) -
            (paidOf.get(dr.id) ?? 0) -
            (creditOf.get(dr.id) ?? 0)
          if (room <= 0) continue
          const take = Math.min(room, remaining)
          if (isCreditSettlement(c.payment_method)) {
            creditOf.set(dr.id, (creditOf.get(dr.id) ?? 0) + take)
          } else {
            paidOf.set(dr.id, (paidOf.get(dr.id) ?? 0) + take)
            orCountOf.set(dr.id, (orCountOf.get(dr.id) ?? 0) + 1)
            lastOrOf.set(dr.id, { date: c.created_at, no: c.reference_no ?? null })
          }
          remaining -= take
        }
      }

      // 4. Build the rows.
      const now = Date.now()
      const rows: SOARegisterRow[] = drRows.map((dr) => {
        const order = dr.order
        const ed = Array.isArray(order?.ethical_details) ? order?.ethical_details[0] : order?.ethical_details
        const ih = Array.isArray(order?.inhouse_details) ? order?.inhouse_details[0] : order?.inhouse_details
        const customer = Array.isArray(dr.customer) ? dr.customer[0] : dr.customer

        const drAmount = grossOf.get(dr.id) ?? 0
        const discount = discountOf.get(dr.id) ?? 0
        const orAmount = paidOf.get(dr.id) ?? 0
        const credit = creditOf.get(dr.id) ?? 0
        const ar = drAmount - discount - orAmount - credit

        // Due date: the ethical order's own terms if it has them, else the
        // customer's standard terms counted from the delivery date. In-House
        // orders have no due-date convention of their own — without
        // customers.term_days they cannot age at all.
        // term_days is free text ('60 Days', 'COD', 'Consignment ') — parsing
        // returns null for arrangements that carry no day count, which keeps
        // the row un-aged instead of feeding NaN into the date arithmetic.
        const termDays = parseTermDays(customer?.term_days)
        const consignment = isConsignmentTerm(customer?.term_days)
        const dueDate: string | null = consignment
          ? null
          : ed?.due_date ?? (termDays != null ? addDays(dr.created_at, termDays) : null)

        const daysOverdue = dueDate ? daysBetween(dueDate, now) : null
        const daysOutstanding = daysBetween(dr.created_at, now)
        const unpaid = ar > 0.01 ? ar : 0
        const term = termFor(consignment ? daysOutstanding : daysOverdue)
        const lastOr = lastOrOf.get(dr.id) ?? null

        return {
          delivery_receipt_id: dr.id,
          order_id: dr.order_id ?? null,
          source: dr.source ?? null,
          customer_id: dr.customer_id ?? null,
          customer_name: customer?.name ?? null,
          area: customer?.area ?? null,
          dr_date: dr.created_at,
          dr_no: dr.dr_no ?? null,
          so_no: order?.inhouse_no ?? order?.ethical_no ?? null,
          // In-House carries TWO PO numbers and the customer's statement wants
          // THEIRS: inhouse_details.govt_po_no is the government's own PO issued
          // to us. transactions.po_no is our internal company PO from the shared
          // Purchasing series — meaningless to the client — so it's only the
          // fallback (and the only one Ethical has).
          po_no: ih?.govt_po_no ?? dr.po_no ?? order?.po_no ?? null,
          po_amount: order?.po_amount ?? null,
          dr_amount: drAmount,
          discount,
          or_date: lastOr?.date ?? null,
          or_no: lastOr?.no ?? null,
          or_amount: orAmount,
          or_count: orCountOf.get(dr.id) ?? 0,
          credit,
          accounts_receivable: ar,
          due_date: dueDate,
          days_outstanding: daysOutstanding,
          days_overdue: daysOverdue,
          amount_unpaid: unpaid,
          term,
          consignment,
          bucket_1_30: term === '1-30' ? unpaid : 0,
          bucket_31_60: term === '31-60' ? unpaid : 0,
          bucket_61_90: term === '61-90' ? unpaid : 0,
          bucket_91_180: term === '91-180' ? unpaid : 0,
          bucket_180_plus: term === '180+' ? unpaid : 0,
        }
      })

      // ── Orders with no delivery receipt ────────────────────────────────
      // This register is DR-grained, so an order that never produced one is
      // invisible on it — which is every OPENING RECEIVABLE, since those are
      // pre-cutover invoices whose goods shipped under the old system and have
      // no DR in this one. Leaving them out would mean a customer's statement
      // silently omitted the balance they actually owe.
      //
      // A synthetic delivery receipt was the alternative and was rejected: a DR
      // asserts that named goods were received on a date by a signatory, and
      // inventing one puts a receipt number on a statement that matches nothing
      // in the customer's file. These rows stand on the ORDER instead —
      // delivery_receipt_id is negated so it cannot collide with a real DR id,
      // so_no carries the order's own number, and dr_no the customer's original
      // invoice number for an opening receivable (the paper it does match), else blank.
      //
      // The same customer / source / date filters as the DR query apply here.
      // They used to be skipped, so a one-customer statement listed every
      // customer's opening receivables.
      const bareOrders = await fetchAllRows<any>(() => {
        let bareQuery = supabase
          .from('transactions')
          .select(
            'id, transaction_type, created_at, total_amount, customer_id, remarks, '
            + 'inhouse_no, ethical_no, po_no, po_amount, '
            + 'customer:customer_id(id, name, area, term_days), '
            + 'inhouse_details(amount_paid, due_date, govt_po_no), '
            + 'ethical_details(amount_paid, due_date, discount_amount)',
          )
          .in('transaction_type', ['inhouse_order', 'ethical_order'])
          .in('status', ['delivered', 'paid', 'partial', 'invoiced'])
        if (filters.customerIds) bareQuery = bareQuery.in('customer_id', filters.customerIds)
        else if (filters.customerId) bareQuery = bareQuery.eq('customer_id', filters.customerId)
        if (filters.source) bareQuery = bareQuery.eq('transaction_type', filters.source)
        if (filters.dateFrom) bareQuery = bareQuery.gte('created_at', filters.dateFrom)
        if (filters.dateTo) bareQuery = bareQuery.lte('created_at', `${filters.dateTo}T23:59:59.999`)
        return bareQuery.order('id', { ascending: true })
      })

      // "Has no DR" means none AT ALL, not none in this date range: checked
      // against every receipt for these orders, not just the filtered drRows,
      // or an order whose DRs fall outside the range would show up here as if
      // it never had one.
      // Every receipt for every candidate, not the first page of them: a missed
      // receipt would list its order a second time as if it had none.
      const candidateIds = bareOrders.map((o) => o.id as number)
      const receiptOrders = await fetchAllRowsForIds<any>(candidateIds, (batch) => supabase
        .from('delivery_receipts').select('id, order_id').in('order_id', batch).order('id', { ascending: true }))
      const ordersWithDr = new Set(receiptOrders.map((r) => r.order_id))

      // amount_paid includes credit memos and payment discounts; they belong in CREDIT, not OR.
      const bareCredits = await fetchAllRowsForIds<any>(candidateIds, (batch) => supabase
        .from('collections').select('id, transaction_id, amount')
        .in('transaction_id', batch).is('voided_at', null).in('payment_method', [creditMemo, returnCredit, paymentDiscount])
        .order('id', { ascending: true }))
      const creditByOrder = new Map<number, number>()
      for (const c of bareCredits) creditByOrder.set(c.transaction_id, (creditByOrder.get(c.transaction_id) ?? 0) + Number(c.amount ?? 0))

      const orderRows: SOARegisterRow[] = bareOrders
        .filter((o) => !ordersWithDr.has(o.id))
        .map((o) => {
          const isInhouse = o.transaction_type === 'inhouse_order'
          const details = (isInhouse ? o.inhouse_details : o.ethical_details) ?? {}
          const customer = o.customer ?? null
          // The order date — the same column the date filters above use, so a
          // row never shows a date outside the period it was selected for.
          // (An opening receivable stores its invoice date in both columns.)
          const docDate = o.created_at
          const gross = Number(o.total_amount ?? 0)
          const discount = Number(o.ethical_details?.discount_amount ?? 0)
          const paid = Number(details.amount_paid ?? 0)
          const ar = gross - discount - paid
          const consignment = isConsignmentTerm(customer?.term_days)
          const dueDate = consignment ? null : details.due_date ?? null
          const daysOverdue = dueDate ? daysBetween(dueDate, now) : null
          const daysOutstanding = daysBetween(docDate, now)
          const unpaid = ar > 0.01 ? ar : 0
          const term = termFor(consignment ? daysOutstanding : daysOverdue)
          return {
            delivery_receipt_id: -o.id,
            order_id: o.id,
            source: o.transaction_type,
            customer_id: o.customer_id ?? null,
            customer_name: customer?.name ?? null,
            area: customer?.area ?? null,
            dr_date: docDate,
            // No delivery receipt in this system: an opening receivable shows
            // the customer's original invoice number, the paper it matches.
            dr_no: originalInvoiceNo(o.remarks),
            so_no: o.inhouse_no ?? o.ethical_no ?? null,
            po_no: o.inhouse_details?.govt_po_no ?? o.po_no ?? null,
            po_amount: o.po_amount ?? null,
            dr_amount: gross,
            discount,
            or_date: null,
            or_no: null,
            or_amount: Math.max(0, paid - (creditByOrder.get(o.id) ?? 0)),
            or_count: 0,
            credit: creditByOrder.get(o.id) ?? 0,
            accounts_receivable: ar,
            due_date: dueDate,
            days_outstanding: daysOutstanding,
            days_overdue: daysOverdue,
            amount_unpaid: unpaid,
            term,
            consignment,
            bucket_1_30: term === '1-30' ? unpaid : 0,
            bucket_31_60: term === '31-60' ? unpaid : 0,
            bucket_61_90: term === '61-90' ? unpaid : 0,
            bucket_91_180: term === '91-180' ? unpaid : 0,
            bucket_180_plus: term === '180+' ? unpaid : 0,
          }
        })

      rows.push(...orderRows)

      const filtered = rows.filter((r) => {
        // Trimmed both sides: the area options are built from trimmed values.
        if (filters.area && (r.area ?? '').trim() !== filters.area.trim()) return false
        if (filters.outstandingOnly && r.accounts_receivable <= 0.01) return false
        return true
      })

      if (build !== latestBuild) return filtered
      register.value = filtered
      totals.value = sumSOATotals(filtered)

      return filtered
    } catch (err) {
      if (build !== latestBuild) return []
      handleError(err, 'Failed to build the statement of accounts register')
      register.value = []
      totals.value = { ...EMPTY_TOTALS }
      return []
    } finally {
      if (build === latestBuild) loading.value = false
    }
  }

  /** A newer selection has started: whatever build is running may no longer publish. */
  function cancelPending() { latestBuild++ }

  /** Clear the statement and say why (e.g. the selected customer could not be looked up). */
  function invalidate(message: string) {
    latestBuild++
    register.value = []
    totals.value = { ...EMPTY_TOTALS }
    loading.value = false
    error.value = message
  }

  function resetStore() {
    register.value = []
    totals.value = { ...EMPTY_TOTALS }
    loading.value = false
    error.value = ''
  }

  return { register, totals, loading, error, fetchSOARegister, cancelPending, invalidate, resetStore }
})
