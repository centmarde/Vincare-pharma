<script setup lang="ts">
import { ref, watch } from 'vue'
import { useStockTransferRequest } from '../composables/useStockTransferRequest'
import type { ProductPickerResult } from '@/stores/productsData'
import type { StockTransferType } from '@/stores/stockTransfersData'
import ProductPickerDialog from '@/components/products/ProductPicker.vue'

const props = defineProps<{
  modelValue: boolean
  /** A saved draft to reopen for editing; absent/null = a new request. */
  draftTransfer?: StockTransferType | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'created'): void
}>()

const {
  loading, fromKey, destinationKey, remarks, items, isEditingDraft,
  fromOptions, destinationOptions, isReturnToMain,
  addItem, removeItem, applyPickedProduct, handleSubmit, saveAsDraft, discardDraft, init,
} = useStockTransferRequest(() => emit('created'))

// Shared search dialog instead of a dropdown — it searches all 2,401 products
// server-side, where the products store only ever held the first 1,000.
const showProductPicker = ref(false)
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

// Initialised on every open (not once on mount) so the same dialog can show a
// new request one time and a saved draft the next.
watch(
  () => props.modelValue,
  (open) => {
    if (open) void init(props.draftTransfer ?? null)
  },
  { immediate: true },
)
</script>

<template>
  <v-dialog
    :model-value="modelValue"
    max-width="720"
    persistent
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-card rounded="lg">
      <v-card-title class="pa-4 pa-sm-5 pb-3 text-h6 font-weight-bold">
        {{ isEditingDraft ? 'Edit Draft Transfer' : 'New Stock Transfer Request' }}
      </v-card-title>

      <v-divider />

      <v-card-text class="pa-4 pa-sm-5">
        <v-row dense>
          <v-col cols="12" sm="6">
            <label class="field-label">From <span class="text-error">*</span></label>
            <v-select
              v-model="fromKey"
              :items="fromOptions"
              variant="outlined"
              density="compact"
              hide-details
            />
          </v-col>
          <v-col cols="12" sm="6">
            <label class="field-label">To <span class="text-error">*</span></label>
            <v-select
              v-model="destinationKey"
              :items="destinationOptions"
              placeholder="Select where it goes"
              variant="outlined"
              density="compact"
              hide-details
            />
          </v-col>
          <v-col v-if="isReturnToMain" cols="12">
            <v-alert type="info" variant="tonal" density="compact" icon="mdi-keyboard-return">
              Returning stock to the main warehouse. Expired stock may be included; the main warehouse receives it.
            </v-alert>
          </v-col>

          <v-col cols="12">
            <label class="field-label">Remarks</label>
            <v-textarea
              v-model="remarks"
              placeholder="Optional notes for this transfer"
              variant="outlined"
              density="compact"
              rows="2"
              hide-details
            />
          </v-col>
        </v-row>

        <v-divider class="my-4" />

        <div class="d-flex justify-space-between align-center mb-2">
          <span class="text-subtitle-2 font-weight-bold">Items</span>
          <v-btn
            variant="text"
            size="small"
            color="primary"
            class="text-none"
            prepend-icon="mdi-plus"
            @click="addItem"
          >
            Add Item
          </v-btn>
        </div>

        <v-row v-for="(item, index) in items" :key="index" dense align="center">
          <v-col cols="7">
            <v-text-field
              :model-value="item.product_name"
              placeholder="Search product"
              readonly
              variant="outlined"
              density="compact"
              hide-details
              append-inner-icon="mdi-database-search-outline"
              @click="openProductPicker(index)"
              @click:append-inner="openProductPicker(index)"
            />
          </v-col>
          <v-col cols="3">
            <v-text-field
              v-model.number="item.requested_qty"
              type="number"
              min="1"
              placeholder="Qty"
              variant="outlined"
              density="compact"
              hide-details
            />
          </v-col>
          <v-col cols="2" class="text-center">
            <v-btn
              variant="text"
              size="small"
              icon="mdi-trash-can-outline"
              color="error"
              :disabled="items.length === 1"
              @click="removeItem(index)"
            />
          </v-col>
        </v-row>
      </v-card-text>

      <v-divider />

      <v-card-actions class="px-5 pb-5 pt-3 d-flex justify-end ga-2 flex-wrap">
        <v-btn
          v-if="isEditingDraft"
          variant="text"
          color="error"
          class="text-none mr-auto"
          prepend-icon="mdi-delete-outline"
          :loading="loading"
          @click="discardDraft"
        >
          Delete Draft
        </v-btn>
        <v-btn variant="outlined" class="text-none" @click="emit('update:modelValue', false)">
          Cancel
        </v-btn>
        <!-- Saves without sending for approval; no ST number until submitted. -->
        <v-btn variant="tonal" class="text-none" :loading="loading" @click="saveAsDraft">
          Save as Draft
        </v-btn>
        <v-btn
          color="primary"
          class="text-none font-weight-bold"
          elevation="0"
          :loading="loading"
          @click="handleSubmit"
        >
          Submit Request
        </v-btn>
      </v-card-actions>
    </v-card>

    <ProductPickerDialog
      v-model="showProductPicker"
      mode="batch"
      :allow-expired="isReturnToMain"
      @select="onProductSelected"
    />
  </v-dialog>
</template>

<style scoped>
.field-label {
  display: block;
  font-size: 0.8rem;
  font-weight: 600;
  color: #424242;
  margin-bottom: 4px;
}
</style>
