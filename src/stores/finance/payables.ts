// Supplier payments and Accounts Payable: the payment register, the reissue
// path change-request corrections use, and the per-supplier / per-invoice AP
// views.

import { supabase } from '@/lib/supabase'
import { useToast } from 'vue-toastification'
import { useAuthUserStore } from '@/stores/authUser'
import { nextDocNumber, insertWithDocRetry } from '@/utils/helpers'
import type { APAgingRow, APUnappliedPayment, DateRange, SupplierAPRow } from './types'
import { allocateSupplierPayments, applyDateRange, apBucketFor, purchaseDocKeys, supplierDocRefs } from './helpers'
import { mapSupplierPaymentRow } from './mappers'
import { fetchAllRows } from '@/stores/shared/paging'
import { supplierPayments, supplierAP, apAging, apUnapplied, loading, handleError, clearError } from './state'

const toast = useToast()

/**
 * The purchase documents a supplier can be paid against: goods received
 * (stock_in, not voided) and purchase orders issued but not yet delivered
 * (purchase_order, status 'ordered'). Suppliers are mostly paid before the
 * goods arrive, so an ordered PO is payable in advance. Receiving it turns the
 * SAME row into the stock_in (po_no keeps the PO number), so a payment that
 * named the PO stays on it after delivery.
 *
 * A PostgREST `.or()` filter; combine with `.eq('supplier_id', …)` etc.
 */
const payablePurchaseDocs =
  'and(transaction_type.eq.stock_in,status.neq.voided),and(transaction_type.eq.purchase_order,status.eq.ordered)'

/**
 * What a supplier can still be paid: goods received plus purchase orders on
 * order, less payments made. The one figure every payment cap uses (voucher
 * recording, the correction reissue) — keep them on this.
 *
 * Not suppliers.balance: that cached column is decremented by payments but
 * never incremented when new debt is received, so it drifts below the truth.
 *
 * Null when a read fails, so a caller refuses rather than treating "couldn't
 * check" as "nothing owed".
 */
export async function fetchSupplierPayable(supplierId: number): Promise<number | null> {
  try {
    const [docRows, paidRows] = await Promise.all([
      fetchAllRows<any>(() => supabase.from('transactions').select('id, total_amount')
        .eq('supplier_id', supplierId).or(payablePurchaseDocs).order('id')),
      fetchAllRows<any>(() => supabase.from('transactions').select('id, total_amount')
        .eq('transaction_type', 'supplier_payment').eq('supplier_id', supplierId).neq('status', 'voided').order('id')),
    ])
    const sum = (rows: { total_amount: number | null }[]) =>
      rows.reduce((total, r) => total + Number(r.total_amount ?? 0), 0)
    return Math.round((sum(docRows) - sum(paidRows)) * 100) / 100
  } catch (err) {
    console.warn('fetchSupplierPayable: read failed:', err)
    return null
  }
}

// Resolved lazily rather than at import time: a store factory called while
// this module is first evaluated can run before Pinia is installed.
let authStore: ReturnType<typeof useAuthUserStore> | null = null
const getAuthStore = () => (authStore ??= useAuthUserStore())

// Document list — voided payments stay visible and flagged (see fetchExpenses).
export async function fetchSupplierPayments(options: DateRange & { supplierId?: number } = {}) {
  loading.value = true
  clearError()
  try {
    // Paged past PostgREST's 1,000-row cap; id last keeps the pages stable.
    const data = await fetchAllRows<any>(() => {
      let q = supabase.from('transactions')
        .select('*, supplier:supplier_id(name)')
        .eq('transaction_type', 'supplier_payment')
      if (options.supplierId) q = q.eq('supplier_id', options.supplierId)
      q = applyDateRange(q, 'paid_at', options)
      return q.order('paid_at', { ascending: false }).order('id', { ascending: false })
    })
    supplierPayments.value = data.map(mapSupplierPaymentRow)
    return supplierPayments.value
  } catch (err) {
    handleError(err, 'Failed to fetch supplier payments')
    return []
  } finally {
    loading.value = false
  }
}

// Was record_supplier_payment. Best-effort, not atomic: a failure after the
// header insert can leave a payment recorded with no suppliers.balance
// decrement (accepted trade-off, JS-over-RPC convention).
/**
 * Re-record a supplier payment as part of a CORRECTION.
 *
 * NOT the way payments are made. A payment is raised as a disbursement
 * voucher (Paying: A supplier), which prints, gets signed, deducts the cash
 * account and then writes the supplier_payment row. This exists only for the
 * change-request reissue path: an edit to a recorded payment voids the
 * original and re-records it at the correction date, and that replacement has
 * to come from somewhere.
 *
 * Named for that single purpose deliberately. It used to be `recordSupplierPayment`
 * and was wired to a "Pay" button on the Supplier Payments page, which meant
 * two ways to pay a supplier and only one of them moving cash — the page is
 * now read-only monitoring and this is the sole remaining caller.
 */
