<script setup lang="ts">
import MoneyField from '@/components/inputs/MoneyField.vue'
import { computed, ref, watch } from 'vue'
import { useDisplay } from 'vuetify'
import type { ProductPickerResult } from '@/stores/productsData'
import type { EthicalOrderType } from '@/stores/ethicalData'
import ProductPickerDialog from '@/components/products/ProductPicker.vue'

import CustomerTermsCard from '@/components/customers/CustomerTermsCard.vue'
import DraftOrderPrintDialog from '@/components/orderPrint/DraftOrderPrintDialog.vue'
import { useCreateOrder } from '../../composables/useCreateOrder'
import { formatCurrency, formatDatePR_ISO } from '@/utils/helpers'

const { mobile } = useDisplay()

const props = defineProps<{
  modelValue: boolean
  /** A saved draft to reopen for editing; absent/null = a new order. */
  draftOrder?: EthicalOrderType | null
}>()

const emit = defineEmits<{
  'update:modelValue': [boolean]
  created: []
}>()

const internalValue = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
})

const {
  loading,
  termsRequest,
  draftPending,
  draftRejected,
  withdrawTermsRequest,
  customerId,
  customerSearch,
  customerOptions,
  selectedCustomer,
  agentId,
  agentOptions,
  outletId,
  outletOptions,
  sourceLocationId,
  locationOptions,
  sourceLocationName,
  sourcingPreview,
  sourcingLoading,
  shortSourcingRows,
  hasSourcingShortfall,
  remarks,
  invoiceDate,
  invoiceDateError,
  invoiceBackdated,
  today,
  lines,
  subtotal,
  discountRate,
  discountAmount,
  rebateRate,
  rebateAmount,
  adsRate,
  adsAmount,
  termsDays,
  total,
  dueDatePreview,
  discountProfile,
  termsNeedReview,
  markupDivisorLabel,
  giveawayRate,
  netRevenue,
  belowCostLines,
  hasBelowCostLine,
  lineBelowCost,
  erodesSystemPrice,
  addLine,
  removeLine,
  applyPickedProduct,
  onCustomerChange,
  submit,
  saveAsDraft,
  discardDraft,
  draftPrintDocument,
  isEditingDraft,
  reset,
  init,
} = useCreateOrder(() => {
  emit('created')
  internalValue.value = false
})

// Products are chosen through the shared search dialog rather than a dropdown:
// it searches all 2,401 products server-side (and matches brand names), where
// the products store only ever held the first 1,000 rows.
const showProductPicker = ref(false)
const showDraftPrint = ref(false)
const pickerTargetIndex = ref<number | null>(null)

function openProductPicker(index: number) {
  pickerTargetIndex.value = index
  showProductPicker.value = true
}

function onProductSelected(product: ProductPickerResult) {
  if (pickerTargetIndex.value === null) return
  applyPickedProduct(pickerTargetIndex.value, product)
  pickerTargetIndex.value = null
}

watch(
  () => internalValue.value,
  (value) => {
    if (value) {
      void init(props.draftOrder ?? null)
    }
  },
)
</script>

