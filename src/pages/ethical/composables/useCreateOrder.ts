import { ref, computed, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useToast } from 'vue-toastification'
import { useEthicalDataStore } from '@/stores/ethicalData'
import type { EthicalOrderType } from '@/stores/ethicalData'
import type { ProductPickerResult } from '@/stores/productsData'
import { useAgentsDataStore } from '@/stores/agentsData'
import { useOutletsDataStore } from '@/stores/outletsData'
import { useStockSourcingStore } from '@/stores/stockSourcingData'
import type { LocationStock, StockLocationId } from '@/stores/stockSourcingData'
import { parseTermDays, toLocalISODate } from '@/utils/helpers'
import { documentDateProblem } from '@/utils/documentDate'
import { useCustomerPicker } from '@/composables/useCustomerPicker'
import { useFormDraft } from '@/composables/useFormDraft'
import type { DraftPrintDocument } from '@/components/orderPrint/useDraftOrderPrint'
import { useTermsApprovalStore, isWithdrawn } from '@/stores/termsApprovalData'
import type { TermsRequest } from '@/stores/termsApprovalData'

const toast = useToast()

const round2 = (n: number) => Math.round(n * 100) / 100

type FormLine = {
  product_id: number | null
  // The product's own details are held ON the line. The products store only
  // ever returns the first 1,000 of 2,401 rows (Supabase caps an unranged
  // request), so a product chosen through the search dialog is usually absent
  // from it — the below-cost guard and the re-price-on-customer-change below
  // both used to silently find nothing for those products.
  product_name: string
  brand: string | null
  unit: string
  /** System price snapshot — re-priced against the customer's markup. */
  selling: number
  /** Company cost snapshot — drives the below-cost guard. */
  cost: number | null
  quantity: number
  unit_price: number
}

/** One line of the "where is this coming from" panel shown before submit. */
export type SourcingPreviewRow = {
  /** Unique per ROW, not per product: two lines may name the same product. */
  key: string
  product_id: number
  product_name: string
  need: number
  take: number
  short: number
  /** Short because the batch expired, not because the shelf is empty. */
  expired: boolean
  /** Other locations holding this product, for a short line. */
  elsewhere: LocationStock[]
}

