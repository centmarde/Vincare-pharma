import { ref, computed, watch } from 'vue'
import { useToast } from 'vue-toastification'
import { useInhouseDataStore } from '@/stores/inhouseData'
import type { InhouseOrderType, Shortfall, NegotiationRound } from '@/stores/inhouseData'
import { useDeliveryReceiptsDataStore, type DeliveryReceiptType } from '@/stores/deliveryReceiptsData'
import type { ProductPickerResult } from '@/stores/productsData'
import { useProcurementDataStore } from '@/stores/procurementData'
import { useShortDatedApprovalStore } from '@/pages/inhouse/stores/shortDatedApproval'
import { useTermsApprovalStore, isWithdrawn } from '@/stores/termsApprovalData'
import type { TermsRequest } from '@/stores/termsApprovalData'
import type { ShortDatedBatch, ShortDatedRequest } from '@/pages/inhouse/stores/shortDatedApproval'
import { govtShelfLife } from '@/utils/qualification'
import { useFinanceDataStore } from '@/stores/financeData'
import { useAuthUserStore } from '@/stores/authUser'
import { useConfirmDialog } from '@/composables/useConfirmDialog'
import { formatCurrency, toLocalISODate } from '@/utils/helpers'
import { documentDateProblem } from '@/utils/documentDate'
import { roundPeso } from '@/stores/shared/collectionSettlement'
import { chequeLabel, collectionMethodLabel } from '@/utils/paymentMethods'
import { discountFailedMessage, recordSettlement, settlementProblem, settlementSummary, todayISO } from '@/composables/collectionEntry'
import type { CollectionType } from '@/stores/ethicalData'
import type { DraftPrintDocument } from '@/components/orderPrint/useDraftOrderPrint'

const { confirmDialog, inputValue: confirmInput } = useConfirmDialog()

export type NewNegotiationLine = {
  product_id: number | null
  product_name: string
  unit: string
  qty: number
  offer_unit: number
  cost_unit: number
  /** One products row is one BATCH, so these identify which batch the line is
   *  for. Shown on the row because the picker shows them when choosing, and a
   *  table that forgets straight afterwards is where swaps go unnoticed. */
  batch_no: string | null
  expiry_date: string | null
}

