<script setup lang="ts">
import MoneyField from '@/components/inputs/MoneyField.vue'
import { ref, watch } from 'vue'
import { useOrderDetail } from '../composables/useOrderDetail'
import DeliveryReceiptDialog from '@/components/deliveryReceipts/DeliveryReceiptDialog.vue'
import DraftOrderPrintDialog from '@/components/orderPrint/DraftOrderPrintDialog.vue'
import ChangeRequestDialog from '@/components/changeRequests/dialogs/ChangeRequestDialog.vue'
import { useChangeRequestFiling } from '@/composables/useChangeRequestFiling'
import { useChangeRequestsDataStore } from '@/stores/changeRequestsData'
import type { InhouseOrderType } from '@/stores/inhouseData'
import type { ProductPickerResult } from '@/stores/productsData'
import ProductPickerDialog from '@/components/products/ProductPicker.vue'
import type { CollectionType } from '@/stores/ethicalData'
import { chequeLabel, collectionMethodLabel, collectionPaymentMethodOptions, isCreditSettlement } from '@/utils/paymentMethods'
import { collectionVoidSummary, todayISO } from '@/composables/collectionEntry'
import CollectionPaymentFields from '@/components/collections/CollectionPaymentFields.vue'
import { formatCurrency, formatDatePR_ISO, formatExpiryLabel, tidyNegotiationNote } from '@/utils/helpers'

const props = defineProps<{
  modelValue: boolean
  order: InhouseOrderType | null
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'changed'): void
}>()

const {
  loading, rounds, shortfall, payments, lineEdits, lineCostEdits, lineProductNames,
  lineBatchNos, lineExpiryDates, offerNote, deliverQtys, markQtyEdited,
  lineQtyEdits, newLines, hasUnsavedLineChanges, isRemoved, removeItem, restoreItem, addNewLine, removeNewLine, applyPickedProductToNewLine,
  receivedBy, deliveredOn, orderDay, deliveryDateError, deliveryBackdated, issuedReceipt,
  payAmount, payMethod, payChequeBank, payChequeNo, payChequeDate, payReference, payRemarks,
  payDiscount, payPaidOn, payProblem,
  requestedAt, requestNote,
  draftPrintDocument,
  items, isNegotiating, isAwaitingStock, isReady, isDelivered, isPartiallyPaid, isPaid, canRecordPayment, canDeliver, allLinesDelivered,
  shortDatedBatches, shortDatedRequest, shortDatedNote, requestShortDatedApproval,
  proposedTotal, proposedCost, lineTotal, newLineTotal, ratioLabel, ratioClass, profitLabel, marginLabel, deliveredPct, remaining, balance, paidPct,
  payCashAccountId, cashAccountOptions,
  applyPickedProduct, recordCounter, recheck, deliver, recordPayment, notifyPurchasing,
  termsRequest, lockPending, unlockPending, lockRejected, unlockRejected, canRequestUnlock,
  requestTermsApproval, withdrawTermsRequest, requestUnapprove,
} = useOrderDetail(() => props.order, () => emit('changed'))

// Counter-offer product swap goes through the shared search dialog — the
// products store only holds the first page of a 2.4k-row file.
// The picker serves both a saved line (swap) and a line added this round.
const showProductPicker = ref(false)
const pickerTarget = ref<{ kind: 'item'; itemId: number } | { kind: 'new'; index: number } | null>(null)

function openProductPicker(itemId: number) {
  pickerTarget.value = { kind: 'item', itemId }
  showProductPicker.value = true
}

function openNewLinePicker(index: number) {
  pickerTarget.value = { kind: 'new', index }
  showProductPicker.value = true
}

function onProductSelected(product: ProductPickerResult) {
  const target = pickerTarget.value
  if (!target) return
  if (target.kind === 'item') applyPickedProduct(target.itemId, product)
  else applyPickedProductToNewLine(target.index, product)
  pickerTarget.value = null
}

// Pop the printable DR as soon as one is issued by a delivery.
const showReceipt = ref(false)
const showDraftPrint = ref(false)
watch(issuedReceipt, (dr) => { if (dr) showReceipt.value = true })

