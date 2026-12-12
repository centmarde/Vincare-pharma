import { computed, ref } from 'vue'
import type { Ref } from 'vue'
import { defineStore } from 'pinia'
import { supabase } from '@/lib/supabase'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { useToast } from 'vue-toastification'
import { useAuthUserStore } from '@/stores/authUser'
import { fetchAllRows, fetchAllRowsForIds } from '@/stores/shared/paging'
import { getErrorMessage } from '@/utils/helpers'
import { useDiscountsDataStore } from '@/stores/discountsData'

const toast = useToast()

/**
 * What points at a customer. Documents (orders, sales, delivery receipts) BLOCK
 * a delete — the database refuses it, and the history must keep its customer.
 * Imported terms rows (`discounts`) have no foreign key and go with the
 * customer, or they would be left pointing at nothing.
 */
export type CustomerUsage = { documents: number; deliveryReceipts: number; terms: number }

export type BusinessStructure = 'corporation' | 'sole_proprietorship' | 'partnership' | 'other'
export type RebatePaymentMode = 'cash' | 'gcash' | 'bank' | 'other'
export type SchemeType = 'pushing' | 'tie_up' | 'dispensing' | 'trade_discount' | 'free_goods'
/** Whether the customer buys branded products, generics or both. */
export type ProductPreference = 'branded' | 'generics' | 'both'

export const productPreferenceOptions: { title: string; value: ProductPreference }[] = [
  { title: 'Branded', value: 'branded' },
  { title: 'Generics', value: 'generics' },
  { title: 'Both', value: 'both' },
]

/**
 * The customer categories in use (customers.category is free text). Offered
 * as picks on every customer form so the same kind of customer is spelled
 * the same way — the imported book already has "DISPENSING MEDS" beside
 * "DISPENSING MDS" and a "GOVERNMENT HOSPITA;". Staff may still type a new one.
 */
export const customerCategoryOptions = ['DRUGSTORE', 'PRIVATE HOSPITAL', 'GOVERNMENT HOSPITAL', 'DISPENSING MDS', 'LGU']

/** A typed category as stored: trimmed, upper case like the imported ones, blank as null. */
export const normalizeCustomerCategory = (value: string | null | undefined): string | null => {
  const v = (value ?? '').trim().replace(/\s+/g, ' ').toUpperCase()
  return v || null
}

export const productPreferenceLabel = (value: string | null | undefined): string | null =>
  productPreferenceOptions.find((o) => o.value === value)?.title ?? null

export type CustomerType = {
  id: number
  created_at: string
  name: string | null
  agency_type: string | null
  contact_person: string | null
  contact_no: string | null
  email: string | null
  address: string | null
  is_active: boolean | null
  department: string | null
  agent_id: number | null
  is_vat_registered: boolean | null
  tin_number: string | null
  business_structure: BusinessStructure | null
  sec_registration_no: string | null
  dti_registration_no: string | null
  name_of_pmr: string | null
  area: string | null
  rebate_payment_mode: RebatePaymentMode | null
  rebate_payment_account_no: string | null
  scheme: SchemeType[] | null
  // FREE TEXT in the live data ('60 Days', 'COD', 'Consignment ') — the real
  // customer import records payment arrangements, not day counts. Read it
  // through parseTermDays(); never do arithmetic on it directly.
  term_days: string | null
  product_sales_list: string | null
  owner_name: string | null
  owner_contact_no: string | null
  purchaser_name: string | null
  purchaser_contact_no: string | null
  // Free text in the live data ('20,000.00 PER MONTH'), not a number.
  target_sales: string | null
  discount_rate: number | null
  rebate_rate: number | null
  markup_percent: number | null
  rebate_ratio_distribution: string | null
  /** Branded / generics / both — schema 20261111_customers_product_preference. */
  product_preference?: ProductPreference | null

  // ── Columns the real-customer import added ────────────────────────────────
  // These carry the same commercial terms as the numeric columns above, but as
  // the narrative the business actually records. They are the source of truth
  // for what was AGREED; the numeric columns are what the app computes from.
  /** DRUGSTORE | PRIVATE HOSPITAL | DISPENSING MDS | LGU | GOVERNMENT HOSPITAL. A hint for which department a customer belongs to — never a rule, since a drugstore can be POS or Ethical. */
  category: string | null
  /** Pricing basis + markup as prose: 'SYSTEM PRICE', 'SYSTEM PRICE + 30%', 'PLUS 15%'. Narrative source for markup_percent. */
  price_offered: string | null
  /** Rebate recipient(s) and rate(s): 'JUAN DELA CRUZ | 20% + 5% ADS'. May list SEVERAL recipients across newlines — a flat rebate_rate cannot represent those. */
  receipt_details: string | null
  recipients_name: string | null
  payment_method: string | null
  is_inquire: boolean | null
  remarks: string | null
  updated_at: string | null
}