export function useOrderDetail(order: () => InhouseOrderType | null, onChanged: () => void) {
  const store = useInhouseDataStore()
  const drStore = useDeliveryReceiptsDataStore()
  const procurementStore = useProcurementDataStore()
  const shortDatedStore = useShortDatedApprovalStore()
  const termsStore = useTermsApprovalStore()
  // The order's latest lock/unlock request. Declared up here: the order watcher
  // below runs immediately and resets it.
  const termsRequest = ref<TermsRequest | null>(null)
  const authStore = useAuthUserStore()
  const financeStore = useFinanceDataStore()
  // Inside the composable body, not at module scope — a factory called on
  // import can run before the app is set up.
  const toast = useToast()

  // Deposit-account options for the payment form. Investment placements are
  // excluded: a customer payment is received into an operating account or the
  // cash box, never into a time deposit.
  const cashAccountOptions = computed(() =>
    financeStore.cashAccounts
      .filter((a) => a.is_active && a.classification !== 'TIME_INVESTMENT')
      .map((a) => ({ value: a.id, title: `${a.name} — ${formatCurrency(a.balance ?? 0)}` })),
  )

  const cashAccountName = (id: number | null): string =>
    financeStore.cashAccounts.find((a) => a.id === id)?.name ?? '—'

  const loading = ref(false)
  const rounds = ref<NegotiationRound[]>([])
  const shortfall = ref<Shortfall[]>([])
  const payments = ref<CollectionType[]>([])
  // Purchasing hand-off: staff no longer canvass suppliers themselves — they
  // send a request and Purchasing does the sourcing (lead-dev directive).
  const requestedAt = ref<string | null>(null)
  const requestNote = ref('')

  // Short-dated executive approval. Government contracts reject stock with
  // under 18 months left, so deliver() blocks it — an executive may waive that
  // for a given order, and this is how it gets asked for and shown.
  const shortDatedBatches = ref<ShortDatedBatch[]>([])
  const shortDatedRequest = ref<ShortDatedRequest | null>(null)
  const shortDatedNote = ref('')

  // negotiate panel: editable per-line offer prices + a note
  const lineEdits = ref<Record<number, number>>({})
  // a counter-offer can swap a line's product (customer wants something else
  // for ~the same spend) — product_id + the new product's cost snapshot.
  const lineProductEdits = ref<Record<number, number | null>>({})
  const lineCostEdits = ref<Record<number, number>>({})
  // The display name for each line's currently-selected product. Held here
  // rather than resolved from the products store, which only holds the first
  // page of a 2.4k-row file — a product swapped in via the search dialog is
  // usually not in it.
  const lineProductNames = ref<Record<number, string>>({})
  // Batch identity of the product currently chosen on each existing line, so a
  // swap updates what the row shows rather than leaving the old batch on screen.
  const lineBatchNos = ref<Record<number, string | null>>({})
  const lineExpiryDates = ref<Record<number, string | null>>({})
  // Lines stay editable until terms are agreed: qty changes, lines the
  // customer dropped, and lines they asked to add.
  const lineQtyEdits = ref<Record<number, number>>({})
  const removedItemIds = ref<number[]>([])
  const newLines = ref<NewNegotiationLine[]>([])
  const offerNote = ref('')
  // fulfillment panel: qty to deliver now, per line + the consignee's printed name
  const deliverQtys = ref<Record<number, number>>({})
  /** Lines the user has typed in: a late stock read never overwrites them. */
  const editedQtys = new Set<number>()
  function markQtyEdited(itemId: number) { editedQtys.add(itemId) }
  const receivedBy = ref('')
  // When the goods went out: today, or the date on a paper DR entered late.
  // The sale books on it.
  const deliveredOn = ref(todayISO())
  // set after a successful delivery so the parent can pop the printable DR
  const issuedReceipt = ref<DeliveryReceiptType | null>(null)
  // payment panel: government POs are often paid in tranches, not lump-sum
  const payAmount = ref(0)
  const payMethod = ref('cash')
  const payReference = ref('')
  const payRemarks = ref('')
  // A cheque's details — required when the method is Cheque.
  const payChequeBank = ref('')
  const payChequeNo = ref('')
  const payChequeDate = ref('')
  // Where the money is deposited. Without it nothing ever credited
  // cash_accounts.balance, which only ever decreased.
  const payCashAccountId = ref<number | null>(null)
  // A discount given as they pay (no cash), and the day they paid.
  const payDiscount = ref(0)
  const payPaidOn = ref(todayISO())

  const items = computed(() => order()?.items ?? [])
  const status = computed(() => order()?.status ?? '')
  /** The earliest a delivery can be dated: the day the order was placed. */
  const orderDay = computed(() => {
    const at = order()?.created_at
    return at ? toLocalISODate(new Date(at)) : undefined
  })
  const deliveryDateError = computed(() => documentDateProblem(deliveredOn.value, 'delivery date',
    { at: order()?.created_at, what: 'order date' }))
  const deliveryBackdated = computed(() => !!deliveredOn.value && deliveredOn.value !== todayISO())
  const isNegotiating = computed(() => status.value === 'negotiating')
  const isAwaitingStock = computed(() => status.value === 'awaiting_stock')
  const isReady = computed(() => status.value === 'ready')
  const isDelivered = computed(() => status.value === 'delivered')
  const isPartiallyPaid = computed(() => status.value === 'partial')
  const isPaid = computed(() => status.value === 'paid')
  /** Agreed and not complete: what is on hand can go out now, the rest later. */
  const canDeliver = computed(() => isReady.value || isAwaitingStock.value)
  /**
   * Still open, yet every line is fully delivered — left that way when the
   * last delivery couldn't re-read its lines. recheck() then closes it as
   * delivered (inhouseData.recheckStock).
   */
  const allLinesDelivered = computed(() =>
    canDeliver.value && items.value.length > 0 && items.value.every((i) => (i.delivered_qty ?? 0) >= i.qty))
  // Payment can be recorded once delivery is complete, and again for each
  // further tranche while a balance remains.
  const canRecordPayment = computed(() => isDelivered.value || isPartiallyPaid.value)
  const balance = computed(() => (order()?.total_amount ?? 0) - (order()?.amount_paid ?? 0))
  const paidPct = computed(() => {
    const total = order()?.total_amount ?? 0
    if (!total) return 0
    return Math.round(((order()?.amount_paid ?? 0) / total) * 100)
  })

  const keptItems = computed(() => items.value.filter((i) => !removedItemIds.value.includes(i.id)))
  const qtyFor = (i: { id: number; qty: number }) => Number(lineQtyEdits.value[i.id] ?? i.qty)
  const validNewLines = computed(() => newLines.value.filter((l) => l.product_id && l.qty > 0))

  /** One line's amount as currently edited — qty × PR price. The table's
   *  per-product Total and the Proposed total both read these, so they agree. */
  const lineTotal = (i: { id: number; qty: number; unit_price: number }) =>
    roundPeso((Number(lineEdits.value[i.id] ?? i.unit_price) || 0) * qtyFor(i))
  const newLineTotal = (l: { qty: number; offer_unit: number }) =>
    roundPeso((Number(l.offer_unit) || 0) * (Number(l.qty) || 0))

  const proposedTotal = computed(() => roundPeso(
    keptItems.value.reduce((s, i) => s + lineTotal(i), 0)
    + validNewLines.value.reduce((s, l) => s + newLineTotal(l), 0)))
  const proposedCost = computed(() =>
    keptItems.value.reduce((s, i) => s + (lineCostEdits.value[i.id] ?? i.cost_price ?? 0) * qtyFor(i), 0)
    + validNewLines.value.reduce((s, l) => s + l.cost_unit * l.qty, 0))

  // Agree locks terms against the SAVED lines, so unrecorded edits would be
  // silently dropped — agree() refuses while this is true.
  const hasUnsavedLineChanges = computed(() =>
    removedItemIds.value.length > 0
    || newLines.value.some((l) => l.product_id)
    || items.value.some((i) =>
      qtyFor(i) !== i.qty
      || (lineEdits.value[i.id] ?? i.unit_price) !== i.unit_price
      || (lineProductEdits.value[i.id] ?? i.product_id) !== i.product_id))
  // Ratio = Company Cost / Customer Offer — see useRaiseOrder for why a missing
  // side renders '—' instead of 0.00.
  const proposedRatio = computed(() =>
    proposedTotal.value > 0 && proposedCost.value > 0 ? proposedCost.value / proposedTotal.value : null)

  // Rounded once, everything derives from it; green is explicit — see useRaiseOrder.
  const ratioValue = computed(() => proposedRatio.value === null ? null : Number(proposedRatio.value.toFixed(2)))
  const ratioLabel = computed(() => ratioValue.value === null ? '—' : ratioValue.value.toFixed(2))
  const ratioClass = computed(() =>
    ratioValue.value === null ? 'text-medium-emphasis' : ratioValue.value < 1 ? 'text-green-darken-1' : 'text-error')

  const proposedProfit = computed(() =>
    proposedRatio.value === null ? null : proposedTotal.value - proposedCost.value)
  const profitLabel = computed(() => proposedProfit.value === null ? '—' : formatCurrency(proposedProfit.value))
  const marginLabel = computed(() =>
    ratioValue.value === null ? '—' : `${Math.round((1 - ratioValue.value) * 100)}%`)

  const deliveredPct = computed(() => {
    const ordered = items.value.reduce((s, i) => s + i.qty, 0)
    if (!ordered) return 0
    const del = items.value.reduce((s, i) => s + (i.delivered_qty ?? 0), 0)
    return Math.round((del / ordered) * 100)
  })

  function remaining(itemId: number): number {
    const it = items.value.find((i) => i.id === itemId)
    return it ? it.qty - (it.delivered_qty ?? 0) : 0
  }

  // (Re)seed local inputs whenever the order changes.
  watch(order, (o, previous) => {
    // The delivery date survives a refresh of the SAME order (Re-check stock
    // reloads it): resetting it to today there would book a back-dated paper
    // DR in the wrong month. A different order starts from today again.
    if (o?.id !== previous?.id) deliveredOn.value = todayISO()
    rounds.value = []
    shortfall.value = []
    payments.value = []
    lineEdits.value = {}
    lineProductEdits.value = {}
    lineCostEdits.value = {}
    lineProductNames.value = {}
    lineBatchNos.value = {}
    lineExpiryDates.value = {}
    lineQtyEdits.value = {}
    removedItemIds.value = []
    newLines.value = []
    deliverQtys.value = {}
    editedQtys.clear()
    receivedBy.value = ''
    issuedReceipt.value = null
    offerNote.value = ''
    payReference.value = ''
    payRemarks.value = ''
    payAmount.value = 0
    payMethod.value = 'cash'
    payChequeBank.value = ''
    payChequeNo.value = ''
    payChequeDate.value = ''
    payCashAccountId.value = null
    payDiscount.value = 0
    payPaidOn.value = todayISO()
    requestedAt.value = null
    shortDatedBatches.value = []
    shortDatedRequest.value = null
    shortDatedNote.value = ''
    requestNote.value = ''
    termsRequest.value = null
    if (!o) return
    void loadTermsRequest(o.id)
    for (const it of o.items ?? []) {
      lineEdits.value[it.id] = it.unit_price
      lineProductEdits.value[it.id] = it.product_id
      lineCostEdits.value[it.id] = it.cost_price ?? 0
      lineProductNames.value[it.id] = it.product?.product_name ?? ''
      lineBatchNos.value[it.id] = it.product?.batch_no ?? null
      lineExpiryDates.value[it.id] = it.product?.expiry_date ?? null
      lineQtyEdits.value[it.id] = it.qty
      deliverQtys.value[it.id] = it.qty - (it.delivered_qty ?? 0)
    }
    // Default the next payment to the outstanding balance — staff can lower
    // it for a partial tranche.
    payAmount.value = (o.total_amount ?? 0) - (o.amount_paid ?? 0)
    void loadRounds(o.id)
    if (o.status === 'awaiting_stock') { void refreshShortfall(o.id); void loadRequestStatus(o.id) }
    // Only matters once the order can actually ship: a short-dated batch is
    // not a problem while the order is still being negotiated.
    // Awaiting stock too: short-dated stock does not count toward an order
    // until an executive approves it, so an order held up ONLY by shelf life
    // sits in awaiting_stock — and the request has to be possible from there,
    // or it can never become ready.
    if (o.status === 'awaiting_stock' || o.status === 'ready' || o.status === 'delivered') void loadShortDated(o.id)
    if (o.status === 'delivered' || o.status === 'partial' || o.status === 'paid') {
      void loadPayments(o.id)
      // Deposit accounts are only needed once the order can take a payment.
      void financeStore.fetchCashAccounts()
    }
  }, { immediate: true })

  async function loadRounds(id: number) { rounds.value = await store.fetchNegotiation(id) }

  // ── Executive approval to lock / unlock the terms ─────────────────────────
  // Locking the terms (Agree) and undoing them both go to the executives
  // (termsApprovalData). While a request is pending the order is frozen.
  async function loadTermsRequest(id: number) { termsRequest.value = await termsStore.requestFor(id) }

  const termsPending = computed(() => termsRequest.value?.status === 'pending')
  const lockPending = computed(() => termsPending.value && termsRequest.value?.request_type === 'lock_terms')
  const unlockPending = computed(() => termsPending.value && termsRequest.value?.request_type === 'unlock_terms')
  /** The executive said no to these terms — shown on the order being renegotiated. */
  const lockRejected = computed(() =>
    isNegotiating.value && termsRequest.value?.request_type === 'lock_terms'
    && termsRequest.value.status === 'rejected' && !isWithdrawn(termsRequest.value))
  /** The executives turned down an unapprove request. */
  const unlockRejected = computed(() =>
    termsRequest.value?.request_type === 'unlock_terms' && termsRequest.value.status === 'rejected'
    && !isWithdrawn(termsRequest.value))
  /** Agreed, and nothing delivered or paid yet — the terms can still be undone. */
  const canRequestUnlock = computed(() =>
    (isReady.value || isAwaitingStock.value) && deliveredPct.value === 0
    && !((order()?.amount_paid ?? 0) > 0) && !termsPending.value)
  // Passive: opening an awaiting_stock order only READS the shortfall for display.
  // Advancing the order + minting the PO is the explicit "Re-check stock" button
  // (recheck() → store.recheckStock), never a side effect of viewing.
  async function refreshShortfall(id: number) {
    const result = await store.computeShortfall(id)
    // The dialog stays mounted across orders: a read for an earlier one is dropped.
    if (order()?.id !== id) return
    shortfall.value = result
    prefillDeliverable()
  }

  // While awaiting stock, "Deliver now" starts at what is actually on hand for
  // each short line (never more than what is left), so delivering what is
  // available is one click. Lines with enough stock keep their full remainder.
  // A field the user has typed in is left alone: the stock read can land after
  // they started editing.
  function prefillDeliverable() {
    const left = new Map(shortfall.value.map((s) => [s.product_id, s.on_hand]))
    // Two passes: what the user typed is reserved first, then untouched lines
    // share what is left, so a product's lines never add up to more than its stock.
    for (const it of items.value) {
      const productId = it.product_id
      if (!editedQtys.has(it.id) || productId == null || !left.has(productId)) continue
      left.set(productId, (left.get(productId) ?? 0) - Math.max(0, Number(deliverQtys.value[it.id] ?? 0)))
    }
    for (const it of items.value) {
      if (editedQtys.has(it.id)) continue
      const remainingQty = it.qty - (it.delivered_qty ?? 0)
      const productId = it.product_id
      const take = productId == null || !left.has(productId)
        ? remainingQty
        : Math.max(0, Math.min(remainingQty, left.get(productId) ?? 0))
      if (productId != null && left.has(productId)) left.set(productId, (left.get(productId) ?? 0) - take)
      deliverQtys.value[it.id] = take
    }
  }
  async function loadPayments(id: number) { payments.value = await store.fetchPayments(id) }

  /**
   * Which of this order’s lines are short-dated, and whether an approval
   * already exists for them.
   *
   * Judged on the delivery date being entered, the same day deliver() checks
   * against: a paper DR entered late can need approval for a batch that has
   * expired since, and hiding the request would leave it undeliverable.
   * EXPIRED (on that day) lines are excluded because no approval can make
   * expired goods deliverable, so offering to request one would be a lie.
   */
  function shortDatedAsOf(): Date {
    // An invalid or out-of-range date is refused at delivery anyway; until it
    // is fixed, judge against today.
    return deliveredOn.value && !deliveryDateError.value
      ? new Date(`${deliveredOn.value.slice(0, 10)}T00:00:00`)
      : new Date()
  }
  function shortDatedLines(): ShortDatedBatch[] {
    const asOf = shortDatedAsOf()
    return (order()?.items ?? [])
      .filter((li: any) => {
        const shelf = govtShelfLife(li.product?.expiry_date ?? null, asOf)
        return !shelf.ok && shelf.reason === 'short_dated'
      })
      .map((li: any) => ({
        product_id: li.product_id,
        product_name: li.product?.product_name ?? `Product #${li.product_id}`,
        batch_no: li.product?.batch_no ?? null,
        expiry_date: li.product?.expiry_date ?? null,
      }))
  }
  async function loadShortDated(id: number) {
    shortDatedBatches.value = shortDatedLines()
    shortDatedRequest.value = await shortDatedStore.requestFor(id)
  }
  // A different delivery date can change which lines need approval.
  watch(deliveredOn, () => {
    const o = order()
    if (o && (o.status === 'awaiting_stock' || o.status === 'ready' || o.status === 'delivered')) {
      shortDatedBatches.value = shortDatedLines()
    }
  })

  async function requestShortDatedApproval() {
    const o = order(); if (!o) return
    loading.value = true
    const result = await shortDatedStore.requestApproval({
      orderId: o.id,
      orderNo: o.order_no ?? null,
      batches: shortDatedBatches.value,
      reason: shortDatedNote.value || null,
    })
    loading.value = false
    if (result.success) { shortDatedNote.value = ''; await loadShortDated(o.id) }
  }
  async function loadRequestStatus(id: number) {
    const latest = await procurementStore.fetchLatestRequest(id)
    requestedAt.value = latest?.created_at ?? null
  }

  // Send the "we need these items, can you buy some?" ping to Purchasing.
  // Staff never see supplier info — canvassing now happens only on the
  // Purchasing side (Procurement Requests queue).
  async function notifyPurchasing() {
    const o = order(); if (!o) return
    const { user, error: authError } = await authStore.getCurrentUser()
    if (authError || !user) return
    loading.value = true
    const ok = await procurementStore.notifyPurchasing('inhouse_order', o.id, requestNote.value || undefined, user.id)
    loading.value = false
    if (ok) { requestNote.value = ''; await loadRequestStatus(o.id) }
  }

  // Customer wants a different product on this line — snapshot the new
  // product's cost so profitability stays accurate; offer price is left for
  // the staff to adjust (a swap rarely lands on the exact same price).
  function applyPickedProduct(itemId: number, product: ProductPickerResult) {
    lineProductEdits.value[itemId] = product.id
    lineProductNames.value[itemId] = product.product_name ?? ''
    lineBatchNos.value[itemId] = product.batch_no ?? null
    lineExpiryDates.value[itemId] = product.expiry_date ?? null
    // Always overwrite, never conditionally. Switching from a product costing
    // 100 to one with no recorded cost used to leave 100 behind, so the offer
    // and the saved cost_price carried the PREVIOUS product's figure.
    lineCostEdits.value[itemId] = product.cost_price ?? 0
  }

  function applyPickedProductToNewLine(index: number, product: ProductPickerResult) {
    const line = newLines.value[index]
    if (!line) return
    line.product_id = product.id
    line.product_name = product.product_name ?? ''
    line.unit = product.unit ?? ''
    line.batch_no = product.batch_no ?? null
    line.expiry_date = product.expiry_date ?? null
    line.cost_unit = product.cost_price ?? 0
    if (!line.offer_unit && product.selling_price != null) line.offer_unit = product.selling_price
  }

  function addNewLine() {
    newLines.value.push({
      product_id: null, product_name: '', unit: '', qty: 1, offer_unit: 0, cost_unit: 0,
      batch_no: null, expiry_date: null,
    })
  }
  function removeNewLine(index: number) { newLines.value.splice(index, 1) }

  function removeItem(itemId: number) {
    if (!removedItemIds.value.includes(itemId)) removedItemIds.value.push(itemId)
  }
  function restoreItem(itemId: number) {
    removedItemIds.value = removedItemIds.value.filter((id) => id !== itemId)
  }
  const isRemoved = (itemId: number) => removedItemIds.value.includes(itemId)

  async function recordCounter() {
    const o = order(); if (!o) return
    if (keptItems.value.length + validNewLines.value.length === 0) {
      toast.warning('An order needs at least one line item.'); return
    }
    if (keptItems.value.some((i) => !(qtyFor(i) > 0))) {
      toast.warning('Quantity must be at least 1 — remove the line instead.'); return
    }
    if (newLines.value.some((l) => l.product_id && !(l.qty > 0))) {
      toast.warning('New lines need a quantity of at least 1.'); return
    }
    loading.value = true
    const result = await store.recordOffer({
      orderId: o.id,
      total: proposedTotal.value,
      party: 'company',
      note: offerNote.value,
      removeItemIds: removedItemIds.value,
      addLines: validNewLines.value.map((l) => ({
        product_id: l.product_id!, qty: l.qty, unit_price: l.offer_unit, cost_price: l.cost_unit,
      })),
      lineUpdates: keptItems.value.map((i) => ({
        item_id:    i.id,
        unit_price: lineEdits.value[i.id] ?? i.unit_price,
        qty:        qtyFor(i),
        product_id: lineProductEdits.value[i.id] ?? i.product_id ?? undefined,
        cost_price: lineCostEdits.value[i.id] ?? i.cost_price ?? undefined,
      })),
    })
    loading.value = false
    if (result.success) { offerNote.value = ''; onChanged() }
  }

  // Agree now ASKS: the executives lock the terms from Action Required.
  async function requestTermsApproval() {
    const o = order(); if (!o) return
    if (hasUnsavedLineChanges.value) {
      toast.warning('Record the counter-offer first — the executives approve the saved lines, not unsaved edits.')
      return
    }
    const ok = await confirmDialog(
      `Send the terms of ${o.order_no ?? 'this order'} (${formatCurrency(o.total_amount ?? 0)}) to the executives to approve? `
      + 'The order cannot be changed while they decide.',
      { title: 'Request approval', confirmText: 'Send for approval' },
    )
    if (!ok) return
    loading.value = true
    const result = await termsStore.requestLock({ orderId: o.id, orderType: 'inhouse_order', orderNo: o.order_no })
    loading.value = false
    if (result.success) { await loadTermsRequest(o.id); onChanged() }
  }

  async function withdrawTermsRequest() {
    const o = order(); const r = termsRequest.value
    if (!o || !r || r.status !== 'pending') return
    loading.value = true
    const result = await termsStore.withdraw(r.id)
    loading.value = false
    if (result.success) { await loadTermsRequest(o.id); onChanged() }
  }

  async function requestUnapprove() {
    const o = order(); if (!o) return
    const ok = await confirmDialog(
      `Ask the executives to unapprove the terms of ${o.order_no ?? 'this order'}? If they approve, it goes back to `
      + 'negotiation (its PO number is kept).',
      { title: 'Request unapprove', confirmText: 'Send request', inputLabel: 'Reason (required)' },
    )
    if (!ok) return
    // The dialog blocks an empty box but not one of only spaces.
    const reason = confirmInput.value.trim()
    if (!reason) { toast.error('Give a reason for the unapprove request.'); return }
    loading.value = true
    const result = await termsStore.requestUnlock({ orderId: o.id, orderType: 'inhouse_order', orderNo: o.order_no, reason })
    loading.value = false
    if (result.success) { await loadTermsRequest(o.id); onChanged() }
  }

  async function recheck() {
    const o = order(); if (!o) return
    const result = await store.recheckStock(o.id)
    if (order()?.id === o.id) {
      shortfall.value = result
      prefillDeliverable()
    }
    onChanged()
  }

  async function deliver() {
    const o = order(); if (!o) return
    const lines = items.value
      .map((i) => ({ item_id: i.id, qty: Number(deliverQtys.value[i.id] ?? 0) }))
      .filter((l) => l.qty > 0)
    if (!lines.length) return
    loading.value = true
    const result = await store.deliver(o.id, lines, {
      receivedBy: receivedBy.value || undefined,
      deliveredOn: deliveredOn.value || undefined,
    })
    if (result.success && result.drId) {
      // Pull the freshly-issued DR so the parent dialog can print it.
      issuedReceipt.value = await drStore.fetchDeliveryReceiptById(result.drId)
    }
    loading.value = false
    if (result.success) {
      // That date belonged to the DR just issued; the next one starts at today.
      // Only while that order is still the one open: if staff moved to another
      // order during the save, the date on screen is theirs, not this DR's.
      if (order()?.id === o.id) deliveredOn.value = todayISO()
      onChanged()
    }
  }

  const payInput = computed(() => ({
    amount: payAmount.value,
    discount: payDiscount.value,
    paidOn: payPaidOn.value,
    method: payMethod.value,
    reference: payReference.value,
    remarks: payRemarks.value,
    cashAccountId: payCashAccountId.value,
    cheque: { bank: payChequeBank.value, number: payChequeNo.value, date: payChequeDate.value },
  }))
  /** Why the payment cannot be recorded yet, or null — drives the button. */
  const payProblem = computed(() => settlementProblem(payInput.value, balance.value))

  async function recordPayment() {
    const o = order(); if (!o) return
    const problem = payProblem.value
    if (problem) { toast.warning(problem); return }
    const summary = settlementSummary(payInput.value, balance.value, cashAccountName(payCashAccountId.value))
    const ok = await confirmDialog(summary, { title: 'Confirm Payment', confirmText: 'Record Payment' })
    if (!ok) return

    loading.value = true
    const result = await recordSettlement(payInput.value, (payload) => store.recordPayment({ orderId: o.id, ...payload }))
    loading.value = false
    if (result.discountFailed) toast.warning(discountFailedMessage(payInput.value.amount))
    if (result.success) {
      // A discount that failed stays filled in (with its date) to re-enter.
      if (!result.discountFailed) {
        payDiscount.value = 0
        payPaidOn.value = todayISO()
      }
      payReference.value = ''
      payRemarks.value = ''
      payCashAccountId.value = null
      payMethod.value = 'cash'
      payChequeBank.value = ''
      payChequeNo.value = ''
      payChequeDate.value = ''
      await loadPayments(o.id)
      onChanged()
    }
  }

  /**
   * The order as last RECORDED, for Print Draft. Unsaved counter-offer edits
   * are left out on purpose — the printout states the terms on file, the same
   * ones agree() would lock — and the dialog says so when there are some.
   */
  const draftPrintDocument = computed<DraftPrintDocument | null>(() => {
    const o = order()
    if (!o) return null
    return {
      docNo: o.order_no,
      date: o.created_at,
      customer: o.customer ?? null,
      meta: [
        { label: 'Govt PR', value: o.govt_po_no },
        { label: 'Govt PR Amount', value: o.po_amount != null ? formatCurrency(o.po_amount) : null },
        { label: 'Company PO', value: o.po_no },
      ],
      lines: items.value.map((i) => ({
        product_id: i.product_id,
        product_name: i.product?.product_name ?? '',
        unit: i.product?.unit ?? null,
        qty: i.qty,
        unit_price: i.unit_price,
        cost_price: i.cost_price,
      })),
      remarks: o.remarks,
      notice: hasUnsavedLineChanges.value
        ? 'Some counter-offer changes are not recorded yet. This prints the order as last recorded — record the counter-offer first to include them.'
        : null,
    }
  })

  return {
    draftPrintDocument,
    loading, rounds, shortfall, payments, lineEdits, lineProductEdits, lineCostEdits, lineProductNames,
    lineBatchNos, lineExpiryDates, offerNote, deliverQtys, markQtyEdited,
    lineQtyEdits, newLines, hasUnsavedLineChanges, isRemoved, removeItem, restoreItem, addNewLine, removeNewLine, applyPickedProductToNewLine,
    receivedBy, deliveredOn, orderDay, deliveryDateError, deliveryBackdated, issuedReceipt,
    payAmount, payMethod, payReference, payRemarks, payCashAccountId, cashAccountOptions,
    payDiscount, payPaidOn, payProblem,
    payChequeBank, payChequeNo, payChequeDate,
    requestedAt, requestNote,
    shortDatedBatches, shortDatedRequest, shortDatedNote,
    loadShortDated, requestShortDatedApproval,
    items, status, isNegotiating, isAwaitingStock, isReady, isDelivered, isPartiallyPaid, isPaid, canRecordPayment, canDeliver, allLinesDelivered,
    proposedTotal, proposedCost, proposedRatio, lineTotal, newLineTotal, ratioLabel, ratioClass, profitLabel, marginLabel, deliveredPct, remaining, balance, paidPct,
    applyPickedProduct, recordCounter, recheck, deliver, recordPayment, notifyPurchasing,
    termsRequest, termsPending, lockPending, unlockPending, lockRejected, unlockRejected, canRequestUnlock,
    requestTermsApproval, withdrawTermsRequest, requestUnapprove,
  }
}