// Undoing a recorded payment now needs executive approval (void-only).
const { showDialog: crDialog, config: crConfig, isPending: crPending, loadPending: crLoad, open: crOpen, submit: crSubmit, submitting: crSubmitting } =
  useChangeRequestFiling(useChangeRequestsDataStore())
watch(payments, () => { void crLoad() })

function requestUndoPayment(p: CollectionType) {
  if (!props.order) return
  crOpen({
    // Must be the ORDER's transaction id — change_requests.transaction_id is
    // FK'd to transactions.id, and a payment is a `collections` row, not a
    // transactions row. Which payment this targets travels via meta below.
    id: props.order.id,
    ref: props.order.order_no ?? null,
    fields: [
      { key: 'amount', label: 'Amount', value: p.amount ?? 0, type: 'number' },
      { key: 'payment_method', label: 'Payment Method', value: p.payment_method, type: 'select', items: collectionPaymentMethodOptions },
      { key: 'reference_no', label: 'Reference / OR #', value: p.reference_no, type: 'text' },
      { key: 'cheque_bank', label: 'Cheque bank', value: p.cheque_bank ?? null, type: 'text' },
      { key: 'cheque_no', label: 'Cheque no.', value: p.cheque_no ?? null, type: 'text' },
      { key: 'cheque_date', label: 'Cheque date', value: p.cheque_date ?? null, type: 'date' },
      { key: 'remarks', label: 'Payment note', value: p.remarks, type: 'text' },
    ],
    voidSummary: collectionVoidSummary(p.amount ?? 0, p.payment_method, props.order.order_no ?? null),
    // A discount / return credit has its own ledger entry: void it and enter
    // it again rather than edit it into a cash payment.
    allowEdit: !isCreditSettlement(p.payment_method),
    allowVoid: true,
    meta: { __collection_id: { from: p.id, to: p.id } },
  })
}

const productName = (id: number | null) =>
  items.value.find((i) => i.product_id === id)?.product?.product_name ?? `#${id}`
</script>

