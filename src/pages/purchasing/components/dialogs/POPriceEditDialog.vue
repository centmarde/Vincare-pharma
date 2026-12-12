<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useDisplay } from 'vuetify'
import { formatCurrency } from '@/utils/helpers'
import { computePurchaseBreakdown } from '@/utils/computationHelpers'
import type { PurchaseBreakdown } from '@/utils/computationHelpers'
import type { PR, PRItem } from '@/stores/purchaseRequisitionData'
import type { PurchaseOrder } from '../../composables/usePODetailModal'
import { useChangeRequestPRStore } from '@/pages/purchasing/stores/oldChangeRequestPR'
import PurchaseChargeLines from '../PurchaseChargeLines.vue'
import { unitOptions } from '../../composables/usePurchaseRequisition.ts'

const props = defineProps<{
  modelValue: boolean
  po: PurchaseOrder | null
  pr: PR | null
  breakdown: PurchaseBreakdown | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
}>()

const { mobile } = useDisplay()
const store = useChangeRequestPRStore()

// The price the user typed for each item, keyed by item id
const prices = ref<Record<number, string>>({})
const units = ref<Record<number, string>>({})
const reason = ref('')
const submitting = ref(false)
const hasPending = ref(false)

const poLabel = computed(() => props.po?.reference_no ?? props.pr?.po_no ?? '—')

// Every time the dialog opens: fill in the current prices and clear the form
watch(
  () => props.modelValue,
  async (open) => {
    if (!open || !props.pr) return
    reason.value = ''
    prices.value = {}
    units.value = {}
    for (const item of props.pr.items) {
      prices.value[item.id] = String(item.cost_per_unit)
      units.value[item.id] = item.unit
    }
    hasPending.value = await store.hasPendingRequest(props.pr.id)
  },
)

// ── Small helpers ──────────────────────────────────────────────
function isPriceValid(item: PRItem): boolean {
  const text = String(prices.value[item.id] ?? '').trim()
  const number = Number(text)
  return text !== '' && Number.isFinite(number) && number >= 0
}

function newPrice(item: PRItem): number {
  return Number(prices.value[item.id])
}

// If the typed price is not valid yet, use the current price so totals never show NaN
function priceToUse(item: PRItem): number {
  return isPriceValid(item) ? newPrice(item) : item.cost_per_unit
}

function priceChanged(item: PRItem): boolean {
  return isPriceValid(item) && Math.abs(newPrice(item) - item.cost_per_unit) > 0.0001
}

function unitChanged(item: PRItem): boolean {
  return !!units.value[item.id] && units.value[item.id] !== item.unit
}

// An item counts as changed when its price OR its unit changed
function isChanged(item: PRItem): boolean {
  return priceChanged(item) || unitChanged(item)
}

// The dropdown list, plus the item's current unit if it is not in the list
function unitChoices(item: PRItem): string[] {
  return unitOptions.includes(item.unit) ? unitOptions : [item.unit, ...unitOptions]
}

function lineTotal(item: PRItem): number {
  return item.qty * priceToUse(item)
}

// ── Live totals ────────────────────────────────────────────────
const allPricesValid = computed(() => (props.pr?.items ?? []).every(isPriceValid))
const changedItems = computed(() => (props.pr?.items ?? []).filter(isChanged))

const newNetTotal = computed(() =>
  (props.pr?.items ?? []).reduce((sum, item) => sum + lineTotal(item), 0),
)

// Same formula the rest of the system uses. The discount %, tax and shipping
// stay as they are on the PO; only the net total changes.
const newBreakdown = computed(() => {
  if (!props.breakdown) return null
  return computePurchaseBreakdown(newNetTotal.value, {
    discount_percent: props.breakdown.discountPercent,
    tax_amount: props.breakdown.taxAmount,
    shipping_amount: props.breakdown.shippingAmount,
  })
})

const canSubmit = computed(
  () =>
    !!props.pr &&
    !!props.breakdown &&
    allPricesValid.value &&
    changedItems.value.length > 0 &&
    reason.value.trim().length > 0 &&
    !hasPending.value &&
    !submitting.value,
)

function close() {
  emit('update:modelValue', false)
}