export type CreateCustomerData = {
  name?: string | null
  agency_type?: string | null
  contact_person?: string | null
  contact_no?: string | null
  email?: string | null
  address?: string | null
  is_active?: boolean | null
  department?: string | null
  agent_id?: number | null
  is_vat_registered?: boolean | null
  tin_number?: string | null
  business_structure?: BusinessStructure | null
  sec_registration_no?: string | null
  dti_registration_no?: string | null
  name_of_pmr?: string | null
  area?: string | null
  rebate_payment_mode?: RebatePaymentMode | null
  rebate_payment_account_no?: string | null
  scheme?: SchemeType[] | null
  term_days?: string | null
  product_sales_list?: string | null
  owner_name?: string | null
  owner_contact_no?: string | null
  purchaser_name?: string | null
  purchaser_contact_no?: string | null
  target_sales?: string | null
  category?: string | null
  price_offered?: string | null
  receipt_details?: string | null
  recipients_name?: string | null
  payment_method?: string | null
  is_inquire?: boolean | null
  remarks?: string | null
  discount_rate?: number | null
  rebate_rate?: number | null
  markup_percent?: number | null
  rebate_ratio_distribution?: string | null
  product_preference?: ProductPreference | null
}

export type FetchCustomersRPCOptions = {
  department?: string | null
  includeUnassigned?: boolean
  search?: string | null
  page?: number
  pageSize?: number
}

export type CustomersRPCResult = {
  rows: CustomerType[]
  totalCount: number
}

export type UpdateCustomerData = CreateCustomerData

type FetchCustomersOptions = {
  search?: string
  activeOnly?: boolean
  department?: string
  /**
   * Widen a `department` filter to also return customers with NO department.
   *
   * The real customer file has no department on most rows, and a customer can
   * legitimately trade through more than one channel (a drugstore may be both a
   * POS and an Ethical account). `department` is therefore a HOME-CHANNEL LABEL,
   * not a gate — filtering strictly on it hides customers that staff still need
   * to see, which is what made both module lists come up empty.
   */
  includeUnassigned?: boolean
}

