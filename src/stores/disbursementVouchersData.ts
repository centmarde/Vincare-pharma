import { computed, ref } from 'vue'
import type { Ref } from 'vue'
import { defineStore } from 'pinia'
import { supabase } from '@/lib/supabase'
import { useToast } from 'vue-toastification'
import { useAuthUserStore } from '@/stores/authUser'
import { generateNextNumber, insertWithDocRetry, getErrorMessage, formatCurrency } from '@/utils/helpers'
import type { ExpenseCategory, ExpenseDepartment } from '@/stores/financeData'
import { fetchAllRows, fetchAllRowsForIds } from '@/stores/shared/paging'
import { fetchNamedBillsBalance, fetchSupplierPayable } from '@/stores/finance/payables'
import { supplierRoundingMethod } from '@/stores/finance/types'

// Disbursement Vouchers: draft ──print──> printed ──record──> recorded (or cancelled).
// A voucher never moves money or posts to the GL — only its particulars do, at the
// record step, as ordinary `expense` transactions. Writing them as expenses any
// earlier would be the premature-state-marker bug class. Not atomic (JS-over-RPC):
// recordVoucherExpenses rolls back its own rows so a retry can't double-record.

export type VoucherStatus = 'draft' | 'printed' | 'recorded' | 'cancelled'

// The four signature blocks, shared by the form and the printed voucher so the
// two can't drift. `field` is the finance_details column holding the typed name.
// THREE signatories, not four. "Received by" was dropped at the accountant's
// request: its box on the printed voucher is now reserved for the RECORDED
// stamp, and receipt of payment is already signed for in section D at the foot
// of the form, so the fourth box was duplicating it.
//
// `received_by_name` is deliberately left on VoucherSignatories and in the
// database — historical vouchers carry real values there and dropping the
// column would erase them. It simply has no input and no longer prints.
export const voucherSignatories = [
  { label: 'Prepared by', field: 'prepared_by_name' },
  { label: 'Checked by',  field: 'checked_by_name' },
  { label: 'Approved by', field: 'approved_by_name' },
] as const

/**
 * The typed name printed under each signature rule, so only the signature is
 * handwritten. Free text, NOT a user FK: a signatory is often not an app user
 * (an owner, a driver collecting payment, an external approver), and the name
 * on a signed voucher must stay exactly as printed even if a user is later
 * renamed or deactivated. Distinct from finance_details.printed_by, which is
 * the auth user who hit Print.
 */
export type VoucherSignatories = {
  prepared_by_name: string
  checked_by_name: string
  approved_by_name: string
  received_by_name: string
}

export type VoucherSignatoryField = keyof VoucherSignatories

export const emptySignatories = (): VoucherSignatories => ({
  prepared_by_name: '', checked_by_name: '', approved_by_name: '', received_by_name: '',
})

/**
 * The accounts a rebate is paid through: 6030 Computed Rebates when it is
 * earned, 1060 / 1070 Cash Advances – Rebates (and – Rebates Ads) when it is
 * paid in advance. Staff pay every rebate by voucher, In-House and Ethical
 * alike, so a voucher with one of these lines is what Rebate Payouts lists.
 */
export const rebateAccountCodes = ['6030', '1060', '1070'] as const
export const advanceRebateCodes = ['1060', '1070'] as const

export function isRebateAccount(code: string | null | undefined): boolean {
  return (rebateAccountCodes as readonly string[]).includes(code ?? '')
}

export type VoucherItemType = {
  id: number
  voucher_id: number
  particular: string
  category: ExpenseCategory
  department: ExpenseDepartment | null
  or_si_no: string | null
  amount: number
  expense_transaction_id: number | null
  /** The expense this line became, once recorded. Drives the RECORDED stamp. */
  expense_no: string | null
  expense_recorded_at: string | null
  /** The recorded expense's status — 'voided' once undone or corrected the old way. */
  expense_status: string | null
  /**
   * The expense that replaced this line's voided one. Corrections before
   * 2026-11-17 voided the expense and recorded a copy under a new number, and
   * the line kept pointing at the voided original.
   */
  corrected_expense_no: string | null
  /**
   * The expense's amount now. Since 2026-11-17 a correction changes the
   * expense in place, so it can differ from what the voucher was printed with.
   */
  expense_amount: number | null
}

export type VoucherType = {
  id: number
  created_at: string
  dv_no: string | null
  status: VoucherStatus
  voucher_date: string | null
  payee: string | null
  payee_address: string | null
  payee_tin: string | null
  check_no: string | null
  or_si_no: string | null
  remarks: string | null
  cash_account_id: number | null
  cash_account_name: string | null
  cash_account_institution: string | null
  cash_account_classification: string | null
  /**
   * Set when this voucher PAYS A SUPPLIER rather than booking expenses.
   *
   * It changes what recording the voucher produces: supplier_payment
   * transactions charged to 2010 Accounts Payable, instead of expense
   * transactions charged to whatever account each line picked. That is what
   * moves the supplier's outstanding balance and lets the AP page age it —
   * an expense row would leave the bill looking unpaid forever.
   */
  supplier_id: number | null
  supplier_name: string | null
  /**
   * The customer a REBATE voucher pays — the only link from a voucher to the
   * customer it is for, since the payee is free text ("DV2608093 BAYUGAN").
   * Set only on vouchers with a rebate line (see rebateAccountCodes); it has
   * no effect on the ledger. Every query that totals a customer's documents
   * filters by transaction_type, so a voucher here never counts as AR.
   */
  customer_id: number | null
  customer_name: string | null
  customer_department: string | null
  total_amount: number
  printed_at: string | null
  print_count: number
  created_by: string | null
  signatories: VoucherSignatories
  items: VoucherItemType[]
}