export async function reissueSupplierPayment(payload: {
  supplierId: number
  amount: number
  paymentMethod?: string
  referenceNo?: string
  valueDate?: string
  remarks?: string
  /**
   * Which cash account paid. Optional only because historical callers had no
   * concept of one — every live payment now originates from a disbursement
   * voucher, which always has it. Without it gl_project_events has no account
   * to resolve and books the credit to 1020 whatever actually paid, so a
   * reissued correction must carry the original's forward.
   */
  cashAccountId?: number | null
}) {
  loading.value = true
  clearError()
  const { user, error: authError } = await getAuthStore().getCurrentUser()
  if (authError || !user) { toast.error('User not authenticated.'); loading.value = false; return { success: false } }

  if (payload.amount <= 0) {
    toast.error('Payment amount must be positive.'); loading.value = false; return { success: false }
  }
  const { data: supplier, error: supplierError } = await supabase
    .from('suppliers').select('id, balance').eq('id', payload.supplierId).maybeSingle()
  if (supplierError || !supplier) {
    toast.error(`Supplier ${payload.supplierId} not found.`); loading.value = false; return { success: false }
  }

  // Received + on order − paid: a payment made ahead of delivery is valid.
  const outstanding = await fetchSupplierPayable(payload.supplierId)
  if (outstanding === null) {
    toast.error('Could not verify the supplier balance. Nothing was recorded.')
    loading.value = false; return { success: false }
  }
  if (payload.amount > outstanding + 0.005) {
    toast.error(`Payment (${payload.amount}) exceeds outstanding balance (${outstanding}).`)
    loading.value = false; return { success: false }
  }

  const year = new Date().getFullYear().toString()
  let remarks = payload.remarks || ''
  if (payload.referenceNo) remarks = `${remarks} | Ref: ${payload.referenceNo}`.replace(/^\s*\|\s*/, '')

  const { data: created, docNo: paymentNo, error: insertError } = await insertWithDocRetry<{ id: number }>(
    async () => {
      const { data: existingPayments } = await supabase
        .from('transactions')
        .select('reference_no')
        .like('reference_no', `SP-${year}-%`)
      return nextDocNumber((existingPayments ?? []).map(r => r.reference_no), `SP-${year}-`)
    },
    async (docNo) => supabase
      .from('transactions')
      .insert({
        reference_no: docNo, transaction_type: 'supplier_payment', status: 'recorded',
        supplier_id: payload.supplierId, payment_method: payload.paymentMethod || null,
        cash_account_id: payload.cashAccountId ?? null,
        subtotal: payload.amount, total_amount: payload.amount,
        paid_at: payload.valueDate || new Date().toISOString().slice(0, 10),
        remarks: remarks || null, created_by: user.id,
      })
      .select('id')
      .single(),
  )
  if (insertError || !created) {
    handleError(insertError, 'Failed to record supplier payment.')
    toast.error(insertError?.message || 'Failed to record supplier payment.')
    loading.value = false
    return { success: false }
  }

  const { error: balanceError } = await supabase
    .from('suppliers').update({ balance: (supplier.balance ?? 0) - payload.amount }).eq('id', payload.supplierId)
  if (balanceError) console.warn('reissueSupplierPayment: supplier balance update failed:', balanceError.message)

  // The cash leaves the account it is paid from. voidSupplierPayment gives a
  // payment's amount back to its cash account, so a correction that voided the
  // old payment (cash back) and records this one must take this amount out —
  // without it the account ended up higher by the corrected amount.
  if (payload.cashAccountId != null) {
    const { data: account } = await supabase
      .from('cash_accounts').select('balance').eq('id', payload.cashAccountId).maybeSingle()
    const { error: cashError } = account
      ? await supabase.from('cash_accounts')
        .update({ balance: (account.balance ?? 0) - payload.amount }).eq('id', payload.cashAccountId)
      : { error: { message: 'cash account not found' } }
    if (cashError) {
      console.warn('reissueSupplierPayment: cash account balance update failed:', cashError.message)
      toast.warning(`Payment ${paymentNo} recorded, but its cash account balance was not updated. Verify it manually.`)
    }
  }

  const { error: logError } = await supabase.from('logs').insert({
    created_by: user.id, action: 'supplier_payment',
    description: `${paymentNo} | supplier ${payload.supplierId} | ${payload.amount}`, module: 'finance', transaction_id: created.id,
  })
  if (logError) console.warn('reissueSupplierPayment: activity log insert failed:', logError.message)

  toast.success('Supplier payment recorded.')
  await Promise.all([fetchSupplierPayments(), fetchSupplierAP()])
  loading.value = false
  return { success: true, paymentId: created.id, paymentNo }
}