<template>
  <v-dialog
    v-model="internalValue"
    :fullscreen="mobile"
    :max-width="mobile ? undefined : 900"
    :transition="mobile ? 'dialog-bottom-transition' : undefined"
    persistent
  >
    <v-card :rounded="mobile ? '0' : 'lg'">
      <v-toolbar v-if="mobile" color="surface" density="comfortable">
        <v-btn
          icon="mdi-close"
          @click="
            reset();
            internalValue = false
          "
        />
        <v-toolbar-title class="text-body-1 font-weight-bold">
          {{ isEditingDraft ? 'Edit Draft' : 'Create Ethical Order' }}
        </v-toolbar-title>

        <!-- Discard is icon-only here; the desktop toolbar has room for a
             labelled button, this one does not. Without it a draft reopened on
             a phone could be saved but never removed. -->
        <v-btn
          v-if="isEditingDraft && !draftPending"
          icon="mdi-delete-outline"
          color="error"
          variant="text"
          :loading="loading"
          @click="discardDraft"
        />
        <v-btn icon="mdi-printer" variant="text" aria-label="Print draft" @click="showDraftPrint = true" />
        <v-btn variant="text" class="text-none" :loading="loading" :disabled="draftPending" @click="saveAsDraft">
          Save Draft
        </v-btn>
        <!-- Invoicing is an executive's call: this sends the draft to them. -->
        <v-btn
          variant="flat"
          color="primary"
          class="text-none mr-2"
          :loading="loading"
          :disabled="draftPending"
          @click="submit"
        >
          Submit
        </v-btn>
      </v-toolbar>

      <v-card-title v-else class="pa-4 pa-sm-5 d-flex align-center ga-2">
        <v-icon icon="mdi-clipboard-text-plus-outline" color="primary" />

        <span class="text-h6 font-weight-bold">
          {{ isEditingDraft ? 'Edit Draft Order' : 'Create Ethical Order' }}
        </span>
        <v-chip v-if="isEditingDraft" size="small" color="grey" variant="tonal">DRAFT</v-chip>
      </v-card-title>

      <v-divider />

      <v-card-text class="pa-4 pa-sm-5">
        <!-- Sent to the executives: frozen until they decide, so what they
             approve is what they were shown. -->
        <v-alert v-if="draftPending" type="info" variant="tonal" density="compact" class="mb-4">
          <div class="d-flex align-center flex-wrap ga-2">
            <span class="flex-grow-1">
              Awaiting executive approval to invoice — sent {{ formatDatePR_ISO(termsRequest?.created_at) }}.
              The draft can't be changed meanwhile.
            </span>
            <v-btn size="small" variant="text" class="text-none" :loading="loading" @click="withdrawTermsRequest">
              Withdraw request
            </v-btn>
          </div>
        </v-alert>
        <v-alert v-else-if="draftRejected" type="warning" variant="tonal" density="compact" class="mb-4">
          Not approved by the executives on {{ formatDatePR_ISO(termsRequest?.resolved_at) }}<template v-if="termsRequest?.resolution_note">:
            <b>{{ termsRequest.resolution_note }}</b></template>.
          Adjust the draft and submit it again.
        </v-alert>
        <v-form :disabled="draftPending" @submit.prevent>
        <div class="mb-4 d-flex ga-2" :class="mobile ? 'flex-column' : 'flex-wrap'">
          <v-autocomplete
            v-model="customerId"
            v-model:search="customerSearch"
            :items="customerOptions"
            label="Customer"
            item-title="title"
            item-value="value"
            item-props
            no-filter
            class="flex-grow-1"
            :hint="markupDivisorLabel ?? undefined"
            persistent-hint
            no-data-text="No customer matches that search"
            @update:model-value="onCustomerChange"
          />

          <!-- Branch = who is selling. Stock source = where the goods come
               from. Usually the same place, but a branch whose store is empty
               still sells and pulls from main, so they stay separate. -->
          <v-select
            v-model="outletId"
            :items="outletOptions"
            label="Branch"
            item-title="title"
            item-value="value"
            class="flex-grow-1"
            hint="Which branch is selling"
            persistent-hint
          />

          <v-select
            v-model="sourceLocationId"
            :items="locationOptions"
            label="Take stock from"
            item-title="title"
            item-value="value"
            class="flex-grow-1"
            hint="Stock is drawn only from here"
            persistent-hint
          />

          <!-- The sale books on this day and the terms run from it. Set it to
               the date on a paper invoice that is being entered late. -->
          <v-text-field
            v-model="invoiceDate"
            label="Invoice date *"
            type="date"
            :max="today()"
            class="flex-grow-1"
            :error-messages="invoiceDateError ?? undefined"
            :hint="invoiceBackdated ? 'Back-dated — the sale is recorded on this day.' : 'Today, unless entering a past invoice'"
            persistent-hint
          />
        </div>

        <CustomerTermsCard
          v-if="selectedCustomer"
          :customer="selectedCustomer"
          :profile="discountProfile"
          class="mb-4"
        />

        <div class="mb-4">
          <v-select
            v-model="agentId"
            :items="agentOptions"
            label="Medical Sales Representative"
            item-title="title"
            item-value="value"
            class="w-100"
          />
        </div>

        <v-alert
          v-if="customerId && termsNeedReview"
          type="warning"
          variant="tonal"
          density="compact"
          class="mb-4"
        >
          This customer's agreed terms don't reconcile, so nothing is applied automatically —
          discount and rebate are 0%. Check the recorded terms above and adjust the line prices
          yourself.
        </v-alert>

        <v-alert v-else-if="customerId" type="info" variant="tonal" density="compact" class="mb-4">
          Discount, rebate and ads come from the customer's agreed terms — edit them on the
          customer, not per order.
        </v-alert>

        <!-- A warning, not a block: selling below cost is sometimes a deliberate
             marketing call. Names the lines but NOT the company cost or the
             realized net — the cost behind it is not selling staff's to see. -->
        <v-alert
          v-if="hasBelowCostLine"
          type="warning"
          variant="tonal"
          density="compact"
          class="mb-4"
        >
          <div class="font-weight-bold mb-1">Selling below cost</div>

          <div class="text-caption">
            After {{ giveawayRate }}% discount + rebate + ads, these lines sell below what they cost.
            The order can still go through if that is intended:
          </div>

          <ul class="text-caption mt-1">
            <li v-for="belowCost in belowCostLines" :key="belowCost.index">
              {{ belowCost.name }}
            </li>
          </ul>
        </v-alert>

        <v-alert
          v-else-if="erodesSystemPrice && customerId && subtotal > 0"
          type="warning"
          variant="tonal"
          density="compact"
          class="mb-4"
        >
          Discount + rebate ({{ giveawayRate }}%) exceed this customer's markup — you'll actually
          realize
          <strong>
            {{ formatCurrency(netRevenue) }}
          </strong>
          of the {{ formatCurrency(subtotal) }} subtotal, which is below system price. Still within
          the allowed minimum, but the markup no longer funds the giveaway.
        </v-alert>

        <v-text-field
          v-model="remarks"
          label="Remarks"
          variant="outlined"
          density="compact"
          class="mb-4"
        />

        <div class="mb-4">
          <div class="d-flex justify-space-between align-center mb-2">
            <h4 class="text-subtitle-1">Line Items</h4>

            <v-btn size="small" icon="mdi-plus" color="primary" variant="tonal" @click="addLine" />
          </div>

          <template v-if="mobile">
            <v-card
              v-for="(line, i) in lines"
              :key="i"
              variant="outlined"
              rounded="lg"
              class="mb-2 pa-3"
              :class="{
                'bg-orange-lighten-5': lineBelowCost(i),
              }"
            >
              <div class="d-flex align-center justify-space-between ga-2 mb-2">
                <span class="font-weight-medium text-body-2"> Item {{ i + 1 }} </span>

                <div class="d-flex align-center" style="gap: 4px">
                  <v-icon v-if="lineBelowCost(i)" icon="mdi-alert" color="warning" size="16" />

                  <v-btn
                    size="x-small"
                    icon="mdi-delete"
                    color="error"
                    variant="text"
                    @click="removeLine(i)"
                  />
                </div>
              </div>

              <v-text-field
                :model-value="line.product_name"
                label="Product"
                placeholder="Search product"
                readonly
                density="compact"
                variant="outlined"
                class="mb-2"
                append-inner-icon="mdi-database-search-outline"
                @click="openProductPicker(i)"
                @click:append-inner="openProductPicker(i)"
              />

              <div class="text-caption text-medium-emphasis mb-2">
                {{ line.unit || '—' }}
              </div>

              <v-row dense>
                <v-col cols="6">
                  <v-text-field
                    v-model.number="line.quantity"
                    type="number"
                    density="compact"
                    variant="outlined"
                    label="Qty"
                  />
                </v-col>

                <v-col cols="6">
                  <MoneyField
                    v-model="line.unit_price"
                    prefix="₱"
                    density="compact"
                    variant="outlined"
                    label="Unit Price"
                  />
                </v-col>
              </v-row>

              <div class="text-body-2 font-weight-medium text-right">
                {{ formatCurrency(line.quantity * line.unit_price) }}
              </div>
            </v-card>
          </template>

          <v-table v-else density="compact">
            <thead>
              <tr>
                <th>Product</th>
                <th>Unit</th>
                <th class="text-right">Qty</th>
                <th class="text-right">Unit Price</th>
                <th class="text-right">Total</th>
                <th />
              </tr>
            </thead>

            <tbody>
              <tr
                v-for="(line, i) in lines"
                :key="i"
                :class="{
                  'bg-orange-lighten-5': lineBelowCost(i),
                }"
              >
                <td>
                  <v-text-field
                    :model-value="line.product_name"
                    placeholder="Search product"
                    readonly
                    density="compact"
                    variant="outlined"
                    hide-details
                    append-inner-icon="mdi-database-search-outline"
                    @click="openProductPicker(i)"
                    @click:append-inner="openProductPicker(i)"
                  />
                </td>

                <td class="text-medium-emphasis">
                  {{ line.unit || '—' }}
                </td>

                <td>
                  <v-text-field
                    v-model.number="line.quantity"
                    type="number"
                    density="compact"
                    class="text-right"
                  />
                </td>

                <td>
                  <MoneyField
                    v-model="line.unit_price"
                    prefix="₱"
                    density="compact"
                    class="text-right"
                  />
                </td>

                <td class="text-right">
                  {{ formatCurrency(line.quantity * line.unit_price) }}

                  <v-icon
                    v-if="lineBelowCost(i)"
                    icon="mdi-alert"
                    color="warning"
                    size="16"
                    class="ml-1"
                  />
                </td>

                <td>
                  <v-btn
                    size="x-small"
                    icon="mdi-delete"
                    color="error"
                    variant="text"
                    @click="removeLine(i)"
                  />
                </td>
              </tr>
            </tbody>
          </v-table>
        </div>

        <!-- ── Where the stock comes from ─────────────────────────────
             Shown before submit so a shortfall can be acted on now, instead of
             being discovered afterwards as an awaiting-stock order. Nothing here
             moves stock; the figures are re-checked at submit. -->
        <div v-if="sourcingPreview.length" class="mb-4">
          <div class="d-flex align-center ga-2 mb-2">
            <v-icon icon="mdi-warehouse" size="small" />
            <span class="text-subtitle-2 font-weight-bold">
              Sourcing from {{ sourceLocationName }}
            </span>
            <v-progress-circular v-if="sourcingLoading" indeterminate size="14" width="2" />
          </div>

          <v-alert
            v-if="hasSourcingShortfall"
            type="warning"
            variant="tonal"
            density="compact"
            class="mb-2 text-body-2"
          >
            {{ shortSourcingRows.length }} line(s) cannot be filled from
            {{ sourceLocationName }}. The order can still be placed — the short
            quantity stays awaiting stock, and you can request a transfer or notify
            purchasing from the order once it exists.
          </v-alert>

          <v-table density="compact">
            <thead>
              <tr>
                <th>Product</th>
                <th class="text-right">Needed</th>
                <th class="text-right">From {{ sourceLocationName }}</th>
                <th class="text-right">Short</th>
                <th>Available elsewhere</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in sourcingPreview" :key="row.key">
                <td>
                  {{ row.product_name }}
                  <v-chip v-if="row.expired" size="x-small" color="error" variant="flat" class="ml-1">
                    EXPIRED
                  </v-chip>
                </td>
                <td class="text-right">{{ row.need }}</td>
                <td class="text-right">{{ row.take }}</td>
                <td class="text-right">
                  <span v-if="row.short > 0" class="text-error font-weight-bold">{{ row.short }}</span>
                  <span v-else>—</span>
                </td>
                <td>
                  <template v-if="row.short > 0 && row.elsewhere.length">
                    <v-chip
                      v-for="e in row.elsewhere"
                      :key="String(e.location.id)"
                      size="x-small"
                      variant="tonal"
                      class="mr-1"
                    >
                      {{ e.location.name }}: {{ e.qty }}
                    </v-chip>
                  </template>
                  <span v-else-if="row.expired" class="text-medium-emphasis">
                    On hand but expired — not sellable
                  </span>
                  <span v-else-if="row.short > 0" class="text-medium-emphasis">
                    Not in stock anywhere
                  </span>
                  <span v-else>—</span>
                </td>
              </tr>
            </tbody>
          </v-table>
        </div>

        <div class="text-right space-y-2">
          <div>Subtotal: {{ formatCurrency(subtotal) }}</div>

          <div>
            Discount
            <span v-if="discountRate"> ({{ discountRate }}%) </span>: −{{
              formatCurrency(discountAmount)
            }}
          </div>

          <div class="text-lg font-weight-bold">Total: {{ formatCurrency(total) }}</div>

          <div class="text-caption text-medium-emphasis mt-1">
            Rebate
            <span v-if="rebateRate"> ({{ rebateRate }}%) </span>:
            {{ formatCurrency(rebateAmount) }} — paid separately, not deducted
          </div>

          <div v-if="adsRate" class="text-caption text-medium-emphasis">
            Ads &amp; promo ({{ adsRate }}%): {{ formatCurrency(adsAmount) }}
            — given in kind, not deducted
          </div>

          <div class="text-caption text-medium-emphasis">
            Terms: Net {{ termsDays }} days

            <span v-if="termsDays"> (Due {{ dueDatePreview }}) </span>
          </div>
        </div>
        </v-form>
      </v-card-text>

      <template v-if="!mobile">
        <v-divider />

        <v-card-actions>
          <v-btn
            v-if="isEditingDraft && !draftPending"
            color="error"
            variant="text"
            class="text-none"
            prepend-icon="mdi-delete-outline"
            :loading="loading"
            @click="discardDraft"
          >
            Discard Draft
          </v-btn>
          <v-spacer />

          <v-btn
            @click="
              reset();
              internalValue = false
            "
          >
            Cancel
          </v-btn>

          <!-- A printable draft with batch and expiry per line — to review or
               hand to the customer before anything is invoiced. -->
          <v-btn variant="text" class="text-none" prepend-icon="mdi-printer" @click="showDraftPrint = true">
            Print Draft
          </v-btn>

          <!-- Still haggling: saves lines/qty/prices with no stock or invoice. -->
          <v-btn variant="tonal" class="text-none" :loading="loading" :disabled="draftPending" @click="saveAsDraft">
            Save Draft
          </v-btn>

          <!-- Locking the terms is an executive's call: this saves the draft and
               sends it to them. They invoice it (EO number, stock drawn). -->
          <v-btn color="primary" class="text-none" :loading="loading" :disabled="draftPending" @click="submit">
            Submit for Approval
          </v-btn>
        </v-card-actions>
      </template>
    </v-card>

    <ProductPickerDialog v-model="showProductPicker" mode="batch" :location-id="sourceLocationId" @select="onProductSelected" />
    <DraftOrderPrintDialog v-model="showDraftPrint" :document="draftPrintDocument" />
  </v-dialog>
</template>
