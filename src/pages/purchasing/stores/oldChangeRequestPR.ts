// oldChangeRequestPR store management

import { parseProposedChanges, serializeProposedChanges } from '@/utils/changeRequests'
import { computePurchaseBreakdown, computeSellingPrice } from '@/utils/computationHelpers'
import { useAuthUserStore } from '@/stores/authUser'
import { useToast } from 'vue-toastification'
import { supabase } from '@/lib/supabase'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { Ref } from 'vue'

const toast = useToast()

const ACTION_REQUEST = 'change_requested'
const ACTION_APPROVE = 'change_approved'
const ACTION_REJECT = 'change_rejected'

export type PRProposedChange = Record<string, { from: unknown; to: unknown }>

export type PRChangeRequestType = {
  id: number
  created_at: string
  transaction_id: number // FK to transactions.id (the PR)
  request_type: 'undo_pr' | 'edit_po_price'
  proposed_changes: PRProposedChange
  summary: string | null
  reason: string | null
  status: 'pending' | 'approved' | 'rejected'
  created_by: string | null
  created_by_email?: string | null
  resolved_by: string | null
  resolved_at: string | null
  resolution_note: string | null
  from_transaction_no: string | null
  to_transaction_no: string | null
}

export type ProposePRChangePayload = {
  transactionId: number
  fromTransactionNo?: string | null
  toTransactionNo?: string | null
  requestType: 'undo_pr' | 'edit_po_price'
  proposedChanges?: PRProposedChange
  summary?: string
  reason?: string
}

type ApplyResult = { success: boolean; resultRef?: string; error?: string }

function mapRequestRow(row: any): PRChangeRequestType {
  return {
    id: row.id,
    created_at: row.created_at,
    transaction_id: row.transaction_id,
    request_type: row.request_type,
    proposed_changes: parseProposedChanges(row.proposed_changes) as PRProposedChange,
    summary: row.summary ?? null,
    reason: row.reason ?? null,
    status: row.status,
    created_by: row.created_by ?? null,
    resolved_by: row.resolved_by ?? null,
    resolved_at: row.resolved_at ?? null,
    resolution_note: row.resolution_note ?? null,
    from_transaction_no: row.from_transaction_no ?? null,
    to_transaction_no: row.to_transaction_no ?? null,
  }
}

const txnLabel = (no: string | null, id: number) => no ?? `#${id}`