export type VoucherItemInput = {
  particular: string
  category: ExpenseCategory
  department: ExpenseDepartment | null
  amount: number
}

export type VoucherInput = {
  payee: string
  payee_address: string
  payee_tin: string
  voucher_date: string
  cash_account_id: number
  /** null = an ordinary expense voucher; set = this voucher pays that supplier. */
  supplier_id: number | null
  /** The customer a rebate voucher is for; null on anything else. */
  customer_id: number | null
  check_no: string
  // One receipt per voucher — one payee, one payment, so the OR/SI number sits
  // on the header (and prints in section D) rather than per particular.
  or_si_no: string
  remarks: string
  signatories: VoucherSignatories
  items: VoucherItemInput[]
}

// disbursement_voucher_items has TWO FKs back to transactions (voucher_id and
// expense_transaction_id), so a bare `disbursement_voucher_items(*)` embed is
// ambiguous and PostgREST rejects it with PGRST201. The FK must be named.
/** A supplier voucher not yet recorded (see fetchOpenSupplierVouchers). */
export type OpenSupplierVoucher = { id: number; dv_no: string | null; status: 'draft' | 'printed'; amount: number }

const voucherSelect = `
  *,
  cash_account:cash_account_id(name, institution, classification),
  supplier:supplier_id(name),
  customer:customer_id(name, department),
  finance_details(*),
  items:disbursement_voucher_items!disbursement_voucher_items_voucher_id_fkey(
    *,
    expense:expense_transaction_id(expense_no, created_at, status, total_amount)
  )
`

/** The voucher a document (expense or supplier payment) was recorded from, and its cheque number. */
export type VoucherCheque = { voucherId: number; dvNo: string | null; checkNo: string | null }

/**
 * Which voucher (if any) an expense or supplier payment was recorded from,
 * with its cheque number. The cheque number lives on the VOUCHER
 * (`finance_details.check_no`), not on the document. `error` is set when the read failed: callers must not treat that
 * as "no voucher". Plain function so the change-request applier shares it.
 */
export async function voucherChequeFor(
  documentId: number,
): Promise<{ voucher: VoucherCheque | null; error?: string }> {
  const { data, error } = await supabase
    .from('disbursement_voucher_items')
    .select('voucher_id, voucher:voucher_id(dv_no, finance_details(check_no))')
    .eq('expense_transaction_id', documentId)
    .limit(1)
    .maybeSingle()
  if (error) return { voucher: null, error: getErrorMessage(error) || 'Could not read the voucher.' }
  if (!data?.voucher_id) return { voucher: null }
  const voucher = (data as any).voucher
  const details = Array.isArray(voucher?.finance_details) ? voucher.finance_details[0] : voucher?.finance_details
  return {
    voucher: {
      voucherId: Number(data.voucher_id),
      dvNo: voucher?.dv_no ?? null,
      checkNo: details?.check_no ?? null,
    },
  }
}

