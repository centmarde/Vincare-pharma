import { ref, computed, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useInhouseDataStore } from '@/stores/inhouseData'
import { useTermsApprovalStore } from '@/stores/termsApprovalData'
import type { InhouseOrderType } from '@/stores/inhouseData'
import { orderDocRefs } from '@/stores/shared/orderRefs'
import { useOpeningReceivablesStore } from '@/stores/openingReceivablesData'

export const headers = [
  { title: 'ORDER #',   key: 'order_no',     sortable: true,  align: 'start' as const },
  // The order date: today's, or the earlier date entered on Raise Order for a
  // paper order. Sales book on each delivery receipt's own date.
  { title: 'DATE',      key: 'created_at',   sortable: true,  align: 'center' as const },
  { title: 'PO #',      key: 'po_no',        sortable: false, align: 'center' as const },
  { title: 'GOVT PR #', key: 'govt_po_no',   sortable: false, align: 'center' as const },
  { title: 'CUSTOMER',  key: 'customer',     sortable: false, align: 'start' as const },
  { title: 'DR / INVOICE #', key: 'doc_refs', sortable: false, align: 'center' as const },
  { title: 'TOTAL',     key: 'total_amount', sortable: true,  align: 'center' as const },
  { title: 'DELIVERED', key: 'delivered',    sortable: false, align: 'center' as const },
  { title: 'STATUS',    key: 'status',       sortable: true,  align: 'center' as const },
  { title: '',          key: 'actions',      sortable: false, align: 'end' as const },
] as const

const statusMeta: Record<string, { label: string; color: string }> = {
  negotiating:    { label: 'Negotiating',   color: 'warning' },
  awaiting_stock: { label: 'Awaiting Stock', color: 'orange' },
  ready:          { label: 'Ready',          color: 'info' },
  delivered:      { label: 'Delivered',      color: 'teal' },
  partial:        { label: 'Partially Paid', color: 'amber' },
  paid:           { label: 'Paid',           color: 'green' },
  cancelled:      { label: 'Cancelled',      color: 'error' },
}

export function deliveryPct(order: InhouseOrderType): number {
  const items = order.items ?? []
  const ordered = items.reduce((s, i) => s + i.qty, 0)
  if (ordered === 0) return 0
  const delivered = items.reduce((s, i) => s + (i.delivered_qty ?? 0), 0)
  return Math.round((delivered / ordered) * 100)
}

export function useInhouseOrders() {
  const store = useInhouseDataStore()
  const { orders, loading } = storeToRefs(store)

  // Orders whose terms are waiting on the executives (lock or unlock) — a chip
  // on the list, so staff can see what is held up without opening each one.
  // Reloaded whenever the order list is.
  const termsStore = useTermsApprovalStore()
  const awaitingApprovalIds = ref<Set<number>>(new Set())
  async function loadAwaitingApproval() { awaitingApprovalIds.value = await termsStore.pendingOrderIds('inhouse_order') }
  watch(orders, () => { void loadAwaitingApproval() })
  const isAwaitingApproval = (id: number) => awaitingApprovalIds.value.has(id)

  // A cancelled order that was corrected points at the one recorded in its place.
  const openingStore = useOpeningReceivablesStore()
  const correctedAs = ref<Map<number, string>>(new Map())
  watch(orders, async () => { correctedAs.value = await openingStore.fetchCorrectedAs('inhouse_order') })
  const correctedAsOf = (order: { id: number; status: string | null }) =>
    order.status === 'cancelled' ? correctedAs.value.get(order.id) ?? null : null

  const search = ref('')
  const filterStatus = ref<string | null>(null)
  const showRaise = ref(false)
  const showDetail = ref(false)
  const selected = ref<InhouseOrderType | null>(null)

  const statusOptions = [
    { title: 'All', value: null },
    { title: 'Negotiating', value: 'negotiating' },
    { title: 'Awaiting Stock', value: 'awaiting_stock' },
    { title: 'Ready', value: 'ready' },
    { title: 'Delivered', value: 'delivered' },
    { title: 'Partially Paid', value: 'partial' },
    { title: 'Paid', value: 'paid' },
  ]

  const filtered = computed(() =>
    orders.value.filter((o) => {
      if (filterStatus.value && o.status !== filterStatus.value) return false
      if (search.value.trim()) {
        const s = search.value.trim().toLowerCase()
        if (!o.order_no?.toLowerCase().includes(s) &&
            !o.po_no?.toLowerCase().includes(s) &&
            !o.govt_po_no?.toLowerCase().includes(s) &&
            !o.customer?.name?.toLowerCase().includes(s) &&
            !orderDocRefs(o).toLowerCase().includes(s) &&
            !(correctedAsOf(o)?.toLowerCase().includes(s) ?? false)) return false
      }
      return true
    }))

  const statusLabel = (s: string | null) => statusMeta[s ?? '']?.label ?? s ?? '—'
  const statusColor = (s: string | null) => statusMeta[s ?? '']?.color ?? 'grey'

  function openRaise() { showRaise.value = true }
  function openDetail(o: InhouseOrderType) { selected.value = o; showDetail.value = true }
  async function handleRaised() { showRaise.value = false; await store.fetchOrders() }
  async function handleChanged() {
    await store.fetchOrders()
    if (selected.value) selected.value = orders.value.find((o) => o.id === selected.value!.id) ?? null
  }

  async function init() { await store.fetchOrders() }

  return {
    orders, loading, search, filterStatus, statusOptions,
    filtered, showRaise, showDetail, selected,
    statusLabel, statusColor, deliveryPct, isAwaitingApproval, correctedAsOf,
    openRaise, openDetail, handleRaised, handleChanged, init,
  }
}