/**
 * Per-invoice AP aging.
 *
 * Nothing in the schema links a supplier_payment to the stock_in it settled,
 * but every payment raised from "Pay" names its PO in the remarks. So a payment
 * pays the invoice(s) whose PO / SI number it names (see
 * allocateSupplierPayments); only a payment that names none is spread over
 * the supplier's oldest unpaid invoices. A named payment never lands on a
 * different PO: whatever its invoice could not take is listed in apUnapplied
 * (paid twice, or no such invoice received) for the accountant to look at.
 * The page states this; keep that disclosure if this changes.
 *
 * Purchase orders still on order are listed too (stage 'ordered'), after the
 * received invoices, so they can be paid ahead of delivery. A payment naming
 * the PO lands on it; an unreferenced payment reaches one only once every
 * received invoice of that supplier is paid.
 */
export async function fetchAPAging() {
  loading.value = true
  clearError()
  try {
    const { rows, unapplied } = await computeAPAging()
    apAging.value = rows
    apUnapplied.value = unapplied
    return rows
  } catch (err) {
    handleError(err, 'Failed to compute supplier aging')
    apAging.value = []
    apUnapplied.value = []
    return []
  } finally {
    loading.value = false
  }
}

/**
 * The aging itself, for every supplier or one. Throws on a failed read.
 * Shared by the Supplier Payments page and the voucher's rounding check, so
 * "what is still open on a PO" is one calculation.
 */