export const useDisbursementVouchersStore = defineStore('disbursementVouchers', () => {
  const toast = useToast()
  const authStore = useAuthUserStore()

  const vouchers: Ref<VoucherType[]> = ref([])
  const loading = ref(false)
  const error: Ref<string> = ref('')

  const isLoading = computed(() => loading.value)
  const hasError = computed(() => error.value !== '')

  function handleError(err: unknown, defaultMessage: string) {
    error.value = getErrorMessage(err) || defaultMessage
  }
  function clearError() { error.value = '' }

  function mapItem(row: any): VoucherItemType {
    return {
      id: row.id,
      voucher_id: row.voucher_id,
      particular: row.particular,
      category: row.category,
      department: row.department ?? null,
      or_si_no: row.or_si_no ?? null,
      amount: Number(row.amount ?? 0),
      expense_transaction_id: row.expense_transaction_id ?? null,
      expense_no: row.expense?.expense_no ?? null,
      expense_recorded_at: row.expense?.created_at ?? null,
      expense_status: row.expense?.status ?? null,
      corrected_expense_no: null,
      expense_amount: row.expense?.total_amount == null ? null : Number(row.expense.total_amount),
    }
  }

  /**
   * Fill `corrected_expense_no` on lines whose expense was voided by an
   * approved edit: the replacement's number, from the change request. A
   * failed lookup leaves the lines as they are — this is a label, not data.
   */
  async function attachCorrections(list: VoucherType[]) {
    const voidedIds = [...new Set(list.flatMap((v) => v.items)
      .filter((line) => line.expense_status === 'voided' && line.expense_transaction_id != null)
      .map((line) => line.expense_transaction_id as number))]
    if (!voidedIds.length) return list
    try {
      const rows = await fetchAllRowsForIds<{ transaction_id: number; from_transaction_no: string | null; to_transaction_no: string | null }>(
        voidedIds,
        (batch) => supabase
          .from('change_requests')
          .select('id, transaction_id, from_transaction_no, to_transaction_no')
          .in('transaction_id', batch)
          .eq('request_type', 'edit')
          .eq('status', 'approved')
          .order('id', { ascending: true }),
      )
      // A second request on the same voided original was a mistaken duplicate
      // whose copy was voided in turn: the copy still standing is the
      // replacement, else the first one (the Expenses page uses the same rule).
      const candidates = new Map<number, string[]>()
      for (const r of rows) {
        if (r.to_transaction_no && r.to_transaction_no !== r.from_transaction_no) {
          candidates.set(r.transaction_id, [...(candidates.get(r.transaction_id) ?? []), r.to_transaction_no])
        }
      }
      const copyNos = [...new Set([...candidates.values()].flat())]
      const voidedCopies = new Set<string>()
      if (copyNos.length) {
        const { data: copies } = await supabase
          .from('transactions').select('expense_no, status').eq('transaction_type', 'expense').in('expense_no', copyNos)
        for (const c of copies ?? []) if (c.status === 'voided' && c.expense_no) voidedCopies.add(c.expense_no)
      }
      const replacement = new Map<number, string>()
      for (const [originalId, nos] of candidates) {
        replacement.set(originalId, nos.find((no) => !voidedCopies.has(no)) ?? nos[0])
      }
      for (const voucher of list) {
        for (const line of voucher.items) {
          if (line.expense_transaction_id != null) {
            line.corrected_expense_no = replacement.get(line.expense_transaction_id) ?? null
          }
        }
      }
    } catch (err) {
      console.warn('attachCorrections: could not read the corrections:', err)
    }
    return list
  }

  function mapVoucher(row: any): VoucherType {
    const details = row.finance_details ?? {}
    const account = row.cash_account ?? {}
    return {
      id: row.id,
      created_at: row.created_at,
      dv_no: row.dv_no,
      status: (row.status ?? 'draft') as VoucherStatus,
      voucher_date: row.paid_at,
      supplier_id: row.supplier_id ?? null,
      supplier_name: row.supplier?.name ?? null,
      customer_id: row.customer_id ?? null,
      customer_name: row.customer?.name ?? null,
      customer_department: row.customer?.department ?? null,
      payee: details.paid_to ?? null,
      payee_address: details.payee_address ?? null,
      payee_tin: details.payee_tin ?? null,
      check_no: details.check_no ?? null,
      or_si_no: details.or_si_no ?? null,
      remarks: row.remarks,
      cash_account_id: row.cash_account_id,
      cash_account_name: account.name ?? null,
      cash_account_institution: account.institution ?? null,
      cash_account_classification: account.classification ?? null,
      total_amount: Number(row.total_amount ?? 0),
      printed_at: details.printed_at ?? null,
      print_count: details.print_count ?? 0,
      created_by: row.created_by,
      signatories: {
        prepared_by_name: details.prepared_by_name ?? '',
        checked_by_name: details.checked_by_name ?? '',
        approved_by_name: details.approved_by_name ?? '',
        received_by_name: details.received_by_name ?? '',
      },
      // Aliased to `items` in voucherSelect; sorted by id so the printed
      // particulars keep the order they were entered in.
      items: (row.items ?? []).map(mapItem).sort((a: VoucherItemType, b: VoucherItemType) => a.id - b.id),
    }
  }

  async function fetchVouchers() {
    loading.value = true
    clearError()
    try {
      // Every page, not the first 1000: the register's totals and the printed
      // list are filtered from this, so a cut-off response would understate
      // them without any error.
      const data = await fetchAllRows<any>(() => supabase
        .from('transactions')
        .select(voucherSelect)
        .eq('transaction_type', 'disbursement_voucher')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }))
      vouchers.value = await attachCorrections(data.map(mapVoucher))
      return vouchers.value
    } catch (err) {
      handleError(err, 'Failed to fetch disbursement vouchers')
      return []
    } finally {
      loading.value = false
    }
  }

  async function fetchVoucherById(id: number) {
    clearError()
    try {
      const { data, error: fetchError } = await supabase
        .from('transactions')
        .select(voucherSelect)
        .eq('id', id)
        .maybeSingle()
      if (fetchError) throw fetchError
      if (!data) return null
      const [voucher] = await attachCorrections([mapVoucher(data)])
      return voucher
    } catch (err) {
      handleError(err, 'Failed to load voucher')
      return null
    }
  }

  // Voucher totals are the sum of the particulars, never typed by hand.
  function sumItems(items: VoucherItemInput[]): number {
    return items.reduce((total, line) => total + (Number(line.amount) || 0), 0)
  }

  // Creates a DRAFT voucher. No cash movement, no expense rows, no GL — this is
  // paper only until it is printed, signed and recorded.
  async function createVoucher(payload: VoucherInput) {
    loading.value = true
    clearError()

    const { user, error: authError } = await authStore.getCurrentUser()
    if (authError || !user) {
      toast.error('User not authenticated.'); loading.value = false; return { success: false }
    }
    if (!payload.items.length) {
      toast.error('A voucher needs at least one particular.'); loading.value = false; return { success: false }
    }

    const total = sumItems(payload.items)
    const year = new Date().getFullYear().toString()

    const { data: created, docNo, error: insertError } = await insertWithDocRetry<{ id: number }>(
      () => generateNextNumber('dv_no', `DV-${year}-`),
      async (dvNo) => supabase
        .from('transactions')
        .insert({
          dv_no: dvNo,
          transaction_type: 'disbursement_voucher',
          status: 'draft',
          paid_at: payload.voucher_date,
          subtotal: total,
          total_amount: total,
          cash_account_id: payload.cash_account_id,
          supplier_id: payload.supplier_id,
          customer_id: payload.customer_id,
          remarks: payload.remarks || null,
          created_by: user.id,
        })
        .select('id')
        .single(),
    )
    if (insertError || !created) {
      handleError(insertError, 'Failed to create voucher.')
      toast.error(getErrorMessage(insertError) || 'Failed to create voucher.')
      loading.value = false
      return { success: false }
    }

    const ok = await writeVoucherDetails(created.id, payload)
    if (!ok) {
      await rollbackVoucher(created.id)
      loading.value = false
      return { success: false }
    }

    await logVoucher(user.id, 'voucher_create', `${docNo} | ${payload.payee} | ${total}`, created.id)
    toast.success(`Voucher ${docNo} created as draft.`)
    await fetchVouchers()
    loading.value = false
    return { success: true, voucherId: created.id, dvNo: docNo }
  }

  // finance_details (payee/TIN/check no) + the particulars. Shared by create
  // and update so the two can't drift apart.
  async function writeVoucherDetails(voucherId: number, payload: VoucherInput) {
    const { error: detailsError } = await supabase
      .from('finance_details')
      .upsert({
        transaction_id: voucherId,
        paid_to: payload.payee || null,
        payee_address: payload.payee_address || null,
        payee_tin: payload.payee_tin || null,
        check_no: payload.check_no || null,
        or_si_no: payload.or_si_no || null,
        prepared_by_name: payload.signatories.prepared_by_name || null,
        checked_by_name: payload.signatories.checked_by_name || null,
        approved_by_name: payload.signatories.approved_by_name || null,
        received_by_name: payload.signatories.received_by_name || null,
      }, { onConflict: 'transaction_id' })
    if (detailsError) {
      handleError(detailsError, 'Failed to save voucher details.')
      toast.error(getErrorMessage(detailsError) || 'Failed to save voucher details.')
      return false
    }

    const { error: itemsError } = await supabase
      .from('disbursement_voucher_items')
      .insert(payload.items.map((line) => ({
        voucher_id: voucherId,
        particular: line.particular,
        category: line.category,
        department: line.department,
        // Denormalized from the header onto every line, so the expense rows
        // spawned at record time each carry the voucher's receipt number.
        or_si_no: payload.or_si_no || null,
        amount: line.amount,
      })))
    if (itemsError) {
      handleError(itemsError, 'Failed to save voucher particulars.')
      toast.error(getErrorMessage(itemsError) || 'Failed to save voucher particulars.')
      return false
    }
    return true
  }

  // A voucher with no particulars is not a document — clean it up rather than
  // leave a numbered header that looks real.
  async function rollbackVoucher(voucherId: number) {
    await supabase.from('disbursement_voucher_items').delete().eq('voucher_id', voucherId)
    await supabase.from('finance_details').delete().eq('transaction_id', voucherId)
    await supabase.from('transactions').delete().eq('id', voucherId)
  }

  // Editable ONLY while draft. Once printed the paper is out for signature, so
  // the document is immutable — correct it by cancelling and issuing a new DV.
  async function updateVoucher(voucherId: number, payload: VoucherInput) {
    loading.value = true
    clearError()

    const current = await fetchVoucherById(voucherId)
    if (!current) { toast.error('Voucher not found.'); loading.value = false; return { success: false } }
    // Draft or printed may be edited; recorded may not — that one has expenses
    // and ledger entries behind it, so it is corrected by change request
    // (reverse + reissue), never by rewriting the document in place.
    if (current.status !== 'draft' && current.status !== 'printed') {
      toast.error(`Voucher ${current.dv_no} has been ${current.status} and can no longer be edited. File a change request instead.`)
      loading.value = false
      return { success: false }
    }

    const total = sumItems(payload.items)
    const { error: updateError } = await supabase
      .from('transactions')
      .update({
        paid_at: payload.voucher_date,
        subtotal: total,
        total_amount: total,
        cash_account_id: payload.cash_account_id,
        supplier_id: payload.supplier_id,
        customer_id: payload.customer_id,
        remarks: payload.remarks || null,
        // Editing a PRINTED voucher sends it back to draft, so it has to be
        // printed again before it can be recorded. Without this the signed
        // paper copy and the recorded figures could differ with nothing
        // showing it — the print-before-record gate would be satisfied by a
        // print of the OLD numbers. print_count is untouched, so that reprint
        // is correctly marked COPY 2.
        status: 'draft',
      })
      .eq('id', voucherId)
      .in('status', ['draft', 'printed'])
    if (updateError) {
      handleError(updateError, 'Failed to update voucher.')
      toast.error(getErrorMessage(updateError) || 'Failed to update voucher.')
      loading.value = false
      return { success: false }
    }

    if (current.status === 'printed') {
      toast.info(`Voucher ${current.dv_no} was edited after printing — print it again before recording.`)
    }

    // Particulars are replaced wholesale — simpler than diffing, and safe
    // because nothing references them until the voucher is recorded.
    await supabase.from('disbursement_voucher_items').delete().eq('voucher_id', voucherId)
    const ok = await writeVoucherDetails(voucherId, payload)
    loading.value = false
    if (!ok) return { success: false }

    toast.success('Voucher updated.')
    await fetchVouchers()
    return { success: true }
  }

  // Stamps the print. First print moves draft -> printed and locks the voucher;
  // every print after that is a reprint and the printed copy must say so.
  // Returns the copy number so the print view can render the REPRINTED mark.
  async function markPrinted(voucherId: number) {
    clearError()
    const { user, error: authError } = await authStore.getCurrentUser()
    if (authError || !user) { toast.error('User not authenticated.'); return { success: false } }

    const current = await fetchVoucherById(voucherId)
    if (!current) { toast.error('Voucher not found.'); return { success: false } }
    if (current.status === 'cancelled') {
      toast.error('This voucher was cancelled and cannot be printed.')
      return { success: false }
    }

    // WARN at print, BLOCK at record. The preparer sees the problem while the
    // voucher is still a draft they can fix, but printing is not refused —
    // the balance can legitimately move between printing and recording, and
    // refusing here would block a voucher that will be perfectly valid by the
    // time it is signed. recordVoucherExpenses does the hard check.
    if (current.supplier_id) {
      const outstanding = await fetchSupplierOutstanding(current.supplier_id)
      if (outstanding !== null && current.total_amount > outstanding + 0.005) {
        toast.warning(
          `This voucher pays ${formatCurrency(current.total_amount)} but `
          + `${current.supplier_name ?? 'the supplier'} can only be paid ${formatCurrency(outstanding)} (received and on-order purchases, less payments). `
          + 'If the supplier rounded the bill up, settle the difference when recording; otherwise it will be refused.',
        )
      }
    }

    const copyNo = (current.print_count ?? 0) + 1
    // printed_at/printed_by record the ORIGINAL print — the moment the document
    // was committed to paper. Reprints bump the counter but must not overwrite
    // who first printed it, or the audit trail loses the original.
    const printPatch: Record<string, unknown> = { print_count: copyNo }
    if (!current.printed_at) {
      printPatch.printed_at = new Date().toISOString()
      printPatch.printed_by = user.id
    }

    const { error: detailsError } = await supabase
      .from('finance_details')
      .update(printPatch)
      .eq('transaction_id', voucherId)
    if (detailsError) {
      handleError(detailsError, 'Failed to record the print.')
      toast.error(getErrorMessage(detailsError) || 'Failed to record the print.')
      return { success: false }
    }

    if (current.status === 'draft') {
      const { error: statusError } = await supabase
        .from('transactions')
        .update({ status: 'printed' })
        .eq('id', voucherId)
        .eq('status', 'draft')
      if (statusError) {
        handleError(statusError, 'Failed to lock the voucher after printing.')
        toast.error(getErrorMessage(statusError) || 'Failed to lock the voucher after printing.')
        return { success: false }
      }
    }

    await logVoucher(
      user.id,
      copyNo === 1 ? 'voucher_print' : 'voucher_reprint',
      `${current.dv_no} | copy ${copyNo}`,
      voucherId,
    )
    await fetchVouchers()
    return { success: true, copyNo, isReprint: copyNo > 1 }
  }

  /**
   * What a supplier can still be paid: goods received plus purchase orders on
   * order (suppliers are mostly paid before delivery), less payments made.
   * The same figure as the Supplier Payments page (fetchSupplierPayable).
   * Null on a read failure, so the caller refuses.
   */
  function fetchSupplierOutstanding(supplierId: number): Promise<number | null> {
    return fetchSupplierPayable(supplierId)
  }

  /**
   * Whether a supplier voucher pays a different amount from the bills it
   * names — usually because the supplier rounded the bill to the nearest
   * 10 / 100 while the system holds the canvassed total. `difference` =
   * billed − paid (> 0 = paying less). Null when it is not a supplier voucher,
   * names no open bill, or matches; `{ error }` when the balance can't be read.
   */
  async function fetchVoucherBillDifference(voucher: Pick<VoucherType, 'supplier_id' | 'remarks' | 'total_amount'>):
    Promise<{ refs: string[]; billed: number; paid: number; difference: number } | { error: string } | null> {
    if (voucher.supplier_id == null) return null
    const named = await fetchNamedBillsBalance(voucher.supplier_id, voucher.remarks)
    if (!named) return { error: 'Could not read the balance of the bills this voucher pays.' }
    if (!named.refs.length) return null
    const difference = Math.round((named.balance - voucher.total_amount) * 100) / 100
    if (Math.abs(difference) < 0.005) return null
    return { refs: named.refs, billed: named.balance, paid: voucher.total_amount, difference }
  }

  // THE GATE the accountant asked for: expenses cannot be recorded until the
  // voucher has been printed and signed. Each particular becomes an ordinary
  // `expense` transaction, and cash is deducted ONCE for the voucher total
  // (one voucher = one payment = one check).
  //
  // settleRounding: the supplier rounded the bill, so the cheque differs from
  // the bills the voucher names. Besides the payment, one supplier_rounding
  // row closes those bills for the difference (no cash; the ledger books it
  // to 1040 Inventory). Without it, paying less leaves the rest open.
  async function recordVoucherExpenses(voucherId: number, options: { settleRounding?: boolean } = {}) {
    loading.value = true
    clearError()

    const { user, error: authError } = await authStore.getCurrentUser()
    if (authError || !user) { toast.error('User not authenticated.'); loading.value = false; return { success: false } }

    const voucher = await fetchVoucherById(voucherId)
    if (!voucher) { toast.error('Voucher not found.'); loading.value = false; return { success: false } }

    if (voucher.status === 'recorded') {
      toast.info('This voucher has already been recorded.'); loading.value = false; return { success: false }
    }
    if (voucher.status !== 'printed') {
      toast.error('Print the voucher first — expenses can only be recorded against a printed, signed voucher.')
      loading.value = false
      return { success: false }
    }
    if (!voucher.items.length) {
      toast.error('This voucher has no particulars to record.'); loading.value = false; return { success: false }
    }
    if (!voucher.cash_account_id) {
      toast.error('This voucher has no cash account to pay from.'); loading.value = false; return { success: false }
    }

    // One payment, so one balance check against the voucher total rather than
    // per-particular. A half-funded voucher must not half-record.
    const { data: account, error: accountError } = await supabase
      .from('cash_accounts').select('balance').eq('id', voucher.cash_account_id).maybeSingle()
    if (accountError || !account) {
      toast.error('Cash account not found.'); loading.value = false; return { success: false }
    }
    if (voucher.total_amount > account.balance + 0.005) {
      toast.error(`Insufficient balance in the selected account (available: ${account.balance}).`)
      loading.value = false
      return { success: false }
    }

    // Supplier vouchers: block paying more than the supplier is owed. Checked
    // HERE, at the moment money is actually booked, not at print time —
    // a voucher can sit printed and signed for days while other payments or
    // receipts move the balance, so the figure that matters is today's. The
    // form warns at print so the preparer sees it while it is still editable.
    // Re-read now, not trusted from the confirmation: the figure that counts
    // is the balance at the moment of recording.
    let rounding: { refs: string[]; difference: number } | null = null
    if (options.settleRounding && voucher.supplier_id) {
      const found = await fetchVoucherBillDifference(voucher)
      if (found && 'error' in found) {
        toast.error(`${found.error} Nothing was recorded.`); loading.value = false; return { success: false }
      }
      rounding = found
    }

    if (voucher.supplier_id) {
      const outstanding = await fetchSupplierOutstanding(voucher.supplier_id)
      if (outstanding === null) {
        toast.error('Could not verify the supplier balance. Nothing was recorded.')
        loading.value = false
        return { success: false }
      }
      // A rounded-UP bill raises what is owed by the difference.
      const roundedUp = rounding && rounding.difference < 0 ? -rounding.difference : 0
      if (voucher.total_amount > outstanding + roundedUp + 0.005) {
        toast.error(
          `This voucher pays ${formatCurrency(voucher.total_amount)} but `
          + `${voucher.supplier_name ?? 'the supplier'} can only be paid ${formatCurrency(outstanding)} (received and on-order purchases, less payments). `
          + 'Cancel it and issue a new voucher for the correct amount.',
        )
        loading.value = false
        return { success: false }
      }
    }

    const year = new Date().getFullYear().toString()
    const createdIds: number[] = []

    // Mirrors what the old Add Expense dialog derived: paying out of a petty
    // cash fund is 'petty_cash' regardless of anything else; otherwise a check
    // number on the voucher means it was paid by cheque.
    const paymentMethod = voucher.cash_account_classification === 'PETTY_CASH'
      ? 'petty_cash'
      : (voucher.check_no ? 'cheque' : null)

    // A supplier voucher produces supplier_payment rows on the SHARED SP series
    // instead of expenses. That is what moves the supplier's outstanding
    // balance (fetchSupplierAP nets stock_in against supplier_payment) and what
    // makes gl_project_events book DR 2010 / CR cash rather than
    // DR <expense account> / CR cash.
    const isSupplierVoucher = voucher.supplier_id !== null

    for (const line of voucher.items) {
      const { data: expense, error: insertError } = await insertWithDocRetry<{ id: number }>(
        () => isSupplierVoucher
          ? generateNextNumber('reference_no', `SP-${year}-`)
          : generateNextNumber('expense_no', `EXP-${year}-`, ['reference_no']),
        async (docNo) => supabase
          .from('transactions')
          .insert({
            ...(isSupplierVoucher
              ? { reference_no: docNo, transaction_type: 'supplier_payment', supplier_id: voucher.supplier_id }
              : { expense_no: docNo, transaction_type: 'expense' }),
            status: 'recorded',
            payment_method: paymentMethod,
            subtotal: line.amount,
            total_amount: line.amount,
            paid_at: voucher.voucher_date ?? new Date().toISOString().slice(0, 10),
            // The voucher's single header remark is the purpose of the whole
            // disbursement, so it becomes each expense's description. Lines no
            // longer carry their own text; `particular` is the category title,
            // which is the fallback when no remark was written.
            remarks: voucher.remarks || line.particular,
            // Carried on every row, unlike the old standalone
            // in-page payment dialog (now removed) which never set it — that
            // left the GL
            // projector with no cash account to resolve, defaulting every
            // supplier payment to 1020, and never moved any cash balance.
            cash_account_id: voucher.cash_account_id,
            created_by: user.id,
          })
          .select('id')
          .single(),
      )
      if (insertError || !expense) {
        await rollbackRecordedExpenses(createdIds)
        handleError(insertError, 'Failed to record the voucher expenses.')
        toast.error(`${getErrorMessage(insertError) || 'Failed to record the voucher expenses.'} No expenses were recorded.`)
        loading.value = false
        return { success: false }
      }
      createdIds.push(expense.id)

      // Payee/OR details come from the voucher header — one payee per voucher.
      const { error: detailsError } = await supabase.from('finance_details').insert({
        transaction_id: expense.id,
        // A supplier payment settles Accounts Payable whatever the line said,
        // so record that rather than an expense account it was never charged
        // to. The GL does not read this for supplier_payment rows — its own
        // projector loop hardcodes 2010 — but the Expenses register and any
        // report reading finance_details would otherwise mislabel it.
        category: isSupplierVoucher ? '2010' : line.category,
        department: line.department,
        paid_to: voucher.supplier_name ?? voucher.payee,
        or_si_no: line.or_si_no ?? voucher.or_si_no,
      })
      if (detailsError) {
        await rollbackRecordedExpenses(createdIds)
        handleError(detailsError, 'Failed to record the voucher expenses.')
        toast.error(`${getErrorMessage(detailsError)} No expenses were recorded.`)
        loading.value = false
        return { success: false }
      }

      const { error: linkError } = await supabase
        .from('disbursement_voucher_items')
        .update({ expense_transaction_id: expense.id })
        .eq('id', line.id)
      if (linkError) {
        await rollbackRecordedExpenses(createdIds)
        handleError(linkError, 'Failed to link the voucher to its expenses.')
        toast.error(`${getErrorMessage(linkError)} No expenses were recorded.`)
        loading.value = false
        return { success: false }
      }
    }

    // The rounding settlement, after the payment rows so it is rolled back
    // with them. Names the bills (for the aging) and the voucher.
    if (rounding) {
      const roundingNote = `Supplier rounding on ${voucher.dv_no ?? `voucher #${voucher.id}`}: ${rounding.refs.join(', ')}`
      const { data: adjustment, error: adjustmentError } = await insertWithDocRetry<{ id: number }>(
        () => generateNextNumber('reference_no', `SP-${year}-`),
        async (docNo) => supabase
          .from('transactions')
          .insert({
            reference_no: docNo,
            transaction_type: 'supplier_payment',
            supplier_id: voucher.supplier_id,
            status: 'recorded',
            payment_method: supplierRoundingMethod,
            subtotal: rounding.difference,
            total_amount: rounding.difference,
            paid_at: voucher.voucher_date ?? new Date().toISOString().slice(0, 10),
            remarks: roundingNote,
            cash_account_id: null,
            created_by: user.id,
          })
          .select('id')
          .single(),
      )
      const { error: adjustmentDetailsError } = adjustment
        ? await supabase.from('finance_details').insert({
          transaction_id: adjustment.id,
          category: '1040',
          paid_to: voucher.supplier_name ?? voucher.payee,
        })
        : { error: null }
      if (adjustment) createdIds.push(adjustment.id)
      if (adjustmentError || !adjustment || adjustmentDetailsError) {
        await rollbackRecordedExpenses(createdIds)
        handleError(adjustmentError ?? adjustmentDetailsError, 'Failed to record the rounding difference.')
        toast.error(`${getErrorMessage(adjustmentError ?? adjustmentDetailsError) || 'Failed to record the rounding difference.'} Nothing was recorded.`)
        loading.value = false
        return { success: false }
      }
    }

    // Only now does money actually move. Best-effort, matching recordExpense.
    const { error: balanceError } = await supabase
      .from('cash_accounts')
      .update({ balance: account.balance - voucher.total_amount })
      .eq('id', voucher.cash_account_id)
    if (balanceError) console.warn('recordVoucherExpenses: cash account balance update failed:', balanceError.message)

    const { error: statusError } = await supabase
      .from('transactions')
      .update({ status: 'recorded' })
      .eq('id', voucherId)
      .eq('status', 'printed')
    if (statusError) console.warn('recordVoucherExpenses: voucher status update failed:', statusError.message)

    const recordedCount = voucher.items.length
    const roundingText = rounding ? ` | rounding ${rounding.difference}` : ''
    await logVoucher(user.id, 'voucher_record', `${voucher.dv_no} | ${recordedCount} expense(s) | ${voucher.total_amount}${roundingText}`, voucherId)
    toast.success(`${recordedCount} expense${recordedCount === 1 ? '' : 's'} recorded from ${voucher.dv_no}`
      + (rounding ? `; the ${formatCurrency(Math.abs(rounding.difference))} rounding difference was settled.` : '.'))
    await fetchVouchers()
    loading.value = false
    return { success: true, expenseIds: createdIds }
  }

  // A partially-recorded voucher would double-count on retry, so undo whatever
  // landed before the failure and leave the voucher at 'printed' to try again.
  async function rollbackRecordedExpenses(expenseIds: number[]) {
    if (!expenseIds.length) return
    await supabase.from('disbursement_voucher_items')
      .update({ expense_transaction_id: null }).in('expense_transaction_id', expenseIds)
    await supabase.from('finance_details').delete().in('transaction_id', expenseIds)
    await supabase.from('transactions').delete().in('id', expenseIds)
  }

  // Cancelling a recorded voucher would strand real expenses, so it is blocked
  // — void those through the existing expense change-request flow instead.
  async function cancelVoucher(voucherId: number, reason: string) {
    loading.value = true
    clearError()
    const { user, error: authError } = await authStore.getCurrentUser()
    if (authError || !user) { toast.error('User not authenticated.'); loading.value = false; return { success: false } }

    const voucher = await fetchVoucherById(voucherId)
    if (!voucher) { toast.error('Voucher not found.'); loading.value = false; return { success: false } }
    if (voucher.status === 'recorded') {
      toast.error('This voucher is already recorded. Void its expenses through a change request instead.')
      loading.value = false
      return { success: false }
    }

    const { error: cancelError } = await supabase
      .from('transactions')
      .update({ status: 'cancelled', remarks: reason ? `Cancelled: ${reason}` : voucher.remarks })
      .eq('id', voucherId)
      .neq('status', 'recorded')
    if (cancelError) {
      handleError(cancelError, 'Failed to cancel voucher.')
      toast.error(getErrorMessage(cancelError) || 'Failed to cancel voucher.')
      loading.value = false
      return { success: false }
    }

    await logVoucher(user.id, 'voucher_cancel', `${voucher.dv_no}${reason ? ` | ${reason}` : ''}`, voucherId)
    toast.success('Voucher cancelled.')
    await fetchVouchers()
    loading.value = false
    return { success: true }
  }

  // Which voucher (if any) an expense was recorded from — drives the DV chip on
  // the Expenses list. Batched by expense id rather than per row.
  async function fetchVoucherRefsForExpenses(expenseIds: number[]) {
    const refs = new Map<number, string>()
    if (!expenseIds.length) return refs
    const { data, error: fetchError } = await supabase
      .from('disbursement_voucher_items')
      .select('expense_transaction_id, voucher:voucher_id(dv_no)')
      .in('expense_transaction_id', expenseIds)
    if (fetchError) {
      handleError(fetchError, 'Failed to load voucher references')
      return refs
    }
    for (const row of (data ?? []) as any[]) {
      const dvNo = row.voucher?.dv_no
      if (row.expense_transaction_id && dvNo) refs.set(row.expense_transaction_id, dvNo)
    }
    return refs
  }

  /** The voucher a document came from + its cheque number (null = none; undefined = read failed). */
  async function fetchVoucherChequeFor(documentId: number) {
    const { voucher, error: lookupError } = await voucherChequeFor(documentId)
    if (lookupError) {
      handleError(lookupError, 'Failed to load the cheque number of the voucher')
      return undefined
    }
    return voucher
  }

  /**
   * Supplier vouchers raised but not yet recorded (draft / printed), by
   * supplier. They have not reduced the supplier's balance yet, so the aging
   * still shows those invoices as unpaid — Supplier Payments warns before a
   * second voucher is raised for the same bill.
   */
  async function fetchOpenSupplierVouchers() {
    const bySupplier = new Map<number, OpenSupplierVoucher[]>()
    const { data, error: fetchError } = await supabase
      .from('transactions')
      .select('id, dv_no, status, supplier_id, total_amount, created_at')
      .eq('transaction_type', 'disbursement_voucher')
      .in('status', ['draft', 'printed'])
      .not('supplier_id', 'is', null)
      .order('created_at', { ascending: true })
    if (fetchError) {
      handleError(fetchError, 'Failed to load open supplier vouchers')
      return bySupplier
    }
    for (const row of (data ?? []) as any[]) {
      const list = bySupplier.get(row.supplier_id) ?? []
      list.push({
        id: row.id,
        dv_no: row.dv_no ?? null,
        status: row.status as 'draft' | 'printed',
        amount: Number(row.total_amount ?? 0),
      })
      bySupplier.set(row.supplier_id, list)
    }
    return bySupplier
  }

  /**
   * Say which customer a rebate voucher was for, or clear it — at any status
   * short of cancelled, including recorded ones.
   *
   * Allowed after recording, unlike an edit, because it is a label and not the
   * document: it changes no amount, account or date, posts nothing, and is not
   * printed. It exists so the rebate vouchers raised before the link existed
   * can still be attributed to their customer.
   */
  async function linkCustomer(voucherId: number, customerId: number | null) {
    clearError()
    const { user, error: authError } = await authStore.getCurrentUser()
    if (authError || !user) { toast.error('User not authenticated.'); return { success: false } }

    const { data: updated, error: updateError } = await supabase
      .from('transactions')
      .update({ customer_id: customerId })
      .eq('id', voucherId)
      .eq('transaction_type', 'disbursement_voucher')
      .neq('status', 'cancelled')
      .select('id, dv_no')
    if (updateError) {
      handleError(updateError, 'Failed to link the customer.')
      toast.error(getErrorMessage(updateError) || 'Failed to link the customer.')
      return { success: false }
    }
    if (!updated?.length) {
      toast.warning('That voucher was cancelled or no longer exists — refresh and try again.')
      return { success: false }
    }

    const dvNo = updated[0].dv_no ?? `#${voucherId}`
    await logVoucher(user.id, 'voucher_link_customer', `${dvNo} | customer ${customerId ?? 'none'}`, voucherId)
    // Refresh just this voucher so the list does not reload under the user.
    const fresh = await fetchVoucherById(voucherId)
    if (fresh) vouchers.value = vouchers.value.map((v) => (v.id === voucherId ? fresh : v))
    toast.success(customerId ? `${dvNo} linked.` : `${dvNo} unlinked.`)
    return { success: true }
  }

  async function logVoucher(userId: string, action: string, description: string, voucherId: number) {
    const { error: logError } = await supabase.from('logs').insert({
      created_by: userId, action, description, module: 'finance', transaction_id: voucherId,
    })
    if (logError) console.warn(`${action}: activity log insert failed:`, logError.message)
  }

  return {
    vouchers, loading, error, isLoading, hasError,
    fetchVouchers, fetchVoucherById,
    createVoucher, updateVoucher,
    markPrinted, recordVoucherExpenses, fetchVoucherBillDifference, cancelVoucher, linkCustomer,
    fetchVoucherRefsForExpenses, fetchVoucherChequeFor, fetchOpenSupplierVouchers,
    clearError,
  }
})