export const useCustomersDataStore = defineStore('customersData', () => {
  const customers: Ref<CustomerType[]> = ref([])
  // Kept apart from `customers` on purpose — see searchCustomers().
  const searchResults: Ref<CustomerType[]> = ref([])
  // In-House and Ethical customers together — the ones a rebate can be paid to.
  // Kept apart from `customers`, which holds one department at a time.
  const rebateCustomers: Ref<CustomerType[]> = ref([])
  const currentCustomer: Ref<CustomerType | undefined> = ref(undefined)
  const pagedCustomers: Ref<CustomerType[]> = ref([])
  const pagedTotalCount: Ref<number> = ref(0)
  const pagedLoading = ref(false)
  const loading = ref(false)
  const error: Ref<string> = ref('')

  const realtimeChannel: Ref<RealtimeChannel | null> = ref(null)
  const realtimeStatus: Ref<'idle' | 'subscribing' | 'subscribed' | 'error'> = ref('idle')

  const isLoading = computed(() => loading.value)
  const hasError = computed(() => error.value !== '')

  const handleError = (err: unknown, defaultMessage: string) => {
    error.value = err instanceof Error ? err.message : defaultMessage
  }
  const clearError = () => { error.value = '' }

  const upsertLocal = (c: CustomerType) => {
    const idx = customers.value.findIndex((x) => x.id === c.id)
    if (idx === -1) customers.value.unshift(c)
    else customers.value[idx] = c
  }
  const removeLocal = (id: number) => {
    customers.value = customers.value.filter((x) => x.id !== id)
  }

  const startRealtime = () => {
    if (realtimeChannel.value) return realtimeChannel.value
    realtimeStatus.value = 'subscribing'
    const channel = supabase
      .channel('customers-channel')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'customers' }, (payload) => {
        if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
          upsertLocal(payload.new as CustomerType)
        } else if (payload.eventType === 'DELETE') {
          const id = (payload.old as Partial<CustomerType>)?.id
          if (typeof id === 'number') removeLocal(id)
        }
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') realtimeStatus.value = 'subscribed'
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') realtimeStatus.value = 'error'
      })
    realtimeChannel.value = channel
    return channel
  }

  const stopRealtime = async () => {
    const channel = realtimeChannel.value
    if (!channel) return
    realtimeChannel.value = null
    realtimeStatus.value = 'idle'
    await supabase.removeChannel(channel)
  }

  const fetchCustomers = async (options: FetchCustomersOptions = {}) => {
    loading.value = true
    clearError()
    try {
      const { search, activeOnly, department, includeUnassigned } = options
      let q = supabase.from('customers').select('*')
      // NOT eq(true): the imported customer file left is_active blank on 5,276
      // of 5,287 rows, so "= true" matched only 10 customers. Blank means
      // never deactivated — only an explicit false is excluded.
      if (activeOnly) q = q.not('is_active', 'is', false)
      if (department) {
        q = includeUnassigned
          ? q.or(`department.eq.${department},department.is.null`)
          : q.eq('department', department)
      }
      if (search?.trim()) {
        const s = search.trim().replace(/,/g, '')
        q = q.or(`name.ilike.%${s}%,contact_person.ilike.%${s}%,contact_no.ilike.%${s}%`)
      }
      // Ordered by NAME, not created_at. This is a directory people look
      // customers up in, and newest-first also skewed what you see: the
      // customers carrying agreed rates are mostly older rows, so a
      // created_at-descending first page showed rates on only 8% of it.
      q = q.order('name', { ascending: true })

      const { data, error: fetchError } = await q
      if (fetchError) throw fetchError
      customers.value = (data || []) as CustomerType[]
      return customers.value
    } catch (err) {
      handleError(err, 'Failed to fetch customers')
      return []
    } finally {
      loading.value = false
    }
  }

  /**
   * Typeahead lookup for order pickers — searches EVERY customer regardless of
   * department, because the channel a customer belongs to is a label, not a
   * gate, and staff choose the customer at transaction time.
   *
   * Results land in their own `searchResults` ref rather than `customers`: this
   * store is shared by the In-House, Ethical and Sales customer pages, so a
   * picker writing to `customers` would silently replace whatever list the page
   * behind it is rendering.
   *
   * Server-side and capped — there are ~5.3k customers, far too many to load
   * into an autocomplete.
   */
  /**
   * Type-ahead search. `department` scopes it to one module's customers — POS
   * checkout suggests the walk-ins and drugstore accounts it created itself
   * (department='pos'), not the whole 5,000-row book shared with In-House and
   * Ethical.
   *
   * `includeUnassigned` adds the customers no module has claimed (department
   * null: ~5,000 rows of the imported book, the drugstores among them), the
   * same set the Sales → Customers page lists alongside department 'pos'.
   */
  // One token per search, so a slow earlier search can't overwrite a newer one.
  let searchRequest = 0

  async function searchCustomers(term: string, limit = 50, department?: string, includeUnassigned = false) {
    clearError()
    const request = ++searchRequest
    try {
      // Blank is_active counts as active — see fetchCustomers. "= true" made
      // this search, and every picker built on it, find only 10 customers.
      const base = () => {
        let q = supabase.from('customers').select('*').not('is_active', 'is', false)
        // Two .or() groups are ANDed by PostgREST, so this still narrows the name search below.
        if (department && includeUnassigned) q = q.or(`department.eq.${department},department.is.null`)
        else if (department) q = q.eq('department', department)
        return q
      }
      // Characters that would break the filter or act as wildcards are dropped.
      const s = term.trim().replace(/[,()%_*\\]/g, '')
      let rows: CustomerType[]
      if (!s) {
        const { data, error: searchError } = await base().order('name', { ascending: true }).limit(limit)
        if (searchError) throw searchError
        rows = (data || []) as CustomerType[]
      } else {
        // Names that START with the term first, then the rest. A plain
        // "contains" search sorted A–Z buried "S PHARMACY" under 190 other
        // "…S PHARMACY" names: the first 50 alphabetically were all that came back.
        const [starts, contains] = await Promise.all([
          base().ilike('name', `${s}%`).order('name', { ascending: true }).limit(limit),
          base().or(`name.ilike.%${s}%,contact_person.ilike.%${s}%,contact_no.ilike.%${s}%`)
            .order('name', { ascending: true }).limit(limit),
        ])
        if (starts.error) throw starts.error
        if (contains.error) throw contains.error
        const exact = (c: CustomerType) => (c.name ?? '').trim().toLowerCase() === s.toLowerCase()
        const ranked = [
          ...((starts.data || []) as CustomerType[]).filter(exact),
          ...((starts.data || []) as CustomerType[]).filter((c) => !exact(c)),
          ...((contains.data || []) as CustomerType[]),
        ]
        const seenIds = new Set<number>()
        rows = ranked.filter((c) => (seenIds.has(c.id) ? false : (seenIds.add(c.id), true))).slice(0, limit)
      }
      if (request !== searchRequest) return rows
      searchResults.value = rows
      return searchResults.value
    } catch (err) {
      if (request !== searchRequest) return []
      handleError(err, 'Failed to search customers')
      searchResults.value = []
      return []
    }
  }

  /** Every customer id filed under a name (the book repeats names; the AR page groups them). */
  async function customerIdsNamed(name: string): Promise<number[] | null> {
    // Compared with spacing and case evened out: imported names carry stray spaces.
    const key = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
    const wanted = key(name)
    if (!wanted) return []
    // Candidates: every word in order with anything between them, so a record
    // spelled with extra spaces still comes back; LIKE wildcards in a name are
    // escaped, brackets and commas kept. The exact comparison below decides.
    const escapeLike = (word: string) => word.replace(/[\\%_]/g, (ch) => `\\${ch}`)
    const pattern = `%${wanted.split(' ').map(escapeLike).join('%')}%`
    let data: { id: number; name: string | null }[]
    try {
      data = await fetchAllRows<{ id: number; name: string | null }>(() =>
        supabase.from('customers').select('id, name').ilike('name', pattern).order('id', { ascending: true }))
    } catch (idsError) {
      handleError(idsError, 'Failed to look up the customer')
      return null
    }
    return data.filter((c) => key(c.name) === wanted).map((c) => c.id)
  }

  /** Every area on the customer book, for filters. Paged: the book is past 5,000 rows. */
  async function fetchCustomerAreas(): Promise<string[]> {
    try {
      const rows = await fetchAllRows<{ area: string | null }>(() =>
        supabase.from('customers').select('area, id').not('area', 'is', null).order('id', { ascending: true }))
      return [...new Set(rows.map((r) => r.area?.trim() ?? '').filter(Boolean))].sort()
    } catch (err) {
      handleError(err, 'Failed to load customer areas')
      return []
    }
  }

  /**
   * Adds product_preference to rows from fetch_customers_rpc, whose fixed
   * column list predates it — fetched for just the page's ids rather than
   * changing the RPC's return type. Left unset if the read fails (for example
   * before the column exists), so the list still loads.
   */
  async function attachProductPreference(rows: CustomerType[]) {
    if (!rows.length) return
    const { data, error: prefError } = await supabase
      .from('customers').select('id, product_preference').in('id', rows.map((r) => r.id))
    if (prefError) return
    const byId = new Map((data ?? []).map((r: { id: number; product_preference: ProductPreference | null }) => [r.id, r.product_preference]))
    for (const row of rows) row.product_preference = byId.get(row.id) ?? null
  }

  async function fetchCustomersRPC(options: FetchCustomersRPCOptions = {}): Promise<CustomersRPCResult> {
    pagedLoading.value = true
    clearError()
    try {
      const {
        department = null,
        includeUnassigned = false,
        search = null,
        page = 1,
        pageSize = 10,
      } = options

      const { data, error: rpcError } = await supabase.rpc('fetch_customers_rpc', {
        p_department: department,
        p_include_unassigned: includeUnassigned,
        p_search: search?.trim() || null,
        p_page: page,
        p_page_size: pageSize,
      })
      if (rpcError) throw rpcError

      const rows = (data || []) as (CustomerType & { total_count: number })[]
      const totalCount = rows.length > 0 ? rows[0].total_count : 0

      // Strip total_count before storing as CustomerType
      const cleaned = rows.map(({ total_count, ...rest }) => rest) as CustomerType[]
      await attachProductPreference(cleaned)

      pagedCustomers.value = cleaned
      pagedTotalCount.value = totalCount
      return { rows: cleaned, totalCount }
    } catch (err) {
      handleError(err, 'Failed to fetch customers')
      pagedCustomers.value = []
      pagedTotalCount.value = 0
      return { rows: [], totalCount: 0 }
    } finally {
      pagedLoading.value = false
    }
  }

  /**
   * Record the home channel the FIRST time a customer transacts. Never
   * overwrites an existing stamp: once a customer is marked as belonging to a
   * department they belong there, and a cross-channel sale must not relabel
   * them. Best-effort — a failure here must never block the order.
   */
  async function stampDepartmentIfBlank(customerId: number, department: string) {
    const { error: stampError } = await supabase
      .from('customers')
      .update({ department })
      .eq('id', customerId)
      .is('department', null)
    if (stampError) console.warn('stampDepartmentIfBlank failed:', stampError.message)
  }

  const createCustomer = async (data: CreateCustomerData) => {
    loading.value = true
    clearError()
    try {
      const { data: created, error: createError } = await supabase
        .from('customers').insert([data]).select().single()
      if (createError) throw createError
      upsertLocal(created as CustomerType)
      toast.success('Customer created.')
      return created as CustomerType
    } catch (err) {
      handleError(err, 'Failed to create customer')
      toast.error('Failed to create customer.')
      return undefined
    } finally {
      loading.value = false
    }
  }

  const updateCustomer = async (id: number, data: UpdateCustomerData) => {
    loading.value = true
    clearError()
    try {
      const { data: updated, error: updateError } = await supabase
        .from('customers').update(data).eq('id', id).select().single()
      if (updateError) throw updateError
      upsertLocal(updated as CustomerType)
      toast.success('Customer updated.')
      return updated as CustomerType
    } catch (err) {
      handleError(err, 'Failed to update customer')
      toast.error('Failed to update customer.')
      return undefined
    } finally {
      loading.value = false
    }
  }

  /** Usage per customer (see CustomerUsage). THROWS if any read fails, so a
   *  failed check is never mistaken for "nothing uses it". */
  async function fetchCustomerUsage(ids: number[]): Promise<Map<number, CustomerUsage>> {
    const usage = new Map<number, CustomerUsage>(ids.map((id) => [id, { documents: 0, deliveryReceipts: 0, terms: 0 }]))
    const count = (rows: { customer_id: number | null }[], key: keyof CustomerUsage) => {
      for (const r of rows) {
        const u = r.customer_id == null ? undefined : usage.get(Number(r.customer_id))
        if (u) u[key] += 1
      }
    }
    const [documents, receipts, terms] = await Promise.all([
      fetchAllRowsForIds<{ customer_id: number | null }>(ids, (batch) =>
        supabase.from('transactions').select('id, customer_id').in('customer_id', batch).order('id', { ascending: true })),
      fetchAllRowsForIds<{ customer_id: number | null }>(ids, (batch) =>
        supabase.from('delivery_receipts').select('id, customer_id').in('customer_id', batch).order('id', { ascending: true })),
      fetchAllRowsForIds<{ customer_id: number | null }>(ids, (batch) =>
        supabase.from('discounts').select('id, customer_id').in('customer_id', batch).order('id', { ascending: true })),
    ])
    count(documents, 'documents')
    count(receipts, 'deliveryReceipts')
    count(terms, 'terms')
    return usage
  }

  /**
   * Every customer a rebate voucher can be linked to: In-House, Ethical, and
   * those with no home department (they trade through either).
   */
  async function fetchRebateCustomers() {
    clearError()
    try {
      rebateCustomers.value = await fetchAllRows<CustomerType>(() => supabase
        .from('customers').select('*')
        .or('department.in.(inhouse,ethical),department.is.null')
        .order('name', { ascending: true }).order('id', { ascending: true }))
      return rebateCustomers.value
    } catch (err) {
      handleError(err, 'Failed to fetch customers')
      return []
    }
  }

  /** Every NAMED customer, for finding copies that share a name. Nameless
   *  import rows are left out: they are not duplicates of anything by name. */
  async function fetchNamedCustomers(): Promise<CustomerType[]> {
    return fetchAllRows<CustomerType>(() => supabase
      .from('customers').select('*').not('name', 'is', null).neq('name', '').order('id', { ascending: true }))
  }

  /**
   * Deletes a customer that nothing depends on. One with documents is refused
   * with the reason (the database would refuse it anyway, with only a generic
   * error). Its imported terms rows go with it, and the deletion is logged.
   */
  const deleteCustomer = async (id: number) => {
    loading.value = true
    clearError()
    try {
      const usage = (await fetchCustomerUsage([id])).get(id)!
      if (usage.documents || usage.deliveryReceipts) {
        const parts = [
          usage.documents ? `${usage.documents} order(s)/sale(s)` : '',
          usage.deliveryReceipts ? `${usage.deliveryReceipts} delivery receipt(s)` : '',
        ].filter(Boolean).join(' and ')
        toast.error(`This customer has ${parts}, so it cannot be deleted. If it is a duplicate, open Duplicates and use Merge into… to move them onto the copy you keep.`, { timeout: 10000 })
        return false
      }
      const { data: customer } = await supabase.from('customers').select('name, department, address').eq('id', id).maybeSingle()

      // The customer first: if that fails, its terms must still be there.
      const { error: deleteError } = await supabase.from('customers').delete().eq('id', id)
      if (deleteError) throw deleteError
      if (usage.terms) {
        const { error: termsError } = await supabase.from('discounts').delete().eq('customer_id', id)
        if (termsError) console.warn('deleteCustomer: terms rows not removed:', termsError.message)
      }

      const { user } = await useAuthUserStore().getCurrentUser()
      const { error: logError } = await supabase.from('logs').insert({
        created_by: user?.id ?? null, action: 'customer_deleted', module: 'customers', transaction_id: null,
        description: `Deleted customer #${id} ${customer?.name ?? ''} (${customer?.department ?? 'unassigned'})${customer?.address ? ` — ${customer.address}` : ''}${usage.terms ? ` with ${usage.terms} terms row(s)` : ''}`,
      })
      if (logError) console.warn('deleteCustomer: activity log insert failed:', logError.message)

      removeLocal(id)
      toast.success('Customer deleted.')
      return true
    } catch (err) {
      handleError(err, 'Failed to delete customer')
      // The database's own reason when there is one, without repeating the fallback.
      toast.error(error.value && error.value !== 'Failed to delete customer' ? `Failed to delete customer: ${error.value}` : 'Failed to delete customer.')
      return false
    } finally {
      loading.value = false
    }
  }

  /**
   * Fold one copy of a customer into another: its orders and sales, delivery
   * receipts and stock reservations move to the copy being kept, then the
   * emptied copy is removed.
   *
   * Imported duplicates each carry an opening receivable, so none of them
   * could be deleted ("has 1 order(s)/sale(s)") and staff went round in
   * circles. Nothing in the ledger changes: entries hang off the orders, not
   * the customer — only which customer record the orders are filed under.
   *
   * The kept copy keeps its own name, address, contact and terms; a field it
   * has blank is filled from the other copy. Terms (rows and the older pricing
   * columns, as one set) move over only when the kept copy has none of its own
   * in either form (two sets would price orders twice over); the columns are
   * written in one update before the rows move, so a retry never sees half a set,
   * and a logs row records that this merge copied them, so a retry knows them
   * from the kept copy's own.
   *
   * Not atomic (JS-over-RPC convention), but ordered so a failure part-way is
   * harmless and a retry finishes it: references move first (each move leaves
   * both copies valid), and the copy is deleted last, only once nothing points
   * at it any more.
   */
  async function mergeCustomer(fromId: number, intoId: number): Promise<{ success: boolean; moved?: Record<string, number>; error?: string }> {
    if (fromId === intoId) return { success: false, error: 'Pick a different copy to keep.' }
    const blank = (v: unknown) => v == null || (typeof v === 'string' && v.trim() === '')
    // The customer columns orders fall back to when a customer has no terms rows.
    const pricingColumns = ['markup_percent', 'discount_rate', 'rebate_rate', 'rebate_ratio_distribution']
    loading.value = true
    clearError()
    try {
      const [{ data: from, error: fromError }, { data: into, error: intoError }] = await Promise.all([
        supabase.from('customers').select('*').eq('id', fromId).maybeSingle(),
        supabase.from('customers').select('*').eq('id', intoId).maybeSingle(),
      ])
      if (fromError || intoError) throw fromError ?? intoError
      if (!from || !into) return { success: false, error: 'One of the two customers no longer exists. Refresh and try again.' }

      const moved: Record<string, number> = {}
      for (const table of ['transactions', 'delivery_receipts', 'reserved_products'] as const) {
        const { data, error: moveError } = await supabase
          .from(table).update({ customer_id: intoId }).eq('customer_id', fromId).select('id')
        if (moveError) {
          return { success: false, error: `Moving its ${table.replace('_', ' ')} failed (${moveError.message}). Nothing was deleted — run the merge again to finish.` }
        }
        moved[table] = data?.length ?? 0
      }

      // Terms are ONE set: the discounts rows plus the older pricing columns
      // (orders price from those columns when a customer has no rows). The
      // kept copy keeps its own set if it has one; otherwise the other copy's
      // whole set moves over. Columns are written first, all in ONE update, and
      // the rows move after — so a run that fails part-way leaves either none
      // of the set copied or all of its columns, never half (a half-copied set
      // used to read as the kept copy's own terms on the retry, which then
      // skipped the rest and deleted the copy holding it).
      const fromRow = from as Record<string, unknown>
      const intoRow = into as Record<string, unknown>
      const sameValue = (a: unknown, b: unknown) => (blank(a) ? blank(b) : !blank(b) && String(a) === String(b))
      // Whether an earlier run of THIS merge already copied the columns is
      // recorded, not guessed: a logs row is written right after the copy, and
      // the copy is undone if that row cannot be written. Matching values alone
      // prove nothing — the kept copy can simply carry the same figures.
      const provenance = `Copied pricing from customer #${fromId} into #${intoId}:`
      const { data: priorCopy, error: priorCopyError } = await supabase
        .from('logs').select('id')
        .eq('module', 'customers').eq('action', 'customer_merge_pricing')
        .like('description', `${provenance}%`)
        .limit(1)
      if (priorCopyError) throw priorCopyError
      const columnsCopiedBefore = !!priorCopy?.length
      // Pricing columns are the kept copy's own unless this merge put them there.
      const keptOwnColumns = !columnsCopiedBefore && pricingColumns.some((key) => !blank(intoRow[key]))
      const { data: keptTerms, error: termsReadError } = await supabase
        .from('discounts').select('id').eq('customer_id', intoId).limit(1)
      if (termsReadError) throw termsReadError
      // Rows on the kept copy are its own, or ones an earlier run moved — that
      // run had already written the columns, so either way nothing is left to copy.
      const keptHasTerms = !!keptTerms?.length || keptOwnColumns

      const fromHasColumns = pricingColumns.some((key) => !blank(fromRow[key]))
      if (!keptHasTerms && !columnsCopiedBefore && fromHasColumns) {
        const pricing = Object.fromEntries(pricingColumns.filter((key) => !blank(fromRow[key])).map((key) => [key, fromRow[key]]))
        // Only if the kept copy's pricing is still what was read: terms someone
        // saved on it meanwhile are never overwritten.
        let write = supabase.from('customers').update(pricing).eq('id', intoId)
        for (const key of pricingColumns) {
          write = intoRow[key] == null ? write.is(key, null) : write.eq(key, intoRow[key] as string)
        }
        const { data: wrote, error: pricingError } = await write.select('id')
        if (pricingError) return { success: false, error: `Copying its pricing failed (${pricingError.message}). Its orders were moved; the copy was not deleted — run the merge again to finish.` }
        if (!wrote?.length) return { success: false, error: 'The kept copy\'s terms changed while merging. Nothing was deleted — check its terms and run the merge again.' }

        const { user: copier } = await useAuthUserStore().getCurrentUser()
        const { error: provenanceError } = await supabase.from('logs').insert({
          created_by: copier?.id ?? null, action: 'customer_merge_pricing', module: 'customers', transaction_id: null,
          description: `${provenance} ${Object.entries(pricing).map(([key, value]) => `${key}=${String(value)}`).join(', ')}`,
        })
        if (provenanceError) {
          // Without the record a retry would read the copied figures as the kept
          // copy's own and drop the other copy's terms rows — so take them back
          // off (only if still exactly what was written).
          const restore = Object.fromEntries(pricingColumns.map((key) => [key, intoRow[key] ?? null]))
          let undo = supabase.from('customers').update(restore).eq('id', intoId)
          for (const key of pricingColumns) {
            const value = key in pricing ? pricing[key] : intoRow[key]
            undo = value == null ? undo.is(key, null) : undo.eq(key, value as string)
          }
          const { data: undone, error: undoError } = await undo.select('id')
          return {
            success: false,
            error: undoError || !undone?.length
              ? `Its pricing was copied but the record of that could not be saved (${provenanceError.message}). Check the kept copy's markup, discount and rebate before merging again.`
              : `Copying its pricing could not be recorded (${provenanceError.message}). Nothing was deleted — run the merge again.`,
          }
        }
      }

      const { error: termsError } = keptHasTerms
        ? await supabase.from('discounts').delete().eq('customer_id', fromId)
        : await supabase.from('discounts').update({ customer_id: intoId }).eq('customer_id', fromId)
      if (termsError) return { success: false, error: `Its terms could not be moved (${termsError.message}). Nothing was deleted — run the merge again to finish.` }

      // The cached terms on screen (Duplicates, order forms) follow the move.
      await useDiscountsDataStore().refreshCustomerProfiles([intoId, fromId])

      // Blank fields on the kept copy, filled from the other one. Each field is
      // written only if it is STILL blank (null, or '' as read), so a value
      // someone saved on the kept copy meanwhile is never overwritten. A failed
      // fill stops the merge before the other copy — the only place those
      // details live — is deleted; running it again finishes the job.
      const filled: string[] = []
      for (const [key, value] of Object.entries(from as Record<string, unknown>)) {
        if (['id', 'name', 'created_at', 'updated_at'].includes(key)) continue
        // Pricing was settled above as one set with the terms rows: when the
        // kept copy keeps its own terms, none of the other copy's pricing may
        // leak in one column at a time.
        if (pricingColumns.includes(key)) continue
        const kept = (into as Record<string, unknown>)[key]
        if (!blank(kept) || blank(value)) continue
        let write = supabase.from('customers').update({ [key]: value }).eq('id', intoId)
        write = kept == null ? write.is(key, null) : write.eq(key, kept as string)
        const { data: wrote, error: fillError } = await write.select('id')
        if (fillError) {
          return { success: false, error: `Copying its ${key.replace(/_/g, ' ')} failed (${fillError.message}). Its orders were moved; the copy was not deleted — run the merge again to finish.` }
        }
        if (wrote?.length) filled.push(key)
      }

      // Only once nothing points at it.
      const usage = (await fetchCustomerUsage([fromId])).get(fromId)!
      if (usage.documents || usage.deliveryReceipts) {
        return { success: false, error: 'Something was still filed under the old copy, so it was not removed. Run the merge again.' }
      }
      const { error: deleteError } = await supabase.from('customers').delete().eq('id', fromId)
      if (deleteError) throw deleteError

      const { user } = await useAuthUserStore().getCurrentUser()
      const { error: logError } = await supabase.from('logs').insert({
        created_by: user?.id ?? null, action: 'customer_merged', module: 'customers', transaction_id: null,
        description: `Merged customer #${fromId} ${from.name ?? ''} into #${intoId}: ${moved.transactions} order(s)/sale(s), `
          + `${moved.delivery_receipts} DR(s), ${moved.reserved_products} reservation(s) moved`
          + `${filled.length ? `; filled ${filled.join(', ')}` : ''}`,
      })
      if (logError) console.warn('mergeCustomer: activity log insert failed:', logError.message)

      removeLocal(fromId)
      return { success: true, moved }
    } catch (err) {
      handleError(err, 'Failed to merge customers')
      return { success: false, error: getErrorMessage(err) || 'Failed to merge customers.' }
    } finally {
      loading.value = false
    }
  }

  const resetStore = () => {
    customers.value = []
    currentCustomer.value = undefined
    loading.value = false
    error.value = ''
  }

  return {
    customers, searchResults, rebateCustomers, currentCustomer, loading, error,
    isLoading, hasError,
    pagedCustomers, pagedTotalCount, pagedLoading,
    fetchCustomers, searchCustomers, customerIdsNamed, fetchCustomerAreas, stampDepartmentIfBlank, fetchCustomersRPC,
    createCustomer, updateCustomer, deleteCustomer, mergeCustomer, fetchCustomerUsage, fetchNamedCustomers, fetchRebateCustomers,
    startRealtime, stopRealtime, clearError, resetStore,
  }
})