async function computeAPAging(supplierId?: number): Promise<{ rows: APAgingRow[]; unapplied: APUnappliedPayment[] }> {
  // Paged past PostgREST's 1,000-row cap; id last keeps the pages stable.
  const [invoiceRows, paymentRows] = await Promise.all([
    fetchAllRows<any>(() => {
      let q = supabase.from('transactions')
        .select('id, transaction_type, reference_no, si_no, po_no, remarks, supplier_id, total_amount, created_at, paid_at, supplier:supplier_id(name)')
        .or(payablePurchaseDocs)
        .not('supplier_id', 'is', null)
      if (supplierId != null) q = q.eq('supplier_id', supplierId)
      return q.order('id')
    }),
    fetchAllRows<any>(() => {
      let q = supabase.from('transactions')
        .select('id, reference_no, supplier_id, total_amount, remarks, paid_at, created_at, supplier:supplier_id(name)')
        .eq('transaction_type', 'supplier_payment').neq('status', 'voided')
        .not('supplier_id', 'is', null)
      if (supplierId != null) q = q.eq('supplier_id', supplierId)
      return q.order('id')
    }),
  ])

  const invoices = invoiceRows
    .map((r) => {
      // An ordered PO's number is still its reference_no (po_no is only
      // filled when it is received), and it has no receipt number yet.
      const ordered = r.transaction_type === 'purchase_order'
      return {
        transaction_id: r.id as number,
        stage: (ordered ? 'ordered' : 'received') as APAgingRow['stage'],
        reference_no: (ordered ? null : r.si_no ?? r.reference_no ?? null) as string | null,
        supplier_id: r.supplier_id as number,
        supplier_name: (r.supplier?.name ?? null) as string | null,
        po_no: (r.po_no ?? (ordered ? r.reference_no : null) ?? null) as string | null,
        supplier_docs: supplierDocRefs(r.remarks),
        invoice_date: (ordered ? r.created_at : r.paid_at ?? r.created_at ?? '') as string,
        total_amount: Number(r.total_amount ?? 0),
      }
    })
    // Received invoices first, so a payment that names no PO settles real
    // bills before it is taken as an advance on an order.
    .sort((a, b) => Number(a.stage === 'ordered') - Number(b.stage === 'ordered')
      || a.invoice_date.localeCompare(b.invoice_date) || a.transaction_id - b.transaction_id)

  // Oldest payment first, so two payments on one PO fill it in date order.
  const payments = paymentRows
    .map((p) => ({
      supplier_id: p.supplier_id as number,
      supplier_name: (p.supplier?.name ?? null) as string | null,
      payment_no: (p.reference_no ?? null) as string | null,
      amount: Number(p.total_amount ?? 0),
      remarks: (p.remarks ?? null) as string | null,
      date: (p.paid_at ?? p.created_at ?? '') as string,
      id: p.id as number,
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)

  const { paid, unapplied } = allocateSupplierPayments(invoices, payments)
  const supplierNames = new Map(payments.map((p) => [p.supplier_id, p.supplier_name]))

  const now = Date.now()
  const rows: APAgingRow[] = []
  invoices.forEach((invoice, i) => {
    const balance = Math.round((invoice.total_amount - paid[i]) * 100) / 100
    // Settled invoices drop out — this is an aging of what is still owed.
    if (balance <= 0.01) return
    const days = invoice.invoice_date
      ? Math.max(0, Math.floor((now - new Date(invoice.invoice_date).getTime()) / 86400000))
      : 0
    rows.push({ ...invoice, paid: paid[i], balance, days_outstanding: days, bucket: apBucketFor(days) })
  })
  return {
    rows,
    unapplied: unapplied.map((u) => ({ ...u, supplier_name: supplierNames.get(u.supplier_id) ?? null })),
  }
}

/**
 * What the bills a voucher names are still owed: the open balance of this
 * supplier's received invoices and orders whose PO / SI number appears in
 * `text` (a supplier voucher's remarks carry them). `refs` lists the open
 * bills found; empty when the text names none that are open. Null when a read
 * fails, so the caller refuses rather than guessing.
 */
export async function fetchNamedBillsBalance(
  supplierId: number,
  text: string | null | undefined,
): Promise<{ refs: string[]; balance: number } | null> {
  const wanted = new Set(purchaseDocKeys(text))
  if (!wanted.size) return { refs: [], balance: 0 }
  try {
    const { rows } = await computeAPAging(supplierId)
    const named = rows.filter((row) =>
      [...purchaseDocKeys(row.po_no), ...purchaseDocKeys(row.reference_no)].some((key) => wanted.has(key)))
    return {
      refs: named.map((row) => row.po_no ?? row.reference_no ?? `#${row.transaction_id}`),
      balance: Math.round(named.reduce((sum, row) => sum + row.balance, 0) * 100) / 100,
    }
  } catch (err) {
    console.warn('fetchNamedBillsBalance: read failed:', err)
    return null
  }
}

export async function fetchSupplierAP() {
  loading.value = true
  clearError()
  try {
    // Paged (fetchAllRows throws on a failed page): supplier payments run at
    // ~50 a week, and past the 1,000 rows one read returns the missing ones
    // would silently show as still owed.
    const [docRows, paidRows, suppliersRows] = await Promise.all([
      fetchAllRows<any>(() => supabase.from('transactions').select('id, transaction_type, supplier_id, total_amount')
        .or(payablePurchaseDocs).order('id', { ascending: true })),
      fetchAllRows<any>(() => supabase.from('transactions').select('id, supplier_id, total_amount')
        .eq('transaction_type', 'supplier_payment').neq('status', 'voided').order('id', { ascending: true })),
      fetchAllRows<any>(() => supabase.from('suppliers').select('id, name, balance').order('id', { ascending: true })),
    ])
    const suppliersRes = { data: suppliersRows }

    const received = new Map<number, number>()
    const ordered = new Map<number, number>()
    for (const row of docRows) {
      if (row.supplier_id == null) continue
      const bucket = row.transaction_type === 'purchase_order' ? ordered : received
      bucket.set(row.supplier_id, (bucket.get(row.supplier_id) ?? 0) + (row.total_amount ?? 0))
    }
    const paid = new Map<number, number>()
    for (const row of paidRows) {
      if (row.supplier_id == null) continue
      paid.set(row.supplier_id, (paid.get(row.supplier_id) ?? 0) + (row.total_amount ?? 0))
    }

    const rows: SupplierAPRow[] = ((suppliersRes.data || []) as any[])
      .map((s) => {
        const totalReceived = received.get(s.id) ?? 0
        const totalOrdered = ordered.get(s.id) ?? 0
        const totalPaid = paid.get(s.id) ?? 0
        const cachedBalance = s.balance ?? null
        return {
          supplier_id: s.id,
          supplier_name: s.name,
          total_received: totalReceived,
          total_ordered: totalOrdered,
          total_paid: totalPaid,
          // Payable now includes what is on order (paid ahead of delivery).
          outstanding: Math.round((totalReceived + totalOrdered - totalPaid) * 100) / 100,
          cached_balance: cachedBalance,
          // The cache only ever tracked received less paid; compare like with like.
          has_drift: cachedBalance != null && Math.abs(totalReceived - totalPaid - cachedBalance) > 0.01,
        }
      })
      .filter((r) => r.total_received > 0 || r.total_ordered > 0 || r.total_paid > 0 || (r.cached_balance ?? 0) !== 0)

    supplierAP.value = rows
    return rows
  } catch (err) {
    handleError(err, 'Failed to fetch supplier AP')
    return []
  } finally {
    loading.value = false
  }
}
