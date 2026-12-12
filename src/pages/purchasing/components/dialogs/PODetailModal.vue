<script setup lang="ts">
import { formatCurrency, formatDatePO_Written, formatExpiryMonthYear, formatDateOnlyLongMonth } from '@/utils/helpers'
import { usePODetailModal, company } from '../../composables/usePODetailModal'
import { usePurchaseBreakdown } from '../../composables/usePurchaseBreakdown'
import type { PurchaseOrder } from '../../composables/usePODetailModal'
import PurchaseChargeLines from '../PurchaseChargeLines.vue'
import PurchaseChargeRows from '../PurchaseChargeRows.vue'
import type { PR } from '@/stores/purchaseRequisitionData'
import POPriceEditDialog from './POPriceEditDialog.vue'
import { ref, computed } from 'vue'
import { useDisplay } from 'vuetify'

const { mobile } = useDisplay()

const props = defineProps<{
  modelValue: boolean
  po: PurchaseOrder | null
  pr: PR | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'print-requested'): void
}>()

const { printArea, poNumber, emptyRows, uniqueSuppliers, showActualQty, handlePrint } = usePODetailModal(props, emit)
const { breakdown } = usePurchaseBreakdown(() => props.po)
const priceEditOpen = ref(false)
// Once a PO is complete (stock received), its prices can never be edited.
const canEditPrices = computed(() => !!props.po && !!props.pr && props.po.status !== 'complete')
</script>