export const useChangeRequestPRStore = defineStore('changeRequestPR', () => {
  const authStore = useAuthUserStore()

  const requests: Ref<PRChangeRequestType[]> = ref([])
  const loading = ref(false)
  const error: Ref<string> = ref('')

  const pendingCount = computed(() => requests.value.filter((r) => r.status === 'pending').length)

  const handleError = (err: unknown, defaultMessage: string) => {
    error.value = err instanceof Error ? err.message : defaultMessage
  }
  const clearError = () => {
    error.value = ''
  }

  async function requireUser() {
    const { user, error: authError } = await authStore.getCurrentUser()
    if (authError || !user) {
      toast.error('User not authenticated.')
      loading.value = false
      return null
    }
    return user
  }

  // Scoped to purchase requisitions and purchase orders.
  const fetchRequests = async (
    options: { status?: 'pending' | 'approved' | 'rejected' } = {},
  ) => {
    loading.value = true
    clearError()
    try {
      let q = supabase
        .from('change_requests')
        .select('*, transactions!inner(transaction_type)')
        .in('transactions.transaction_type', ['purchase_requisition', 'purchase_order'])
        .order('created_at', { ascending: false })
      if (options.status) q = q.eq('status', options.status)

      const { data, error: fetchError } = await q
      if (fetchError) throw fetchError

      if (!authStore.users.length) await authStore.getAllUsers()
      requests.value = (data || []).map((row) => ({
        ...mapRequestRow(row),
        created_by_email: authStore.users.find((u: any) => u.id === row.created_by)?.email ?? null,
        requester_name: authStore.users.find((u: any) => u.id === row.created_by)?.full_name ?? null
      }))
      return requests.value
    } catch (err) {
      handleError(err, 'Failed to fetch purchase requisition change requests')
      return []
    } finally {
      loading.value = false
    }
  }

  const fetchRequestById = async (id: number): Promise<PRChangeRequestType | null> => {
    const { data, error: e } = await supabase
      .from('change_requests')
      .select('*')
      .eq('id', id)
      .maybeSingle()
    if (e || !data) return null
    return mapRequestRow(data)
  }

  const hasPendingRequest = async (transactionId: number): Promise<boolean> => {
    const { data } = await supabase
      .from('change_requests')
      .select('id')
      .eq('transaction_id', transactionId)
      .eq('status', 'pending')
      .maybeSingle()
    return !!data
  }

  // Drives a "Change pending" chip on the PR list.
  const fetchPendingTargetIds = async (): Promise<number[]> => {
    const { data, error: e } = await supabase
      .from('change_requests')
      .select('transaction_id, transactions!inner(transaction_type)')
      .eq('status', 'pending')
      .in('transactions.transaction_type', ['purchase_requisition', 'purchase_order'])
    if (e) {
      handleError(e, 'Failed to fetch pending change requests')
      return []
    }
    return (data || []).map((r: any) => r.transaction_id as number)
  }

  // ── Activity log ──────────────────────────────────────────────────────
  async function logChangeEvent(
    action: typeof ACTION_REQUEST | typeof ACTION_APPROVE | typeof ACTION_REJECT,
    req: PRChangeRequestType,
    userId: string,
    note?: string,
  ) {
    const what = req.request_type === 'edit_po_price' ? 'Edit PO prices' : 'Undo_PR'
    const label = `${what} ${txnLabel(req.from_transaction_no, req.transaction_id)}`
    const head =
      action === ACTION_REQUEST
        ? `Change request #${req.id} — ${label}`
        : `${action === ACTION_APPROVE ? 'Approved' : 'Rejected'} change request #${req.id} — ${label}`
    const tail = note ?? req.summary ?? req.reason ?? null

    const { error: e } = await supabase.from('logs').insert({
      created_by: userId,
      action,
      module: 'purchase_requisition',
      description: tail ? `${head}: ${tail}` : head,
      transaction_id: req.transaction_id,
    })
    if (e) console.warn(`logChangeEvent(${action}): activity log insert failed:`, e.message)
  }

  // ── Propose ────────────────────────────────────────────────────────────
  const proposeChange = async (payload: ProposePRChangePayload) => {
    loading.value = true
    clearError()
    const user = await requireUser()
    if (!user) return { success: false }

    if (await hasPendingRequest(payload.transactionId)) {
      toast.warning('There is already a pending change request for this purchase requisition.')
      loading.value = false
      return { success: false }
    }

    // Gate the PR so it can't be re-approved/re-edited while pending.
    const { data: txnCheck } = await supabase
      .from('transactions')
      .select('id, status')
      .eq('id', payload.transactionId)
      .maybeSingle()

    if (txnCheck && txnCheck.status !== 'change_request') {
      await supabase
        .from('transactions')
        .update({ status: 'change_request', updated_at: new Date().toISOString() })
        .eq('id', payload.transactionId)
        .neq('status', 'change_request')
    }

    const { data, error: insertError } = await supabase
      .from('change_requests')
      .insert({
        transaction_id: payload.transactionId,
        from_transaction_no: payload.fromTransactionNo ?? null,
        to_transaction_no: payload.toTransactionNo ?? null,
        request_type: payload.requestType,
        summary: payload.summary ?? null,
        reason: payload.reason ?? null,
        status: 'pending',
        created_by: user.id,
      })
      .select('*')
      .single()

    if (insertError || !data) {
      const duplicate = (insertError as any)?.code === '23505'
      handleError(insertError, 'Failed to submit change request.')
      if (duplicate) toast.warning('There is already a pending change request for this PR.')
      else toast.error(insertError?.message || 'Failed to submit change request.')
      loading.value = false
      return { success: false }
    }

    await logChangeEvent(ACTION_REQUEST, mapRequestRow(data), user.id)

    toast.success('Change request submitted for approval.')
    loading.value = false
    return { success: true, requestId: data.id }
  }

  // Unlike proposeChange, this does NOT put the PO on 'change_request' hold.
  const proposePriceChange = async (payload: {
    transactionId: number
    fromTransactionNo?: string | null
    items: { id: number; name: string; from: number; to: number; fromUnit: string; toUnit: string }[]
    summary: string
    reason: string
  }) => {
    loading.value = true
    clearError()

    const user = await requireUser()
    if (!user) return { success: false }

    if (!payload.items.length) {
      toast.warning('No price was changed.')
      loading.value = false
      return { success: false }
    }

    if (await hasPendingRequest(payload.transactionId)) {
      toast.warning('There is already a pending change request for this purchase order.')
      loading.value = false
      return { success: false }
    }

    // One entry per changed item; __item_names carries product names for the approver table.
    const changes: PRProposedChange = {}
    const names: Record<string, string> = {}
    for (const item of payload.items) {
      // Only save what actually changed
      if (Math.abs(item.to - item.from) > 0.0001) {
        changes[`price_${item.id}`] = { from: item.from, to: item.to }
      }
      if (item.toUnit !== item.fromUnit) {
        changes[`unit_${item.id}`] = { from: item.fromUnit, to: item.toUnit }
      }
      names[String(item.id)] = item.name
    }

    if (!Object.keys(changes).length) {
      toast.warning('No price or unit was changed.')
      loading.value = false
      return { success: false }
    }

    changes.__item_names = { from: null, to: names }

    const { data, error: insertError } = await supabase
      .from('change_requests')
      .insert({
        transaction_id: payload.transactionId,
        from_transaction_no: payload.fromTransactionNo ?? null,
        request_type: 'edit_po_price',
        summary: payload.summary,
        reason: payload.reason,
        proposed_changes: serializeProposedChanges(changes),
        status: 'pending',
        created_by: user.id,
      })
      .select('*')
      .single()

    if (insertError || !data) {
      handleError(insertError, 'Failed to submit the price change request.')
      toast.error(insertError?.message || 'Failed to submit the price change request.')
      loading.value = false
      return { success: false }
    }

    await logChangeEvent(ACTION_REQUEST, mapRequestRow(data), user.id)

    toast.success('Price change submitted for approval.')
    loading.value = false
    return { success: true, requestId: data.id as number }
  }

  // ── Reject ─────────────────────────────────────────────────────────────
  const rejectRequest = async (requestId: number, reason: string) => {
    loading.value = true
    clearError()
    const user = await requireUser()
    if (!user) return { success: false }

    const request = await fetchRequestById(requestId)
    if (!request || request.status !== 'pending') {
      toast.error('Pending change request not found.')
      loading.value = false
      return { success: false }
    }

    const ok = await resolveRequest(requestId, user.id, ACTION_REJECT, {
      note: reason || 'Rejected by approver.',
      toTransactionNo: null,
    })
    if (!ok) {
      loading.value = false
      return { success: false }
    }

    // Revert 'undo_pr' PRs back to 'approved' (rejection only gates 'approved' PRs).
    if (request.request_type !== 'edit_po_price') {
    const { error: revertErr } = await supabase
      .from('transactions')
      .update({ status: 'approved', updated_at: new Date().toISOString() })
      .eq('id', request.transaction_id)
      .eq('status', 'change_request')
    if (revertErr)
      console.warn('rejectRequest: failed to restore PR status:', revertErr.message)
    }

    await logChangeEvent(ACTION_REJECT, request, user.id, reason || 'Rejected by approver.')
    toast.success('Change request rejected.')
    await fetchRequests({ status: 'pending' })
    loading.value = false
    return { success: true }
  }

  // ── Approve ────────────────────────────────────────────────────────────
  const approveRequest = async (requestId: number) => {
    loading.value = true
    clearError()
    const user = await requireUser()
    if (!user) return { success: false }

    const request = await fetchRequestById(requestId)
    if (!request || request.status !== 'pending') {
      toast.error('Pending change request not found.')
      loading.value = false
      return { success: false }
    }

    const applied =
      request.request_type === 'edit_po_price'
        ? await applyPOPriceChange(request)
        : await applyUndoPRChange(request)
    if (!applied.success) {
      toast.error(applied.error || 'Failed to apply the change; request left pending.')
      loading.value = false
      return { success: false }
    }

    const wrote = await resolveRequest(requestId, user.id, ACTION_APPROVE, {
      note: 'Applied.',
      toTransactionNo: applied.resultRef ?? null,
    })
    toast[wrote ? 'success' : 'warning'](
      wrote
        ? 'Change request approved and applied.'
        : 'Change applied, but recording the approval failed — the request may still show as pending.',
    )
    await logChangeEvent(ACTION_APPROVE, request, user.id, applied.resultRef ?? 'Applied.')
    await fetchRequests({ status: 'pending' })
    loading.value = false
    return { success: true }
  }

  async function resolveRequest(
    requestId: number,
    userId: string,
    action: typeof ACTION_APPROVE | typeof ACTION_REJECT,
    extra: { note: string | null; toTransactionNo: string | null },
  ): Promise<boolean> {
    const { data, error: e } = await supabase
      .from('change_requests')
      .update({
        status: action === ACTION_APPROVE ? 'approved' : 'rejected',
        resolved_by: userId,
        resolved_at: new Date().toISOString(),
        resolution_note: extra.note,
        to_transaction_no: extra.toTransactionNo,
      })
      .eq('id', requestId)
      .eq('status', 'pending')
      .select('id')
    if (e) {
      handleError(e, 'Failed to record the approval decision.')
      toast.error(e.message || 'Failed to record the approval decision.')
      return false
    }
    if (!data?.length) {
      handleError(null, 'This change request was already resolved.')
      return false
    }
    return true
  }

  // ── 'edit_po_price' apply logic ──────────────────────────────────────
  async function applyPOPriceChange(request: PRChangeRequestType): Promise<ApplyResult> {
    // 1. Read the edits (price_<item id> and unit_<item id>; skip the "__" keys)
    const edits: { itemId: number; from: number; to: number }[] = []
    const unitEdits: { itemId: number; from: string; to: string }[] = []
    for (const [key, diff] of Object.entries(request.proposed_changes)) {
      if (key.startsWith('price_')) edits.push({ itemId: Number(key.replace('price_', '')), from: Number(diff.from), to: Number(diff.to) })
      if (key.startsWith('unit_')) unitEdits.push({ itemId: Number(key.replace('unit_', '')), from: String(diff.from), to: String(diff.to) })
    }
    if (!edits.length && !unitEdits.length) {
      return { success: false, error: 'This request has no changes.' }
    }

    // 2. Load the PO and its charges
    const { data: tx, error: txErr } = await supabase
      .from('transactions')
      .select(
        'id, status, reference_no, purchase_discount_percent, purchase_tax_amount, purchase_shipping_amount',
      )
      .eq('id', request.transaction_id)
      .maybeSingle()
    if (txErr || !tx) return { success: false, error: 'Purchase order not found.' }

    // A completed PO is never edited
    if (tx.status === 'complete') {
      return { success: false, error: 'This PO is already complete and can no longer be edited.' }
    }

    // 3. Load all the PO's lines
    const { data: lines, error: linesErr } = await supabase
      .from('transaction_items')
      .select('id, product_id, qty_stock_in, unit_price, cost_price, line_total')
      .eq('transaction_id', request.transaction_id)
    if (linesErr || !lines) return { success: false, error: 'Failed to load the PO items.' }

    // 4. Make sure each line still has the price the request was made from
    for (const unitEdit of unitEdits) {
      const line = lines.find((l) => l.id === unitEdit.itemId)
      if (!line?.product_id) {
        return { success: false, error: 'An item in this request has no product.' }
      }

      const { data: product } = await supabase
        .from('products')
        .select('id, product_name, brand, supplier_id, expiry_date, unit')
        .eq('id', line.product_id)
        .maybeSingle()
      if (!product) return { success: false, error: 'A product in this request was not found.' }

      if (product.unit !== unitEdit.from) return { success: false, error: 'An item unit changed after this request was made. Reject it and file a new one.' }

      // Another batch with the same name, brand, supplier and expiry must not already use the new unit
      const { data: sameName } = await supabase
        .from('products')
        .select('id, brand, supplier_id, expiry_date')
        .eq('product_name', product.product_name)
        .eq('unit', unitEdit.to)
        .neq('id', product.id)
      const duplicate = (sameName ?? []).find((p) => (p.brand ?? null) === (product.brand ?? null) && (p.supplier_id ?? null) === (product.supplier_id ?? null) && (p.expiry_date ?? null) === (product.expiry_date ?? null))
      if (duplicate) return { success: false, error: `Another product batch already uses "${unitEdit.to}" for ${product.product_name}. Reject this request and use a different unit.` }
    }

    // Puts back the lines we already changed if something fails halfway
    const changedLines: { id: number; unit_price: number; cost_price: number; line_total: number }[] = []
    const restoreLines = async () => {
      for (const old of changedLines) {
        await supabase.from('transaction_items').update({ unit_price: old.unit_price, cost_price: old.cost_price, line_total: old.line_total }).eq('id', old.id)
      }
    }

    // 5. Write the new prices
    for (const edit of edits) {
      const line = lines.find((l) => l.id === edit.itemId)!
      const qty = Number(line.qty_stock_in) || 0
      const { error: updateErr } = await supabase
        .from('transaction_items')
        .update({ unit_price: edit.to, cost_price: edit.to, line_total: qty * edit.to })
        .eq('id', edit.itemId)
      if (updateErr) {
        await restoreLines()
        return { success: false, error: updateErr.message }
      }
      changedLines.push({ id: line.id, unit_price: Number(line.unit_price), cost_price: Number(line.cost_price), line_total: Number(line.line_total) })
    }

    // 6. Recompute the PO totals (discount %, tax and shipping stay the same)
    let netTotal = 0
    for (const line of lines) {
      const edit = edits.find((e) => e.itemId === line.id)
      const price = edit ? edit.to : Number(line.unit_price)
      netTotal += (Number(line.qty_stock_in) || 0) * price
    }
    const breakdown = computePurchaseBreakdown(netTotal, {
      discount_percent: Number(tx.purchase_discount_percent) || 0,
      tax_amount: Number(tx.purchase_tax_amount) || 0,
      shipping_amount: Number(tx.purchase_shipping_amount) || 0,
    })

    const { error: totalErr } = await supabase
      .from('transactions')
      .update({
        subtotal: breakdown.netTotal,
        purchase_discount_percent: breakdown.discountPercent,
        purchase_discount_amount: breakdown.discountAmount,
        purchase_tax_amount: breakdown.taxAmount,
        purchase_shipping_amount: breakdown.shippingAmount,
        total_amount: breakdown.purchaseTotal,
        updated_at: new Date().toISOString(),
      })
      .eq('id', request.transaction_id)
    if (totalErr) {
      await restoreLines()
      return { success: false, error: totalErr.message }
    }

    // 7. Product cost/selling price follow the new unit price (circular-import safe).
    try {
      const { useProductsDataStore } = await import('@/stores/productsData')
      await useProductsDataStore().syncPRSellingPrices([request.transaction_id])
    } catch (err) {
      console.warn('applyPOPriceChange: selling price sync failed:', err)
    }

    // 8. Set product row directly (cost, selling price, unit) — runs after sync.
    const touchedItemIds = new Set([...edits.map((e) => e.itemId), ...unitEdits.map((e) => e.itemId)])
    for (const itemId of touchedItemIds) {
      const line = lines.find((l) => l.id === itemId)
      if (!line?.product_id) continue

      const priceEdit = edits.find((e) => e.itemId === itemId)
      const unitEdit = unitEdits.find((e) => e.itemId === itemId)

      const productChanges: { cost_price?: number; selling_price?: number; unit?: string } = {}
      if (priceEdit) { productChanges.cost_price = priceEdit.to; const newSellingPrice = computeSellingPrice(priceEdit.to); if (newSellingPrice !== null) productChanges.selling_price = newSellingPrice }
      if (unitEdit) productChanges.unit = unitEdit.to

      const { data: updatedProducts, error: productErr } = await supabase
        .from('products')
        .update(productChanges)
        .eq('id', line.product_id)
        .select('id, cost_price, selling_price, unit')

      if (productErr) console.warn('applyPOPriceChange: product update failed:', productErr.message)
      else if (!updatedProducts?.length) {
        console.warn('applyPOPriceChange: product', line.product_id, 'was NOT updated (0 rows).')
        toast.warning('PO was updated, but a product could not be updated.')
      } else console.log('applyPOPriceChange: product updated:', updatedProducts[0])
    }

    return { success: true, resultRef: tx.reference_no ?? undefined }
  }

  // ── 'undo_pr' apply logic ────────────────────────────────────────────
  async function applyUndoPRChange(request: PRChangeRequestType): Promise<ApplyResult> {
    const { data: tx, error: txErr } = await supabase
      .from('transactions')
      .select('id, reference_no, recent_transaction_no, status')
      .eq('id', request.transaction_id)
      .maybeSingle()

    if (txErr || !tx) return { success: false, error: 'Transaction not found.' }

    const currentRefNo = tx.reference_no
    const fromRefNo = tx.recent_transaction_no ?? request.from_transaction_no ?? currentRefNo

    const { data: updated, error: updateErr } = await supabase
      .from('transactions')
      .update({
        status: 'pending_approval',
        approved_by: null,
        updated_at: new Date().toISOString(),
        reference_no: fromRefNo,
        recent_transaction_no: fromRefNo,
      })
      .eq('id', request.transaction_id)
      .eq('status', tx.status)
      .neq('status', 'pending_approval')
      .select('id, reference_no')

    if (updateErr) return { success: false, error: updateErr.message }
    if (!updated?.length)
      return {
        success: false,
        error: 'This purchase requisition was already reverted to pending approval.',
      }

    const { error: crUpdateErr } = await supabase
      .from('change_requests')
      .update({ to_transaction_no: currentRefNo })
      .eq('id', request.id)
    crUpdateErr &&
      console.warn('applyUndoPRChange: failed to update change_request to_transaction_no:', crUpdateErr.message)

    return { success: true, resultRef: currentRefNo ?? undefined }
  }

  // ── Unapprove PR (called from composable) ─────────────────────────────
  const handleUnapprove = async (pr: { id: number; requisition_no: string; recent_transaction_no?: string | null; reference_no?: string | null }, reason?: string) => {
    loading.value = true
    clearError()
    const user = await requireUser()
    if (!user) return { success: false }
    const { error: updateErr } = await supabase
      .from('transactions')
      .update({ status: 'change_request', updated_at: new Date().toISOString() })
      .eq('id', pr.id)
      .neq('status', 'change_request')

    if (updateErr) {
      handleError(updateErr, 'Failed to update transaction status.')
      loading.value = false
      return { success: false }
    }

    const result = await proposeChange({
      transactionId: pr.id,
      fromTransactionNo: pr.recent_transaction_no ?? pr.reference_no,
      toTransactionNo: pr.reference_no,
      requestType: 'undo_pr',
      summary: `Unapprove purchase requisition ${pr.requisition_no}`,
      reason: reason ?? `Unapprove request for PR ${pr.requisition_no}`,
    })

    if (result.success) {
      await logChangeEvent(ACTION_REQUEST, {
        id: result.requestId!,
        transaction_id: pr.id,
        from_transaction_no: pr.recent_transaction_no ?? pr.reference_no ?? null,
        to_transaction_no: pr.reference_no ?? null,
        summary: `Unapprove purchase requisition ${pr.requisition_no}`,
        reason: reason ?? `Unapprove request for PR ${pr.requisition_no}`,
      } as PRChangeRequestType, user.id)
    }

    loading.value = false
    return result
  }

  const resetStore = () => {
    requests.value = []
    loading.value = false
    error.value = ''
  }

  return {
    requests,
    loading,
    error,
    pendingCount,
    fetchRequests,
    fetchRequestById,
    hasPendingRequest,
    fetchPendingTargetIds,
    proposePriceChange,
    proposeChange,
    approveRequest,
    rejectRequest,
    handleUnapprove,
    clearError,
    resetStore,
  }
})