<template>
  <v-dialog :model-value="modelValue" max-width="920" scrollable
    @update:model-value="emit('update:modelValue', $event)">
    <v-card rounded="lg" v-if="order">
      <v-card-title class="pa-4 pa-sm-5 pb-2 d-flex justify-space-between align-center">
        <div>
          <div class="text-h6 font-weight-bold">{{ order.order_no }}</div>
          <div class="text-caption text-medium-emphasis">
            {{ order.customer?.name ?? '—' }} · PO: {{ order.po_no ?? '— (assigned once stock is confirmed)' }}
            · Govt PR: {{ order.govt_po_no ?? '—' }}
            · PR Amount: {{ order.po_amount != null ? formatCurrency(order.po_amount) : '—' }}
          </div>
        </div>
        <div class="d-flex align-center ga-1">
          <!-- While still being negotiated: a draft of the order to review or
               hand to the customer, with batch and expiry per line. -->
          <v-btn
            v-if="isNegotiating"
            variant="tonal"
            size="small"
            class="text-none"
            prepend-icon="mdi-printer"
            @click="showDraftPrint = true"
          >
            Print Draft
          </v-btn>
          <v-btn icon="mdi-close" variant="text" size="small" @click="emit('update:modelValue', false)" />
        </div>
      </v-card-title>
      <v-divider />

      <v-card-text class="pa-4 pa-sm-5">
        <!-- The notes typed when the order was placed. Always saved, but never
             shown on this screen, so staff took them for lost. -->
        <v-sheet v-if="order.remarks" border rounded="lg" class="px-3 py-2 mb-4">
          <div class="text-caption text-medium-emphasis">Notes</div>
          <div class="text-body-2" style="white-space: pre-wrap">{{ order.remarks }}</div>
        </v-sheet>
        <!-- delivery progress -->
        <div class="d-flex justify-space-between text-body-2 mb-1">
          <span class="font-weight-medium">Delivery progress</span><span>{{ deliveredPct }}%</span>
        </div>
        <v-progress-linear :model-value="deliveredPct" height="8" rounded color="teal" class="mb-4" />

        <!-- ── NEGOTIATION ─────────────────────────────── -->
        <v-card variant="outlined" rounded="lg" class="mb-4">
          <v-card-title class="text-subtitle-2 font-weight-bold pa-3">Negotiation</v-card-title>
          <v-divider />
          <v-card-text class="pa-3">
            <div v-if="rounds.length" class="mb-3">
              <div v-for="r in rounds" :key="r.id" class="d-flex justify-space-between text-caption py-1" style="border-bottom:1px solid #eee">
                <span><b class="text-uppercase">{{ r.action }}</b> — {{ tidyNegotiationNote(r.description) }}</span>
                <span class="text-medium-emphasis">{{ formatDatePR_ISO(r.created_at) }}</span>
              </div>
            </div>
            <div v-else class="text-caption text-medium-emphasis mb-2">No rounds yet — the customer's initial offer is the order total.</div>

            <!-- Sent to the executives: frozen until they decide, so what they
                 approve is what they were shown. -->
            <v-alert
              v-if="isNegotiating && lockPending"
              type="info"
              variant="tonal"
              density="compact"
              class="mb-1"
            >
              <div class="d-flex align-center flex-wrap ga-2">
                <span class="flex-grow-1">
                  Awaiting executive approval to lock these terms —
                  <b>{{ formatCurrency(order.total_amount ?? 0) }}</b>, sent {{ formatDatePR_ISO(termsRequest?.created_at) }}.
                  The order can't be changed meanwhile.
                </span>
                <v-btn size="small" variant="text" class="text-none" :loading="loading" @click="withdrawTermsRequest">
                  Withdraw request
                </v-btn>
              </div>
            </v-alert>

            <template v-if="isNegotiating && !lockPending">
              <v-alert v-if="lockRejected" type="warning" variant="tonal" density="compact" class="mb-3">
                Not approved by the executives on {{ formatDatePR_ISO(termsRequest?.resolved_at) }}<template v-if="termsRequest?.resolution_note">:
                  <b>{{ termsRequest.resolution_note }}</b></template>.
                Adjust the terms and send them again.
              </v-alert>
              <div class="text-caption font-weight-bold mb-1">Counter-offer (add or remove products, edit quantities and per-unit prices)</div>
              <v-table density="compact">
                <thead><tr><th class="text-left">Product</th><th class="text-right" style="width:100px">Qty</th><th class="text-right" style="width:140px">PR Price</th><th class="text-right" style="width:130px">Total</th><th class="text-right" style="width:110px">Cost/Unit</th><th style="width:48px" /></tr></thead>
                <tbody>
                  <tr v-for="it in items" :key="it.id" :class="{ 'text-disabled': isRemoved(it.id) }">
                    <td>
                      <span v-if="isRemoved(it.id)" class="text-decoration-line-through">{{ lineProductNames[it.id] }}</span>
                      <v-text-field
                        v-else
                        :model-value="lineProductNames[it.id]"
                        placeholder="Search product"
                        readonly
                        variant="outlined"
                        density="compact"
                        hide-details
                        append-inner-icon="mdi-database-search-outline"
                        @click="openProductPicker(it.id)"
                        @click:append-inner="openProductPicker(it.id)"
                      />
                      <!-- Same wording as the picker, so the batch chosen there
                           and the batch shown here read identically. -->
                      <div
                        v-if="lineBatchNos[it.id] || lineExpiryDates[it.id]"
                        class="text-caption text-medium-emphasis mt-1"
                      >
                        Batch {{ lineBatchNos[it.id] || '—' }} ·
                        Exp {{ formatExpiryLabel(lineExpiryDates[it.id]) }}
                      </div>
                    </td>
                    <td>
                      <v-text-field v-model.number="lineQtyEdits[it.id]" type="number" min="1" variant="outlined" density="compact" hide-details :disabled="isRemoved(it.id)" />
                    </td>
                    <td><MoneyField v-model="lineEdits[it.id]" prefix="₱" variant="outlined" density="compact" hide-details :disabled="isRemoved(it.id)" /></td>
                    <!-- Per product, qty × PR price — the same figure the
                         Proposed total below adds up. A removed line counts 0. -->
                    <td class="text-right font-weight-medium text-no-wrap">{{ isRemoved(it.id) ? '—' : formatCurrency(lineTotal(it)) }}</td>
                    <td class="text-right text-medium-emphasis">{{ formatCurrency(lineCostEdits[it.id] ?? it.cost_price ?? 0) }}</td>
                    <td class="text-center">
                      <v-btn v-if="isRemoved(it.id)" icon="mdi-undo" variant="text" size="x-small" title="Keep this line" @click="restoreItem(it.id)" />
                      <v-btn v-else icon="mdi-delete-outline" variant="text" size="x-small" color="error" title="Remove this line" @click="removeItem(it.id)" />
                    </td>
                  </tr>
                  <tr v-for="(nl, idx) in newLines" :key="`new-${idx}`">
                    <td>
                      <v-text-field
                        :model-value="nl.product_name"
                        placeholder="Search product"
                        readonly
                        variant="outlined"
                        density="compact"
                        hide-details
                        append-inner-icon="mdi-database-search-outline"
                        @click="openNewLinePicker(idx)"
                        @click:append-inner="openNewLinePicker(idx)"
                      >
                        <template #prepend-inner><v-chip size="x-small" color="primary" variant="tonal">NEW</v-chip></template>
                      </v-text-field>
                      <div
                        v-if="nl.batch_no || nl.expiry_date"
                        class="text-caption text-medium-emphasis mt-1"
                      >
                        Batch {{ nl.batch_no || '—' }} · Exp {{ formatExpiryLabel(nl.expiry_date) }}
                      </div>
                    </td>
                    <td><v-text-field v-model.number="nl.qty" type="number" min="1" variant="outlined" density="compact" hide-details /></td>
                    <td><MoneyField v-model="nl.offer_unit" prefix="₱" variant="outlined" density="compact" hide-details /></td>
                    <td class="text-right font-weight-medium text-no-wrap">{{ formatCurrency(newLineTotal(nl)) }}</td>
                    <td class="text-right text-medium-emphasis">{{ formatCurrency(nl.cost_unit) }}</td>
                    <td class="text-center">
                      <v-btn icon="mdi-close" variant="text" size="x-small" title="Discard this new line" @click="removeNewLine(idx)" />
                    </td>
                  </tr>
                </tbody>
              </v-table>
              <v-btn variant="text" size="small" color="primary" class="text-none mt-1" prepend-icon="mdi-plus" @click="addNewLine">Add product</v-btn>
              <div class="text-caption text-medium-emphasis mt-1">
                Swapping a product re-snapshots its cost so the ratio below stays accurate — the PR price is left for you to adjust.
                Line changes are saved when you record the counter-offer.
              </div>

              <v-row class="mt-2" justify="end">
                <v-col cols="12" md="6">
                  <div class="d-flex justify-space-between text-body-2">
                    <span>Proposed total</span><span>{{ formatCurrency(proposedTotal) }}</span>
                  </div>
                  <div class="d-flex justify-space-between text-body-2 text-medium-emphasis">
                    <span>Company Cost Total</span><span>{{ formatCurrency(proposedCost) }}</span>
                  </div>
                  <v-divider class="my-1" />
                  <div class="d-flex justify-space-between text-body-1 font-weight-bold" :class="ratioClass">
                    <span>Ratio (Cost / Offer)</span><span>{{ ratioLabel }}</span>
                  </div>
                  <div class="d-flex justify-space-between text-body-2 font-weight-bold" :class="ratioClass">
                    <span>Projected Profit ({{ marginLabel }})</span><span>{{ profitLabel }}</span>
                  </div>
                </v-col>
              </v-row>

              <v-textarea v-model="offerNote" placeholder="Note (optional)" variant="outlined" density="compact" rows="2" hide-details class="mt-2" />
              <div class="d-flex justify-end mt-2" style="gap:8px">
                <span v-if="hasUnsavedLineChanges" class="text-caption text-warning align-self-center">Unsaved line changes — record them before sending for approval</span>
                <v-btn variant="outlined" size="small" class="text-none" :loading="loading" @click="recordCounter">Record Counter-Offer</v-btn>
                <!-- Locking the terms is an executive's call: this asks them. -->
                <v-btn color="success" size="small" class="text-none font-weight-bold" elevation="0" :loading="loading" :disabled="hasUnsavedLineChanges" @click="requestTermsApproval">Request Approval (Lock Terms)</v-btn>
              </div>
            </template>
            <div v-else-if="!isNegotiating" class="text-body-2">
              <div class="d-flex align-center flex-wrap ga-2">
                <span class="flex-grow-1">Agreed total: <b>{{ formatCurrency(order.total_amount ?? 0) }}</b></span>
                <template v-if="unlockPending">
                  <v-chip size="small" color="warning" variant="tonal">Unapprove requested — awaiting the executives</v-chip>
                  <v-btn size="small" variant="text" class="text-none" :loading="loading" @click="withdrawTermsRequest">Withdraw</v-btn>
                </template>
                <!-- Until the first delivery or payment the terms can still be undone,
                     with an executive's say-so. -->
                <v-btn
                  v-else-if="canRequestUnlock"
                  size="small"
                  variant="text"
                  color="error"
                  class="text-none"
                  prepend-icon="mdi-lock-open-variant-outline"
                  :loading="loading"
                  @click="requestUnapprove"
                >
                  Request Unapprove
                </v-btn>
              </div>
              <div v-if="unlockRejected" class="text-caption text-medium-emphasis mt-1">
                Unapprove not approved on {{ formatDatePR_ISO(termsRequest?.resolved_at) }}: {{ termsRequest?.resolution_note }}
              </div>
            </div>
          </v-card-text>
        </v-card>

        <!-- ── STOCK / SHORTFALL ───────────────────────── -->
        <v-card v-if="isAwaitingStock" variant="outlined" rounded="lg" class="mb-4 bg-orange-lighten-5">
          <v-card-title class="text-subtitle-2 font-weight-bold pa-3">Insufficient Stock</v-card-title>
          <v-divider />
          <v-card-text class="pa-3">
            <div class="text-caption text-medium-emphasis mb-2">The purchaser needs to procure the following before fulfillment:</div>
            <v-table density="compact">
              <thead><tr><th class="text-left">Product</th><th class="text-right">Still to deliver</th><th class="text-right">On hand</th><th class="text-right">Needed</th></tr></thead>
              <tbody>
                <tr v-for="s in shortfall" :key="s.product_id">
                  <td>
                    {{ productName(s.product_id) }}
                    <!-- Without this the row reads as "we have none" and the
                         purchaser goes looking for stock that is on the shelf. -->
                    <v-chip v-if="s.blocked_reason === 'expired'" size="x-small" color="error" variant="flat" class="ml-1">
                      EXPIRED
                    </v-chip>
                    <v-chip v-else-if="s.blocked_reason === 'short_dated'" size="x-small" color="warning" variant="flat" class="ml-1">
                      UNDER 18 MONTHS
                    </v-chip>
                  </td>
                  <td class="text-right">{{ s.ordered }}</td>
                  <td class="text-right">
                    {{ s.on_hand }}
                    <div v-if="s.physical_on_hand" class="text-caption text-medium-emphasis">
                      {{ s.physical_on_hand }} on shelf, not deliverable
                    </div>
                  </td>
                  <td class="text-right text-error font-weight-bold">{{ s.needed }}</td>
                </tr>
              </tbody>
            </v-table>
            <div class="text-caption text-medium-emphasis mt-2">
              Purchasing sources these items — you don't need to canvass suppliers. Re-check once stock has arrived.
            </div>
            <v-btn variant="text" size="small" color="info" class="text-none mt-1" @click="recheck">Re-check stock</v-btn>

            <v-divider class="my-3" />
            <div class="text-subtitle-2 font-weight-bold mb-1">Notify Purchasing</div>
            <template v-if="requestedAt">
              <div class="text-caption text-success">
                <v-icon icon="mdi-check-circle" size="14" class="mr-1" />
                Sent to Purchasing on {{ formatDatePR_ISO(requestedAt) }}
              </div>
              <v-btn variant="text" size="small" color="info" class="text-none mt-1 pl-0" @click="requestedAt = null">
                Send again
              </v-btn>
            </template>
            <template v-else>
              <div class="text-caption text-medium-emphasis mb-2">Let Purchasing know these items need to be bought.</div>
              <v-textarea v-model="requestNote" placeholder="Note for Purchasing (optional)" variant="outlined" density="compact" rows="2" hide-details class="mb-2" />
              <v-btn color="info" size="small" class="text-none font-weight-bold" elevation="0" :loading="loading" @click="notifyPurchasing">
                Notify Purchasing
              </v-btn>
            </template>
          </v-card-text>
        </v-card>

        <!-- ── FULFILLMENT ─────────────────────────────── -->
        <!-- Short-dated stock: a government client will not accept under 18
             months of shelf life, so delivery is blocked until an executive
             waives it for this order. Expired lines are never listed here —
             no approval can make expired goods deliverable. -->
        <v-card
          v-if="shortDatedBatches.length && (isAwaitingStock || isReady || isDelivered)"
          variant="outlined"
          rounded="lg"
          class="mb-4 bg-amber-lighten-5"
        >
          <v-card-text class="pa-4">
            <div class="d-flex align-center ga-2 mb-2">
              <v-icon icon="mdi-clock-alert-outline" color="warning" />
              <span class="text-subtitle-2 font-weight-bold">Short-dated stock</span>
              <v-chip
                v-if="shortDatedRequest"
                size="x-small"
                variant="flat"
                :color="shortDatedRequest.status === 'approved' ? 'success'
                  : shortDatedRequest.status === 'rejected' ? 'error' : 'warning'"
              >
                {{ shortDatedRequest.status.toUpperCase() }}
              </v-chip>
            </div>

            <p class="text-body-2 text-medium-emphasis mb-3">
              {{ shortDatedBatches.length }} line(s) have under 18 months of shelf life left.
              A government client will not accept them, so delivery is blocked until an
              executive approves it for this order.
            </p>

            <v-table density="compact" class="mb-3 bg-transparent">
              <thead>
                <tr>
                  <th class="text-left">Product</th>
                  <th class="text-left">Batch</th>
                  <th class="text-left">Expiry</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in shortDatedBatches" :key="b.product_id">
                  <td>{{ b.product_name }}</td>
                  <td>{{ b.batch_no || '\u2014' }}</td>
                  <td>{{ formatExpiryLabel(b.expiry_date) }}</td>
                </tr>
              </tbody>
            </v-table>

            <template v-if="shortDatedRequest && shortDatedRequest.status === 'approved'">
              <div class="text-body-2 text-success font-weight-medium">
                <template v-if="isAwaitingStock">
                  Approved — press <strong>Re-check stock</strong> above; the short-dated stock now counts.
                </template>
                <template v-else>Approved — this order may be delivered.</template>
                <span v-if="shortDatedRequest.resolution_note">
                  ({{ shortDatedRequest.resolution_note }})
                </span>
              </div>
            </template>

            <template v-else-if="shortDatedRequest && shortDatedRequest.status === 'pending'">
              <div class="text-body-2 text-medium-emphasis">
                Awaiting an executive decision. Delivery stays blocked until then.
              </div>
            </template>

            <template v-else>
              <div v-if="shortDatedRequest" class="text-body-2 text-error mb-2">
                Rejected<span v-if="shortDatedRequest.resolution_note">
                  — {{ shortDatedRequest.resolution_note }}</span>.
                You may request again if the situation has changed.
              </div>
              <v-textarea
                v-model="shortDatedNote"
                label="Why should this ship anyway? (optional)"
                rows="2"
                auto-grow
                variant="outlined"
                density="compact"
                hide-details
                class="mb-2"
              />
              <v-btn
                color="warning"
                size="small"
                variant="tonal"
                :loading="loading"
                prepend-icon="mdi-account-tie"
                @click="requestShortDatedApproval"
              >
                Request Executive Approval
              </v-btn>
            </template>
          </v-card-text>
        </v-card>

        <v-card v-if="canDeliver || isDelivered || isPartiallyPaid || isPaid" variant="outlined" rounded="lg" class="mb-4">
          <v-card-title class="text-subtitle-2 font-weight-bold pa-3">Fulfillment</v-card-title>
          <v-divider />
          <v-card-text class="pa-3">
            <p v-if="isAwaitingStock" class="text-caption text-medium-emphasis mb-2">
              Deliver what is on hand now — the rest stays on the order until stock arrives. Payment can be
              recorded once everything is delivered.
            </p>
            <v-table density="compact">
              <thead><tr><th class="text-left">Product</th><th class="text-right">Ordered</th><th class="text-right">Delivered</th><th class="text-right">Remaining</th><th v-if="canDeliver" class="text-right" style="width:130px">Deliver now</th></tr></thead>
              <tbody>
                <tr v-for="it in items" :key="it.id">
                  <td>{{ productName(it.product_id) }}</td>
                  <td class="text-right">{{ it.qty }}</td>
                  <td class="text-right">{{ it.delivered_qty ?? 0 }}</td>
                  <td class="text-right">{{ remaining(it.id) }}</td>
                  <td v-if="canDeliver"><v-text-field v-model.number="deliverQtys[it.id]" type="number" min="0" :max="remaining(it.id)" variant="outlined" density="compact" hide-details @update:model-value="markQtyEdited(it.id)" /></td>
                </tr>
              </tbody>
            </v-table>

            <v-alert v-if="allLinesDelivered" type="info" variant="tonal" density="compact" class="mt-3 text-body-2">
              Every line is delivered, but the order is still open.
              <template #append>
                <v-btn size="small" color="teal" variant="flat" class="text-none" :loading="loading" @click="recheck">Mark as delivered</v-btn>
              </template>
            </v-alert>
            <div v-if="canDeliver && !allLinesDelivered" class="mt-3">
              <v-row dense align="center" justify="end">
                <v-col cols="12" sm="3">
                  <v-text-field
                    v-model="deliveredOn"
                    label="Delivery date *"
                    type="date"
                    :min="orderDay"
                    :max="todayISO()"
                    variant="outlined"
                    density="compact"
                    :error-messages="deliveryDateError ?? undefined"
                    :hint="deliveryBackdated ? 'Back-dated — the DR and the sale are dated this day.' : undefined"
                    :persistent-hint="deliveryBackdated"
                    :hide-details="!deliveryDateError && !deliveryBackdated"
                  />
                </v-col>
                <v-col cols="12" sm="5">
                  <v-text-field v-model="receivedBy" label="Received by (consignee)" placeholder="Printed name on the DR" variant="outlined" density="compact" hide-details />
                </v-col>
                <v-col cols="12" sm="auto" class="d-flex justify-end">
                  <v-btn color="teal" size="small" class="text-none font-weight-bold" elevation="0" :loading="loading" :disabled="!!deliveryDateError || !deliveredOn" @click="deliver">Record Delivery &amp; Issue DR</v-btn>
                </v-col>
              </v-row>
            </div>
          </v-card-text>
        </v-card>

        <!-- ── PAYMENT (in terms — partial/installment, not just cash) ──── -->
        <v-card v-if="isDelivered || isPartiallyPaid || isPaid" variant="outlined" rounded="lg">
          <v-card-title class="text-subtitle-2 font-weight-bold pa-3">Payment</v-card-title>
          <v-divider />
          <v-card-text class="pa-3">
            <div class="d-flex justify-space-between text-body-2 mb-1">
              <span class="font-weight-medium">Payment progress</span>
              <span>{{ formatCurrency(order.amount_paid ?? 0) }} / {{ formatCurrency(order.total_amount ?? 0) }} ({{ paidPct }}%)</span>
            </div>
            <v-progress-linear :model-value="paidPct" height="8" rounded :color="isPaid ? 'green' : 'amber'" class="mb-3" />

            <div v-if="payments.length" class="mb-3">
              <div v-for="p in payments" :key="p.id" class="d-flex justify-space-between align-center text-caption py-1" style="border-bottom:1px solid #eee">
                <span>
                  <b>{{ formatCurrency(p.amount ?? 0) }}</b>
                  <span class="text-medium-emphasis"> · {{ collectionMethodLabel(p.payment_method) }}</span>
                  <span v-if="chequeLabel(p)" class="text-medium-emphasis"> ({{ chequeLabel(p) }})</span>
                  <span v-if="p.reference_no" class="text-medium-emphasis"> — Ref: {{ p.reference_no }}</span>
                  <span v-if="p.remarks" class="text-medium-emphasis"> — {{ p.remarks }}</span>
                </span>
                <span class="d-flex align-center ga-1">
                  <span class="text-medium-emphasis">{{ formatDatePR_ISO(p.created_at) }}</span>
                  <v-chip v-if="crPending(p.id)" size="x-small" color="warning" variant="tonal" label>undo pending</v-chip>
                  <v-btn v-else prepend-icon="mdi-pencil-box-outline" size="small" variant="tonal" color="primary" class="text-none"
                    title="Request edit or undo of this payment (needs executive approval)" @click="requestUndoPayment(p)">
                    Request Change
                  </v-btn>
                </span>
              </div>
            </div>

            <template v-if="canRecordPayment">
              <v-divider v-if="payments.length" class="my-2" />
              <div class="text-caption font-weight-bold mb-1">
                {{ isPartiallyPaid ? 'Record next tranche' : 'Record payment (in full or in terms)' }}
                — outstanding: {{ formatCurrency(balance) }}
              </div>
              <!-- Deposited to is required: without it the payment never
                   reaches cash_accounts.balance. -->
              <CollectionPaymentFields
                v-model:amount="payAmount"
                v-model:method="payMethod"
                v-model:reference="payReference"
                v-model:cash-account-id="payCashAccountId"
                v-model:cheque-bank="payChequeBank"
                v-model:cheque-no="payChequeNo"
                v-model:cheque-date="payChequeDate"
                v-model:remarks="payRemarks"
                v-model:discount="payDiscount"
                v-model:paid-on="payPaidOn"
                :balance="balance"
                :cash-account-options="cashAccountOptions"
              />
              <div class="d-flex justify-end align-center flex-wrap ga-2 mt-2">
                <!-- Why Record Payment is greyed out. -->
                <span v-if="payProblem" class="text-caption text-medium-emphasis">{{ payProblem }}</span>
                <v-btn color="success" size="small" class="text-none font-weight-bold" elevation="0" :loading="loading"
                  :disabled="!!payProblem" @click="recordPayment">
                  Record Payment
                </v-btn>
              </div>
            </template>

            <div v-if="isPaid" class="text-body-2 text-success font-weight-bold mt-2">
              PAID IN FULL — last payment on {{ order.paid_at ? formatDatePR_ISO(order.paid_at) : '—' }}
            </div>
          </v-card-text>
        </v-card>
      </v-card-text>
    </v-card>

    <ChangeRequestDialog
      v-if="crConfig"
      v-model="crDialog"
      :target-ref="crConfig.ref"
      :fields="crConfig.fields"
      :allow-edit="crConfig.allowEdit"
      :allow-void="crConfig.allowVoid"
      :void-summary="crConfig.voidSummary"
      :loading="crSubmitting"
      @submit="crSubmit" />

    <ProductPickerDialog v-model="showProductPicker" mode="batch" require-shelf-life @select="onProductSelected" />

    <!-- Printable Delivery Receipt, auto-opened after a delivery is recorded -->
    <DeliveryReceiptDialog v-model="showReceipt" :receipt="issuedReceipt" />
    <!-- allow-cost: this screen already shows Cost/Unit to the same people. -->
    <DraftOrderPrintDialog v-model="showDraftPrint" :document="draftPrintDocument" allow-cost />
  </v-dialog>
</template>