async function submit() {
  if (!props.pr || !props.breakdown || !newBreakdown.value || !canSubmit.value) return
  submitting.value = true
  try {
    const result = await store.proposePriceChange({
      transactionId: props.pr.id,
      fromTransactionNo: props.po?.reference_no ?? props.pr.reference_no,
      items: changedItems.value.map((item) => ({
        id: item.id,
        name: item.product_name,
        from: item.cost_per_unit,
        to: newPrice(item),
        fromUnit: item.unit,
        toUnit: units.value[item.id] ?? item.unit,
      })),
      summary: `Edit unit prices on ${poLabel.value}: ${changedItems.value.length} item(s), total ${formatCurrency(props.breakdown.purchaseTotal)} → ${formatCurrency(newBreakdown.value.purchaseTotal)}`,
      reason: reason.value.trim(),
    })
    if (result.success) close()
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <v-dialog
    :model-value="modelValue"
    :max-width="mobile ? '100%' : '900'"
    :fullscreen="mobile"
    scrollable
    persistent
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-card rounded="lg">
      <v-card-title class="d-flex align-center pt-4 px-4">
        <span class="text-h6 font-weight-bold">Edit Unit Prices</span>
        <v-spacer />
        <v-btn icon="mdi-close" variant="text" size="small" @click="close" />
      </v-card-title>
      <v-card-subtitle class="px-4">PO # {{ poLabel }}</v-card-subtitle>

      <v-card-text class="px-4">
        <v-alert
          v-if="hasPending"
          type="warning"
          variant="tonal"
          density="compact"
          class="mb-4 text-caption"
        >
          This PO already has a change request waiting for approval. You can submit another one
          after it is approved or rejected.
        </v-alert>

        <v-alert
          v-else
          type="info"
          variant="tonal"
          density="compact"
          class="mb-4 text-caption"
        >
          The prices on this PO will only change after an executive approves your request.
        </v-alert>

        <div class="table-scroll mb-4">
          <v-table density="compact" class="border rounded-lg">
            <thead>
              <tr>
                <th>#</th>
                <th style="width: 160px">Unit</th>
                <th>Description</th>
                <th class="text-right">Qty</th>
                <th class="text-right">Current Price</th>
                <th class="text-right" style="width: 150px">New Price</th>
                <th class="text-right">New Total</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in pr?.items" :key="item.id">
                <td>{{ item.no }}</td>
                <td class="py-1">
                <v-select
                    v-model="units[item.id]"
                    :items="unitChoices(item)"
                    density="compact"
                    variant="outlined"
                    hide-details
                />
                </td>
                <td>
                  {{ item.product_name }}
                  <div v-if="item.brand" class="text-caption text-medium-emphasis">
                    {{ item.brand }}
                  </div>
                </td>
                <td class="text-right">{{ item.qty }}</td>
                <td class="text-right">{{ formatCurrency(item.cost_per_unit) }}</td>
                <td class="text-right py-1">
                  <v-text-field
                    v-model="prices[item.id]"
                    type="number"
                    min="0"
                    step="0.01"
                    prefix="₱"
                    density="compact"
                    variant="outlined"
                    hide-details
                    :error="!isPriceValid(item)"
                  />
                </td>
                <td
                  class="text-right"
                  :class="isChanged(item) ? 'font-weight-bold text-primary' : ''"
                >
                  {{ formatCurrency(lineTotal(item)) }}
                </td>
              </tr>
            </tbody>
          </v-table>
        </div>

        <div v-if="newBreakdown" class="d-flex justify-end mb-4">
          <v-sheet
            rounded="lg"
            variant="tonal"
            color="surface-variant"
            min-width="280"
            class="pa-3 text-caption"
          >
            <PurchaseChargeLines :breakdown="newBreakdown" />
            <v-divider class="my-2" />
            <div class="d-flex justify-space-between ga-4 text-medium-emphasis">
              <span>Current Total</span>
              <span>{{ formatCurrency(breakdown?.purchaseTotal ?? 0) }}</span>
            </div>
            <div class="d-flex justify-space-between ga-4 font-weight-bold">
              <span>New Total</span>
              <span>{{ formatCurrency(newBreakdown.purchaseTotal) }}</span>
            </div>
          </v-sheet>
        </div>
        <v-alert v-else type="warning" variant="tonal" density="compact" class="mb-4 text-caption">
          The PO charges could not be loaded. Close this window and open the PO again.
        </v-alert>

        <v-textarea
          v-model="reason"
          label="Reason for the price change (required)"
          rows="2"
          auto-grow
          variant="outlined"
          density="compact"
          hide-details
        />
      </v-card-text>

      <v-divider />

      <v-card-actions class="pa-4 ga-2 justify-end">
        <v-btn variant="outlined" size="small" class="text-none" @click="close">Cancel</v-btn>
        <v-btn
          color="primary"
          size="small"
          class="text-none font-weight-bold"
          elevation="0"
          :disabled="!canSubmit"
          :loading="submitting"
          @click="submit"
        >
          Submit for Approval
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.table-scroll {
  overflow-x: auto;
}
</style>