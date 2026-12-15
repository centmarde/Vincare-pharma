<script setup lang="ts">
import { ref, computed } from 'vue'
import { usePODetailModal } from '@/pages/purchasing/composables/usePODetailModal'
import type { PurchaseOrder } from '@/pages/purchasing/composables/usePODetailModal'
import { usePODetailView } from '../composables/usePODetailView'
import type { PR } from '@/stores/purchaseRequisitionData'
import { useAuthUserStore } from '@/stores/authUser'
import PODetailViewBody from '../components/PODetailViewBody.vue'
import { fromLocalISODate, toLocalISODate } from '@/utils/helpers'
import { useDisplay } from 'vuetify'

const { mobile } = useDisplay()

const authStore = useAuthUserStore()

// Normalize role id because Supabase metadata can be a string (e.g. "2").
const userRoleId = computed<number | null>(() => {
  const raw = authStore.userRole as unknown
  if (raw === null || raw === undefined || raw === '') return null
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isNaN(n) ? null : n
})

// Only roles 1 and 2 may auto-fill all actual counts.
const canGenerateAllQtys = computed(
  () => userRoleId.value !== null && (userRoleId.value === 1 || userRoleId.value === 2),
)

const props = defineProps<{
  modelValue: boolean
  po: PurchaseOrder | null
  pr: PR | null
  skuEditMode?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'mark-received', poId: number): void
}>()

const { printArea, handlePrint } = usePODetailModal(props as any, emit as any)
const {
  savingAll,
  transactionItems,
  effectiveEmptyRows,
  missingSkuCount,
  missingActualCount,
  missingBatchNoCount,
  handleGenerateAllSkus,
  handleGenerateAllQtys,
  handleMarkAsReceived,
  receivedDate,
  missingReceivedDate,
} = usePODetailView(props as any, emit as any)

// Inline validator for the Purchase Received Date field.
const receivedDateRules = [
  (v: string) => !!v || 'Purchase Received Date is required',
]

// Converts receivedDate to a Date for v-date-picker without timezone shifts.
const datePickerMenu = ref(false)

const pickerDate = computed<Date | null>({
  get: () => (receivedDate.value ? fromLocalISODate(receivedDate.value) : null),
  set: (val) => {
    receivedDate.value = val ? toLocalISODate(val) : ''
  },
})

function onPickerDate(val: Date | null) {
  pickerDate.value = val
  datePickerMenu.value = false 
}
function onReceivedDateInput(val: string | null) {
  receivedDate.value = val ?? ''
}
</script>

<template>
  <v-dialog
    :model-value="modelValue"
    :max-width="mobile ? '95%' : '1100'"
    scrollable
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

        <!-- Purchase Received Date (edit mode only; excluded from the printed doc) -->
        <div v-if="skuEditMode" class="d-flex justify-end mb-2">
          <v-menu
            v-model="datePickerMenu"
            :close-on-content-click="false"
            location="bottom"
          >
            <template #activator="{ props: menuProps }">
              <v-text-field
                v-bind="menuProps"
                :model-value="receivedDate ?? ''"
                @update:model-value="onReceivedDateInput"
                label="Purchase Received Date"
                density="compact"
                variant="outlined"
                :rules="receivedDateRules"
                hide-details="auto"
                clearable
                class="received-date-field"
                prepend-inner-icon="mdi-calendar"
                autocomplete="off"
              />
            </template>
            <v-date-picker
              :model-value="pickerDate"
              @update:model-value="onPickerDate"
            />
          </v-menu>
        </div>

        <div ref="printArea">
          <PODetailViewBody
            :po="po"
            :pr="pr"
            :mobile="mobile"
            :sku-edit-mode="skuEditMode"
            :transaction-items="transactionItems"
            :effective-empty-rows="effectiveEmptyRows"
          />
        </div>
      </v-card-text>

      <v-divider class="d-print-none" />

      <!-- Actions -->
      <v-card-actions :class="mobile ? 'pa-3 ga-2 flex-wrap' : 'pa-4 justify-end'">
        <div
          v-if="skuEditMode && (missingSkuCount > 0 || missingActualCount > 0 || missingBatchNoCount > 0 || missingReceivedDate)"
          :class="mobile ? 'text-caption text-medium-emphasis w-100 mb-2' : 'text-body-2 text-medium-emphasis'"
        >
          <v-icon size="16" color="error" class="mr-1">mdi-alert-circle-outline</v-icon>
          <template v-if="missingSkuCount > 0">{{ missingSkuCount }} SKU{{ missingSkuCount !== 1 ? 's' : '' }} missing,</template>
          <template v-if="missingActualCount > 0">
            {{ missingSkuCount > 0 ? ' / ' : '' }}{{ missingActualCount }} actual count{{ missingActualCount !== 1 ? 's' : '' }} missing,
          </template>
          <template v-if="missingBatchNoCount > 0">
            {{ missingSkuCount > 0 || missingActualCount > 0 ? ' / ' : '' }}{{ missingBatchNoCount }} batch number{{ missingBatchNoCount !== 1 ? 's' : '' }} missing{{ missingReceivedDate ? ',' : '' }}
          </template>
          <template v-if="missingReceivedDate">
            {{ missingSkuCount > 0 || missingActualCount > 0 || missingBatchNoCount > 0 ? ' / ' : '' }}Purchase Received Date required
          </template>
        </div>

        <v-spacer v-if="!mobile" />
        <template v-if="skuEditMode">
          <v-btn
            variant="outlined"
            size="small"
            class="text-none"
            prepend-icon="mdi-dice-multiple"
            :disabled="missingSkuCount === 0 || savingAll"
            :title="missingSkuCount === 0 ? 'No items are missing a SKU' : ''"
            @click="handleGenerateAllSkus"
          >
            Generate all SKU
          </v-btn>
          <v-btn
            v-if="canGenerateAllQtys"
            variant="outlined"
            size="small"
            class="text-none"
            prepend-icon="mdi-calculator"
            :disabled="missingActualCount === 0 || savingAll"
            :title="missingActualCount === 0 ? 'No items are missing an actual count' : ''"
            @click="handleGenerateAllQtys"
          >
            Generate all QTY
          </v-btn>
          <v-btn variant="outlined" size="small" class="text-none" @click="emit('update:modelValue', false)">Cancel</v-btn>
          <v-btn
            color="success"
            variant="flat"
            size="small"
            :loading="savingAll"
            :disabled="missingSkuCount > 0 || missingActualCount > 0 || missingBatchNoCount > 0 || missingReceivedDate || savingAll"
            @click="handleMarkAsReceived"
          >
            <template v-if="missingSkuCount + missingActualCount + missingBatchNoCount + (missingReceivedDate ? 1 : 0) > 0">
              Input Field ({{ missingSkuCount + missingActualCount + missingBatchNoCount + (missingReceivedDate ? 1 : 0) }})            </template>
            <template v-else> Mark as Received </template>
          </v-btn>
        </template>

        <template v-else>
          <v-btn variant="outlined" size="small" class="text-none" @click="emit('update:modelValue', false)">Close</v-btn>
          <v-btn variant="text" size="small" color="error" prepend-icon="mdi-printer" @click="handlePrint">
            Print Document
          </v-btn>
        </template>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
/* Keep the received-date input compact, mirroring pr-date-field in the PR dialog. */
.received-date-field {
  width: 100%;
  max-width: 240px;
  min-width: 200px;
}
</style>