<template>
  <v-dialog
    :model-value="modelValue"
    :max-width="mobile ? '95%' : '980'"
    scrollable
    class="po-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-card flat rounded="lg" class="print-area">
      <v-card-text :class="mobile ? 'pa-3 pb-0' : 'pa-8 pb-0'">
        <!-- Close button -->
        <div class="d-flex justify-end mb-2" :class="mobile ? '' : 'd-print-none'">
          <v-btn
            icon="mdi-close"
            variant="text"
            size="small"
            color="grey"
            @click="emit('update:modelValue', false)"
          />
        </div>

        <div ref="printArea">

          <!-- Company + PO Title -->
          <v-row class="mb-4" align="start">
            <v-col :cols="mobile ? 12 : undefined">
              <div class="d-flex align-center ga-3 mb-2">
                <v-img src="/vincare.png" :max-width="mobile ? 36 : 48" :max-height="mobile ? 36 : 48" contain />
                <div :class="mobile ? 'text-subtitle-1 font-weight-bold' : 'text-h6 font-weight-bold'">{{ company.name }}</div>
              </div>
              <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">{{ company.address }}</div>
              <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">{{ company.contact }}</div>
              <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">{{ company.email }}</div>
            </v-col>
            <v-col :cols="mobile ? 12 : undefined" :class="mobile ? 'text-left' : 'text-right'">
              <div :class="mobile ? 'text-subtitle-1 font-weight-bold mb-1' : 'text-h6 font-weight-bold mb-2'">PURCHASE ORDER</div>
              <!-- <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">DATE: {{ po?.created_at ? formatDatePO_Written(po.created_at) : '—' }}</div> -->
              <div v-if="pr?.purchase_requisition_date" :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">DATE: {{ formatDateOnlyLongMonth(pr.purchase_requisition_date) }}</div> 
              <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">PR #: {{ pr?.requisition_no ?? '—' }}</div>
              <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">
                PO #: <span class="font-weight-bold text-primary">{{ poNumber }}</span>
              </div>
              <div v-if="po?.status === 'complete'" :class="mobile ? 'text-caption text-green font-weight-bold mt-1' : 'text-body-2 text-green font-weight-bold mt-1'">
                <v-icon start size="14">mdi-check-circle</v-icon>
                Delivered
              </div>
              <div v-if="po?.status === 'complete'" :class="mobile ? 'text-caption text-medium-emphasis mt-1' : 'text-body-2 text-medium-emphasis mt-1'">
                RECEIVED DATE: {{ po?.purchase_order_received_date ? formatDateOnlyLongMonth(po.purchase_order_received_date) : '—' }}
              </div>
            </v-col>
          </v-row>

          <v-divider :class="mobile ? 'mb-3' : 'mb-6'" />

          <!-- Supplier + Ship To -->
          <v-row class="mb-4">
            <v-col :cols="mobile ? 12 : 6" :class="mobile ? 'mb-3' : ''">
              <div :class="mobile ? 'text-caption font-weight-bold text-medium-emphasis mb-1' : 'text-caption font-weight-bold text-medium-emphasis mb-2'">SUPPLIER</div>
                <v-card flat border rounded="lg" :class="mobile ? 'pa-3' : 'pa-4'" v-if="uniqueSuppliers.length">
                  <div v-for="supplier in uniqueSuppliers" :key="supplier.id" class="mb-2">
                    <div :class="mobile ? 'text-body-2 font-weight-medium' : 'text-body-1 font-weight-medium'">{{ supplier.name }}</div>
                    <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">{{ supplier.address ?? '—' }}</div>
                    <div :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">{{ supplier.contact_no ?? '—' }}</div>
                  </div>
                </v-card>
              <div v-else :class="mobile ? 'text-caption text-medium-emphasis' : 'text-body-2 text-medium-emphasis'">—</div>
            </v-col>
            <v-col :cols="mobile ? 12 : 6">
              <div :class="mobile ? 'text-caption font-weight-bold text-medium-emphasis mb-1' : 'text-caption font-weight-bold text-medium-emphasis mb-2'">SHIP TO</div>
              <v-card flat border rounded="lg" :class="mobile ? 'pa-3' : 'pa-4'">
                <div :class="mobile ? 'text-body-2 font-weight-medium mb-1' : 'text-body-1 font-weight-medium mb-1'">{{ company.name }}</div>
                <div :class="mobile ? 'text-caption' : 'text-body-2'">{{ company.address }}</div>
                <div :class="mobile ? 'text-caption' : 'text-body-2'">{{ company.contact }}</div>
                <div :class="mobile ? 'text-caption' : 'text-body-2'">{{ company.email }}</div>
              </v-card>
            </v-col>
          </v-row>

          <!-- Ship Via / Method / Shipping Details -->
          <v-row class="mb-4">
            <v-col :cols="mobile ? 12 : 4" :class="mobile ? 'mb-3' : ''">
              <div :class="mobile ? 'text-caption font-weight-bold text-medium-emphasis mb-1' : 'text-caption font-weight-bold text-medium-emphasis mb-2'">SHIP VIA</div>
              <v-card flat border rounded="lg" :class="mobile ? 'pa-2' : 'pa-3'">
                <div :class="mobile ? 'text-caption font-weight-medium' : 'text-body-2 font-weight-medium'">{{ po?.ship_via ?? '—' }}</div>
              </v-card>
            </v-col>
            <v-col :cols="mobile ? 12 : 4" :class="mobile ? 'mb-3' : ''">
              <div :class="mobile ? 'text-caption font-weight-bold text-medium-emphasis mb-1' : 'text-caption font-weight-bold text-medium-emphasis mb-2'">SHIP METHOD</div>
              <v-card flat border rounded="lg" :class="mobile ? 'pa-2' : 'pa-3'">
                <div :class="mobile ? 'text-caption font-weight-medium' : 'text-body-2 font-weight-medium'">{{ po?.ship_method ?? '—' }}</div>
              </v-card>
            </v-col>
            <v-col :cols="mobile ? 12 : 4">
              <div :class="mobile ? 'text-caption font-weight-bold text-medium-emphasis mb-1' : 'text-caption font-weight-bold text-medium-emphasis mb-2'">SHIPPING DETAILS</div>
              <v-card flat border rounded="lg" :class="mobile ? 'pa-2' : 'pa-3'">
                <div :class="mobile ? 'text-body-1 font-weight-bold' : 'text-body-1 font-weight-bold'">
                  {{ po?.shipping_details || '—' }}
                </div>
              </v-card>
            </v-col>
          </v-row>

          <!-- Items section toggle (desktop only — mobile has its own toggle below) -->
          <div v-if="!mobile" class="d-flex justify-end mb-2 d-print-none">
            <v-tooltip location="top">
              <template #activator="{ props }">
                <v-btn
                  v-bind="props"
                  :icon="showActualQty ? 'mdi-eye-off' : 'mdi-eye'"
                  variant="tonal"
                  size="small"
                  color="primary"
                  @click="showActualQty = !showActualQty"
                />
              </template>
              <span>{{ showActualQty ? 'Hide Actual Qty' : 'Show Actual Qty' }}</span>
            </v-tooltip>
          </div>

          <!-- ── Desktop: Items Table ─────────────────────────────── -->
          <v-table v-if="!mobile" density="compact" class="po-table mb-6 border rounded-lg">
            <thead>
              <tr style="background-color: #1565c0;">
                <th style="color:#fff; font-weight:600; padding: 10px 12px;">ITEM #</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px;">DESCRIPTION</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px;">BRAND</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px; text-align:right;">QTY</th>
                <th v-if="showActualQty" style="color:#fff; font-weight:600; padding: 10px 12px; text-align:right;">ACTUAL QTY</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px; text-align:right;">SUPPLIER</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px; text-align:right;">BATCH NO.</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px; text-align:right;">EXPIRY</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px; text-align:right;">UNIT PRICE</th>
                <th style="color:#fff; font-weight:600; padding: 10px 12px; text-align:right;">TOTAL</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in pr?.items" :key="item.id">
                <td>{{ item.no }}</td>
                <td>{{ item.product_name }}</td>
                <td>{{ item.brand || '—' }}</td>
                <td class="text-right">{{ item.qty }}</td>
                <td v-if="showActualQty" class="text-right">{{ item.actual_count_stock_in ?? '—' }}</td>
                <td class="text-right">{{ item.supplier_name }}</td>
                <td class="text-right">{{ item.batch_no || '—' }}</td>
                <td class="text-right">{{ formatExpiryMonthYear(item.expiry_date) }}</td>
                <td class="text-right">{{ formatCurrency(item.cost_per_unit) }}</td>
                <td class="text-right">{{ formatCurrency(item.qty * item.cost_per_unit) }}</td>
              </tr>
              <tr v-for="n in emptyRows" :key="`empty-${n}`" class="empty-row">
                <td :colspan="showActualQty ? 10 : 9">&nbsp;</td>
              </tr>
            </tbody>
            <tfoot>
              <PurchaseChargeRows
                v-if="breakdown"
                :breakdown="breakdown"
                :label-colspan="showActualQty ? 9 : 8"
              />
              <tr class="bg-grey-lighten-3">
                <td :colspan="showActualQty ? 9 : 8" class="text-black font-weight-bold" style="text-align:right;">TOTAL</td>
                <td style="text-align:right; font-weight:700; padding: 10px 12px; color: #000;">
                  {{ formatCurrency(po?.total_amount ?? 0) }}
                </td>
              </tr>
            </tfoot>
          </v-table>

          <!-- ── Mobile: Items as Cards ──────────────────────────── -->
          <div v-else class="mb-4">
            <div class="d-flex justify-space-between align-center mb-2">
              <div class="text-caption font-weight-bold text-medium-emphasis">ITEMS</div>
              <v-tooltip location="top">
                <template #activator="{ props }">
                  <v-btn
                    v-bind="props"
                    :icon="showActualQty ? 'mdi-eye-off' : 'mdi-eye'"
                    variant="tonal"
                    size="x-small"
                    color="primary"
                    @click="showActualQty = !showActualQty"
                  />
                </template>
                <span>{{ showActualQty ? 'Hide Actual Qty' : 'Show Actual Qty' }}</span>
              </v-tooltip>
            </div>
            <v-card
              v-for="item in pr?.items"
              :key="item.id"
              class="mb-2"
              variant="outlined"
              rounded="lg"
            >
              <v-card-text class="pa-3">
                <div class="d-flex justify-space-between align-start mb-1">
                  <div class="d-flex ga-2 align-center">
                    <span class="text-caption font-weight-bold text-primary">#{{ item.no }}</span>
                    <span class="text-caption font-weight-medium">{{ item.product_name }}</span>
                  </div>
                </div>
                <v-divider class="my-1" />
                <div class="d-flex flex-wrap ga-3 text-caption">
                  <div><span class="text-medium-emphasis">Brand: </span>{{ item.brand || '—' }}</div>
                  <div><span class="text-medium-emphasis">Qty: </span>{{ item.qty }}</div>
                  <div v-if="showActualQty"><span class="text-medium-emphasis">Actual: </span>{{ item.actual_count_stock_in ?? '—' }}</div>
                  <div><span class="text-medium-emphasis">Supplier: </span>{{ item.supplier_name }}</div>
                  <div><span class="text-medium-emphasis">Batch: </span>{{ item.batch_no || '—' }}</div>
                  <div><span class="text-medium-emphasis">Expiry: </span>{{ formatExpiryMonthYear(item.expiry_date) }}</div>
                  <div><span class="text-medium-emphasis">Price: </span>{{ formatCurrency(item.cost_per_unit) }}</div>
                  <div><span class="text-medium-emphasis">Total: </span><span class="font-weight-medium">{{ formatCurrency(item.qty * item.cost_per_unit) }}</span></div>
                </div>
              </v-card-text>
            </v-card>
            <div v-if="breakdown" class="text-caption px-3 mb-2">
              <PurchaseChargeLines :breakdown="breakdown" />
            </div>
            <v-card variant="outlined" rounded="lg" class="bg-grey-lighten-3">
              <v-card-text class="pa-3 d-flex justify-space-between text-caption font-weight-bold">
                <span>TOTAL</span>
                <span>{{ formatCurrency(po?.total_amount ?? 0) }}</span>
              </v-card-text>
            </v-card>
          </div>

          <!-- Signatures -->
          <v-row class="mb-6">
            <v-col :cols="mobile ? 6 : 6" class="d-flex flex-column align-center text-center">
              <div :class="mobile ? 'text-caption font-weight-bold text-medium-emphasis mb-3' : 'text-caption font-weight-bold text-medium-emphasis mb-6'">REQUESTED BY:</div>
              <div :class="mobile ? 'text-caption font-weight-medium' : 'text-body-2 font-weight-medium'">{{ pr?.requester_name }}</div>
              <v-divider :style="mobile ? 'width: 120px' : 'width: 200px'" class="mb-1" />
              <div class="text-caption text-medium-emphasis">REQUESTER</div>
            </v-col>
            <v-col :cols="mobile ? 6 : 6" class="d-flex flex-column align-center text-center">
              <div :class="mobile ? 'text-caption font-weight-bold text-medium-emphasis mb-3' : 'text-caption font-weight-bold text-medium-emphasis mb-6'">APPROVED BY:</div>
              <div :class="mobile ? 'text-caption font-weight-medium' : 'text-body-2 font-weight-medium'">{{ pr?.reviewer_name }}</div>
              <v-divider :style="mobile ? 'width: 120px' : 'width: 200px'" class="mb-1" />
              <div class="text-caption text-medium-emphasis">APPROVER</div>
            </v-col>
          </v-row>

        </div>
      </v-card-text>

      <v-divider />

      <v-card-actions :class="mobile ? 'pa-3 ga-2 justify-end' : 'pa-4 ga-2 justify-end'">
        
        <v-btn variant="outlined" size="small" class="text-none" @click="emit('update:modelValue', false)">
          Close
        </v-btn><v-btn
          v-if="canEditPrices" variant="outlined" size="small" color="error" class="text-none" prepend-icon="mdi-currency-php" @click="priceEditOpen = true">
          Edit Prices/Units
        </v-btn>
        <v-btn variant="text" size="small" color="error" prepend-icon="mdi-printer" @click="emit('print-requested')">
          Print Document
        </v-btn>
      </v-card-actions>
      <POPriceEditDialog
        v-model="priceEditOpen" :po="po" :pr="pr" :breakdown="breakdown"/>
    </v-card>
  </v-dialog>
</template>

<style scoped>
/* Purchase Order Dialog */
:deep(.po-dialog .v-overlay__content) {
  width: 95vw !important;
  max-width: 1200px !important;
}
.po-table {
  width: 100%;
  max-width: 100%;
  overflow: hidden;
}
.po-table :deep(.v-table__wrapper) {
  width: 100%;
  overflow-x: hidden !important;
}
.po-table :deep(table) {
  width: 100% !important;
  min-width: 0 !important;
  table-layout: fixed !important;
  border-collapse: collapse;
}
.po-table :deep(th),
.po-table :deep(td) {
  padding: 8px 6px !important;
  white-space: normal !important;
  overflow-wrap: anywhere;
  word-break: normal;
  font-size: 12px;
}
.po-table :deep(th) {
  background-color: #1565c0 !important;
  color: #fff !important;
  font-weight: 600 !important;
  line-height: 1.4;
  vertical-align: middle;
}
.po-table :deep(td) {
  line-height: 1.5;
  vertical-align: middle;
}
.po-table :deep(.text-right) {
  text-align: right !important;
}
.empty-row td {
  height: 32px !important;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05) !important;
}
</style>