export function useCreateOrder(onCreated: () => void) {
  const ethical = useEthicalDataStore()
  const agentsStore = useAgentsDataStore()
  const outletsStore = useOutletsDataStore()
  const sourcingStore = useStockSourcingStore()

  const { agents } = storeToRefs(agentsStore)
  const { outlets } = storeToRefs(outletsStore)
  const { locations } = storeToRefs(sourcingStore)

  const loading = ref(false)
  const customerId = ref<number | null>(null)
  const agentId = ref<number | null>(null)
  // WHO is selling — the ethical branch. Distinct from where the stock comes
  // from: a branch whose own store is empty still sells, sourcing from main.
  const outletId = ref<number | null>(null)
  // Where the stock comes from. null = the main warehouse, which is also the
  // default: it holds the bulk of the catalogue.
  const sourceLocationId = ref<StockLocationId>(null)
  const remarks = ref('')
  // The invoice date: today, or the date on a paper invoice entered late. The
  // sale books — and the terms run — from it. Deliberately NOT in the form
  // draft below: a draft saved yesterday would quietly restore yesterday's date
  // and backdate the invoice.
  const today = () => toLocalISODate(new Date())
  const invoiceDate = ref(today())
  const invoiceDateError = computed(() => documentDateProblem(invoiceDate.value, 'invoice date'))
  const invoiceBackdated = computed(() => !!invoiceDate.value && invoiceDate.value !== today())
  const lines = ref<FormLine[]>([])
  // Set while the form is editing a saved server-side draft (still haggling —
  // lines/qty/prices open until it is invoiced). null = a brand-new order.
  const editingDraftId = ref<number | null>(null)
  const isEditingDraft = computed(() => editingDraftId.value !== null)

  // Invoicing (locking the terms) is an executive's call: staff submit the
  // draft and it waits in Action Required. While it waits the draft is frozen.
  const termsStore = useTermsApprovalStore()
  const termsRequest = ref<TermsRequest | null>(null)
  const draftPending = computed(() => termsRequest.value?.status === 'pending')
  /** The executives turned these terms down — shown so staff know what to fix. */
  const draftRejected = computed(() =>
    termsRequest.value?.request_type === 'lock_terms' && termsRequest.value.status === 'rejected'
    && !isWithdrawn(termsRequest.value))
  async function loadTermsRequest(orderId: number) { termsRequest.value = await termsStore.requestFor(orderId) }

  // Persist a draft so a reload / crash mid-entry doesn't wipe the order.
  // sourceLocationId is deliberately excluded from the "touched" check — it
  // defaults on open, so it isn't a sign the user actually started.
  // v2: discount/rebate/terms are no longer hand-entered refs (they derive from
  // the customer's trade profile now), so they're dropped from the persisted set
  // — the version bump discards any old v1 draft that still carried them.
  // v4: outletId became sourceLocationId (an outlet id and a warehouse id are
  // different keys, so a restored v3 draft would point at the wrong location).
  // v5: outletId is back ALONGSIDE sourceLocationId — branch and stock source
  // are separate facts, so a v4 draft is missing the branch entirely.
  const draft = useFormDraft({
    key: 'ethical-create-order',
    version: 5,
    refs: { customerId, agentId, outletId, sourceLocationId, remarks, lines },
    isEmpty: () => customerId.value == null && agentId.value == null && !remarks.value
      && !lines.value.some((l) => l.product_id != null || l.unit_price > 0),
    // A saved draft lives on the server; mirroring it here would clobber the
    // new-order draft the user may have in progress.
    enabled: () => editingDraftId.value === null,
  })

  // Searches ALL customers, not just department='ethical' — see useCustomerPicker.
  const { search: customerSearch, customerOptions, selectedCustomer, discountProfile, init: initCustomerPicker } =
    useCustomerPicker(customerId)

  const agentOptions = computed(() =>
    agents.value.map(a => ({ title: a.name, value: a.id })))

  const outletOptions = computed(() =>
    outlets.value.filter(o => o.channel === 'ethical' && o.is_active).map(o => ({ title: o.name, value: o.id })))

  const locationOptions = computed(() =>
    locations.value.map(l => ({ title: l.name, value: l.id })))

  const sourceLocationName = computed(
    () => sourcingStore.locationById(sourceLocationId.value).name)

  // PRICE = SYSTEM PRICE / DIVISOR, DIVISOR = (100 - MARKUP)% — the client's
  // trade-profile pricing formula (customersData.ts markup_percent). Falls
  // back to the plain system price when the customer has no markup set.
  function priceForCustomer(systemPrice: number): number {
    const markup = discountProfile.value.markupPercent ?? selectedCustomer.value?.markup_percent
    if (markup == null) return systemPrice
    const divisor = (100 - markup) / 100
    if (divisor <= 0) return systemPrice
    return round2(systemPrice / divisor)
  }

  const markupDivisorLabel = computed(() => {
    const markup = discountProfile.value.markupPercent ?? selectedCustomer.value?.markup_percent
    if (markup == null) return null
    return `System Price / ${100 - markup}%`
  })

  const validLines = computed(() => lines.value.filter(l => l.product_id != null && l.quantity > 0))
  // Over the lines that are actually saved (and printed), not every row on the
  // form: a priced row with no product used to swell the subtotal — and with
  // it the discount, rebate and ads saved on the order.
  const subtotal = computed(() => validLines.value.reduce((s, l) => s + l.quantity * l.unit_price, 0))

  // Discount & rebate rates come from the customer's trade profile — locked, not
  // hand-entered per order (single source of truth on the customer). Discount is
  // a real on-invoice price reduction, so it lowers the total. A REBATE is a
  // deferred incentive PAID OUT SEPARATELY to the customer/MSR (cash/GCash per
  // the customer's rebate_payment_mode); it is accrued here for the eventual
  // payout but is intentionally NOT subtracted from what the customer owes.
  // Rates come from the `discounts` table (one row per component of the deal),
  // not from the customer's single-value columns — see discountsData.
  //
  // A profile that doesn't reconcile is NOT priced from: 126 of 1,142 customers
  // have components that don't add up to the agreed total (mostly dropped parts
  // of a multi-recipient split), and guessing there would misstate the invoice.
  // Those fall back to 0% so staff enter the figure deliberately against the
  // recorded terms.
  const termsNeedReview = computed(() =>
    discountProfile.value.rows.length > 0 && !discountProfile.value.reconciles)
  const priceable = computed(() => !termsNeedReview.value)

  const discountRate = computed(() => priceable.value ? discountProfile.value.discountRate : 0)
  const rebateRate = computed(() => priceable.value ? discountProfile.value.rebateRate : 0)
  // In-kind marketing give ("food and drinks instead of cash"). Economically the
  // same erosion as a rebate and it must count against the markup, but it posts
  // to 6010 Ads & Promo rather than 6030, so it is tracked as its own rate.
  const adsRate = computed(() => priceable.value ? discountProfile.value.adsRate : 0)
  const discountAmount = computed(() => round2(subtotal.value * discountRate.value / 100))
  const rebateAmount = computed(() => round2(subtotal.value * rebateRate.value / 100))
  const adsAmount = computed(() => round2(subtotal.value * adsRate.value / 100))
  // term_days is free text in the live data ('60 Days', 'COD', 'Consignment ').
  // Falls back to 0 (due on invoice) when the customer's arrangement carries no
  // day count — the order still needs a concrete due date, unlike AR aging,
  // which deliberately leaves such rows un-aged.
  const termsDays = computed(() => parseTermDays(selectedCustomer.value?.term_days) ?? 0)
  const total = computed(() => subtotal.value - discountAmount.value)
  // Counted from the invoice date, on the calendar date itself (the same sum
  // confirmDraft writes), so the hour and the timezone cannot shift it a day.
  const dueDatePreview = computed(() => {
    const [y, m, d] = (invoiceDate.value || today()).split('-').map(Number)
    return toLocalISODate(new Date(y, m - 1, d + termsDays.value))
  })

  // ---- Profitability guardrails -------------------------------------------
  // Discount and rebate BOTH scale off the line price, so together they're the
  // share of the price we don't keep. What we actually realize per unit is
  //   net = unit_price * (1 - (discount + rebate)/100)
  // — the invoice alone overstates this, because the rebate is real cash paid
  // out later even though it never appears on the invoice.
  const giveawayRate = computed(() => discountRate.value + rebateRate.value + adsRate.value)
  const netUnitPrice = (unitPrice: number) => round2(unitPrice * (1 - giveawayRate.value / 100))
  const netRevenue = computed(() => round2(subtotal.value * (1 - giveawayRate.value / 100)))

  // 🟠 A line whose net lands under the product's cost is sold at a real loss.
  // WARNED, not blocked (2026-11-11): selling below cost is sometimes a
  // deliberate marketing call, and the business asked for it to be allowed.
  // Lines with no cost_price on the master can't be judged, so they're skipped
  // rather than guessed at.
  // Carries only WHICH line is underpriced — not the net or the cost behind the
  // judgement. Selling staff must not see company cost, so the figures are not
  // handed to the template at all rather than merely left unrendered.
  type BelowCostLine = { index: number; name: string }
  const belowCostLines = computed<BelowCostLine[]>(() =>
    lines.value.flatMap((l, index) => {
      if (l.product_id == null || l.cost == null) return []
      const net = netUnitPrice(l.unit_price)
      return net < l.cost ? [{ index, name: l.product_name }] : []
    }))
  const hasBelowCostLine = computed(() => belowCostLines.value.length > 0)
  const lineBelowCost = (i: number) => belowCostLines.value.some(b => b.index === i)

  // 🟡 The markup is the budget that funds the discount + rebate: net returns to
  // exactly the system price when (discount + rebate) == markup. Past that the
  // order still clears cost but nets below system price — worth flagging, not
  // blocking (a deliberate promo is the business's call).
  const erodesSystemPrice = computed(() => {
    if (giveawayRate.value === 0) return false
    const markup = discountProfile.value.markupPercent ?? selectedCustomer.value?.markup_percent
    // No markup set -> price IS the system price, so any giveaway erodes it.
    return markup == null ? true : giveawayRate.value > markup
  })

  // ---- Sourcing preview ----------------------------------------------------
  // Shows WHERE the stock comes from before the order is placed, so a shortfall
  // is seen while it can still be acted on rather than discovered afterwards as
  // an `awaiting_stock` order. Read-only: it moves no stock and creates nothing.
  //
  // It calls the SAME planner createOrder uses, so the split shown here and the
  // split actually written cannot disagree.
  const sourcingPreview = ref<SourcingPreviewRow[]>([])
  const sourcingLoading = ref(false)
  // Every async fetch here needs a ticket: the user changes location and lines
  // faster than the round trips return, and without it a stale response
  // overwrites a newer one and the panel describes the wrong location.
  let previewSeq = 0

  async function refreshSourcing() {
    const requestId = ++previewSeq
    const wanted = validLines.value
    if (!wanted.length) {
      sourcingPreview.value = []
      return
    }

    sourcingLoading.value = true
    try {
      const plan = await sourcingStore.planSourcing(
        sourceLocationId.value,
        wanted.map(l => ({ product_id: l.product_id!, quantity: l.quantity })),
      )
      // A failed read is not a shortage — show nothing rather than a panel
      // claiming every line is short.
      if (!plan) {
        if (requestId === previewSeq) sourcingPreview.value = []
        return
      }
      // Only look up other locations for lines that actually came up short.
      const shortIds = plan.filter(p => p.short > 0).map(p => p.product_id)
      const elsewhere = shortIds.length
        ? await sourcingStore.availabilityAcross(shortIds)
        : new Map<number, LocationStock[]>()

      if (requestId !== previewSeq) return
      sourcingPreview.value = plan.map((p, i) => ({
        key: `${i}-${p.product_id}`,
        product_id: p.product_id,
        product_name: wanted[i]?.product_name ?? `#${p.product_id}`,
        need: p.need,
        take: p.take,
        short: p.short,
        expired: p.expired,
        // The chosen source is already shown on the line; listing it again as
        // an alternative would read as if stock were available twice.
        elsewhere: (elsewhere.get(p.product_id) ?? [])
          .filter(e => e.location.id !== sourceLocationId.value),
      }))
    } finally {
      if (requestId === previewSeq) sourcingLoading.value = false
    }
  }

  let sourcingDebounce: ReturnType<typeof setTimeout> | undefined
  watch(
    // Quantity and product changes both move the figures, so watch the values
    // rather than the array identity.
    () => [sourceLocationId.value, validLines.value.map(l => `${l.product_id}:${l.quantity}`).join(',')],
    () => {
      if (sourcingDebounce) clearTimeout(sourcingDebounce)
      sourcingDebounce = setTimeout(() => { void refreshSourcing() }, 300)
    },
  )

  const shortSourcingRows = computed(() => sourcingPreview.value.filter(r => r.short > 0))
  const hasSourcingShortfall = computed(() => shortSourcingRows.value.length > 0)

  function addLine() {
    lines.value.push({
      product_id: null, product_name: '', brand: null, unit: '',
      selling: 0, cost: null, quantity: 1, unit_price: 0,
    })
  }
  function removeLine(i: number) { lines.value.splice(i, 1) }

  function applyPickedProduct(i: number, product: ProductPickerResult) {
    const line = lines.value[i]
    if (!line) return
    line.product_id   = product.id
    line.product_name = product.product_name ?? ''
    line.brand        = product.brand
    line.unit         = product.unit ?? ''
    line.selling      = product.selling_price ?? 0
    line.cost         = product.cost_price
    line.unit_price   = priceForCustomer(line.selling)
  }

  function onCustomerChange() {
    const c = customerOptions.value.find(o => o.value === customerId.value)
    if (c && c.agent) agentId.value = c.agent
    // Re-price existing lines for the newly selected customer's markup —
    // still just a default, unit_price stays manually editable per line.
    for (const line of lines.value) {
      if (line.product_id != null) line.unit_price = priceForCustomer(line.selling)
    }
  }

  // Shared checks for every way of leaving the form with a saved order.
  function validateForm(): boolean {
    if (!customerId.value) { toast.warning('Select a customer.'); return false }
    if (!outletId.value) { toast.warning('Select a branch.'); return false }
    if (!validLines.value.length) { toast.warning('Add at least one product with quantity.'); return false }
    if (!invoiceDate.value) { toast.warning('Enter the invoice date.'); return false }
    // Checked against the clock now, not the cached computed: a form left open
    // past midnight would otherwise judge the date against yesterday.
    const dateProblem = documentDateProblem(invoiceDate.value, 'invoice date')
    if (dateProblem) { toast.warning(dateProblem); return false }
    // Below cost is allowed (a marketing call) and ₱0 is a free giveaway, but a
    // negative price is a typo — other lines could hide it in the total.
    const negative = validLines.value.find(l => !(Number(l.unit_price) >= 0))
    if (negative) {
      toast.warning(`${negative.product_name || 'A line'} has a price below zero. Enter 0 for a free item.`)
      return false
    }
    return true
  }

  function buildPayload() {
    return {
      customerId: customerId.value!,
      agentId: agentId.value,
      outletId: outletId.value!,
      sourceLocationId: sourceLocationId.value,
      discount: discountAmount.value || undefined,
      rebate: rebateAmount.value || undefined,
      ads: adsAmount.value || undefined,
      termsDays: termsDays.value || undefined,
      remarks: remarks.value || undefined,
      // Only an earlier day is kept on the draft; today means "dated the day
      // it is invoiced", as before. Compared with today as of THIS save: open
      // the form on the 30th and save on the 1st, and the 30th is now earlier.
      invoiceDate: invoiceDate.value && invoiceDate.value !== today() ? invoiceDate.value : undefined,
      lines: validLines.value.map(l => ({
        product_id: l.product_id!,
        quantity: l.quantity,
        unit_price: l.unit_price,
        // Snapshotted at order time — the same figure the below-cost guard
        // checks against, so the ledger and the guard agree.
        cost_price: l.cost,
      })),
    }
  }

  function finish() {
    // Only a NEW order owns the local form draft; clearing it while editing a
    // saved draft would throw away an unrelated order the user has in progress.
    if (!isEditingDraft.value) draft.clear()
    reset()
    onCreated()
  }

  // Still haggling: save without invoicing. No stock moves, no EO number.
  // A below-cost line is allowed here on purpose — the price is still being
  // negotiated; the guard bites when the terms are locked (submit).
  async function saveAsDraft() {
    if (!validateForm()) return
    loading.value = true
    const result = await ethical.saveDraft({ ...buildPayload(), draftId: editingDraftId.value ?? undefined })
    loading.value = false
    if (result.success) finish()
  }

  // Submit for approval: saves the draft as it stands, then asks the
  // executives to lock the terms. They invoice it from Action Required — that
  // is when the EO number is issued and the stock is drawn.
  async function submit() {
    if (!validateForm()) return
    // A below-cost line is allowed (a marketing call); the dialog has already
    // warned which lines it is.

    const startedNew = editingDraftId.value === null
    loading.value = true
    try {
      // Save the latest edits first — the executives approve what is on the server.
      const saved = await ethical.saveDraft(
        { ...buildPayload(), draftId: editingDraftId.value ?? undefined }, { silent: true },
      )
      if (!saved.success || saved.orderId == null) return
      // Adopt the draft at once: if the request below fails, a retry re-saves
      // THIS draft rather than creating a second one for the same lines.
      editingDraftId.value = saved.orderId
      // A new order now lives on the server, so its browser copy is done with.
      // Left behind, the next New Order would reopen it and a second submit
      // would file the same sale twice. (Done here, not on finish(), which
      // now sees a saved draft and keeps the copy.)
      if (startedNew) draft.clear()
      const requested = await termsStore.requestLock({ orderId: saved.orderId, orderType: 'ethical_order', orderNo: null })
      if (requested.success) finish()
    } finally {
      loading.value = false
    }
  }

  async function withdrawTermsRequest() {
    const r = termsRequest.value
    if (!r || r.status !== 'pending' || editingDraftId.value === null) return
    loading.value = true
    const result = await termsStore.withdraw(r.id)
    loading.value = false
    if (result.success) await loadTermsRequest(editingDraftId.value)
  }

  // Reopen a saved draft in this form. Line details come off the order's own
  // product join, since the products store only holds the first page of rows.
  function loadDraft(order: EthicalOrderType) {
    editingDraftId.value = order.id
    customerId.value = order.customer_id
    agentId.value = order.agent_id
    outletId.value = order.outlet_id
    sourceLocationId.value = order.warehouse_id ?? null
    remarks.value = order.remarks ?? ''
    invoiceDate.value = order.picked_invoice_date ?? today()
    lines.value = (order.items ?? []).map(it => ({
      product_id:   it.product_id,
      product_name: it.product?.product_name ?? '',
      brand:        it.product?.brand ?? null,
      unit:         it.product?.unit ?? '',
      selling:      it.product?.selling_price ?? 0,
      cost:         it.cost_price ?? it.product?.cost_price ?? null,
      quantity:     it.quantity,
      unit_price:   it.unit_price,
    }))
    if (!lines.value.length) addLine()
  }

  async function discardDraft() {
    if (editingDraftId.value === null) return
    loading.value = true
    const result = await ethical.deleteDraft(editingDraftId.value)
    loading.value = false
    if (result.success) finish()
  }

  function reset() {
    const wasEditingDraft = isEditingDraft.value
    editingDraftId.value = null
    customerId.value = null
    agentId.value = null
    outletId.value = null
    sourceLocationId.value = null
    remarks.value = ''
    invoiceDate.value = today()
    lines.value = []
    sourcingPreview.value = []
    addLine()
    // Leaving a server draft: put the new-order autosave back into the refs.
    // Otherwise the blanked form gets autosaved as "empty" and wipes it.
    if (wasEditingDraft) draft.restore()
  }

  async function init(draftOrder: EthicalOrderType | null = null) {
    // Load the saved draft BEFORE the pickers init, so the customer picker
    // resolves the draft's customer rather than an empty selection.
    termsRequest.value = null
    if (draftOrder) {
      loadDraft(draftOrder)
      void loadTermsRequest(draftOrder.id)
    }
    await initCustomerPicker()
    if (!agents.value.length) await agentsStore.fetchAgents({ activeOnly: true })
    if (!outlets.value.length) await outletsStore.fetchOutlets()
    if (!locations.value.length) await sourcingStore.fetchLocations()
    // Restore a locally-autosaved new order, then fall back to defaults for
    // anything blank. Never over a server draft being edited. A new order's
    // invoice date starts at today as of THIS opening — the composable may
    // have been created on an earlier day, and the autosave doesn't keep it.
    if (!draftOrder) {
      invoiceDate.value = today()
      draft.restore()
    }
    if (!outletId.value) outletId.value = outletOptions.value[0]?.value ?? null
    if (!lines.value.length) addLine()
    // A restored draft can arrive with lines already on it, so the panel has to
    // be filled here — the watcher only fires on subsequent changes.
    await refreshSourcing()
  }

  /**
   * What is on screen right now, for Print Draft — saved or not. A draft has no
   * EO number yet (that is minted on confirm), so none is shown. Totals use the
   * same subtotal and discount as the form; the rebate is a separate payout,
   * not an invoice deduction, so like the invoice it is not printed.
   */
  const draftPrintDocument = computed<DraftPrintDocument>(() => ({
    docNo: null,
    date: invoiceBackdated.value ? invoiceDate.value : null,
    customer: selectedCustomer.value ?? null,
    meta: [
      { label: 'Medical Sales Representative', value: agentOptions.value.find((a) => a.value === agentId.value)?.title },
      { label: 'Terms', value: termsDays.value ? `Net ${termsDays.value} days` : null },
    ],
    lines: lines.value.map((l) => ({
      product_id: l.product_id,
      product_name: l.product_name,
      unit: l.unit || null,
      qty: l.quantity,
      unit_price: l.unit_price,
      // Never passed: selling staff are not shown company cost (see the
      // below-cost warning), so it must not be printable from here either.
      cost_price: null,
    })),
    discount: discountAmount.value,
    remarks: remarks.value || null,
    notice: isEditingDraft.value ? null : 'This draft is not saved yet. Save it to keep it.',
  }))

  return {
    draftPrintDocument,
    loading, customerId, agentId, outletId, sourceLocationId, remarks, lines, editingDraftId, isEditingDraft,
    invoiceDate, invoiceDateError, invoiceBackdated, today,
    customerSearch, customerOptions, selectedCustomer, agentOptions,
    outletOptions, locationOptions, sourceLocationName,
    sourcingPreview, sourcingLoading, shortSourcingRows, hasSourcingShortfall, refreshSourcing,
    subtotal, discountRate, discountAmount, rebateRate, rebateAmount, adsRate, adsAmount,
    termsDays, total, dueDatePreview, discountProfile, termsNeedReview,
    markupDivisorLabel,
    giveawayRate, netRevenue, belowCostLines, hasBelowCostLine, lineBelowCost, erodesSystemPrice,
    addLine, removeLine, applyPickedProduct, onCustomerChange, submit, saveAsDraft, discardDraft, reset, init,
    termsRequest, draftPending, draftRejected, withdrawTermsRequest,
  }
}
