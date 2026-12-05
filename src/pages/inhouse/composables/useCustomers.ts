import { ref, computed, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useToast } from 'vue-toastification'
import { normalizeCustomerCategory, useCustomersDataStore } from '@/stores/customersData'
import { useDiscountsDataStore } from '@/stores/discountsData'
import type { CustomerType, CreateCustomerData } from '@/stores/customersData'
import { useCustomerDelete } from '@/composables/useCustomerDelete'
import { useCustomerTerms } from '@/composables/useCustomerTerms'

export const headers = [
  {title: 'Customer',key: 'name',sortable: true,align: 'start' as const,},
  {title: 'Type',key: 'agency_type',sortable: true,align: 'center' as const,},
  {title: 'Contact',key: 'contact_person',sortable: false,align: 'start' as const,},
  {title: 'Contact No.',key: 'contact_no',sortable: false,align: 'center' as const,},
  {title: 'Area',key: 'area',sortable: false,align: 'center' as const,},
  {title: 'Payment Terms',key: 'term_days',sortable: false,align: 'center' as const,},
  {title: 'TIN',key: 'tin_number',sortable: false,align: 'center' as const,},
  {title: 'VAT',key: 'is_vat_registered',sortable: false,align: 'center' as const,},
  {title: 'Structure',key: 'business_structure',sortable: false,align: 'center' as const,},
  {title: 'SEC/DTI #',key: 'reg_no',sortable: false,align: 'center' as const,width: 100,},
  {title: 'Agreed Rates',key: 'rates',sortable: false,align: 'center' as const,},
  {title: 'Active',key: 'is_active',sortable: false,align: 'center' as const,},
  {title: 'Channel',key: 'department',sortable: true,align: 'center' as const,},
  {title: '',key: 'actions',sortable: false,align: 'end' as const,},
] as const

export const agencyTypes = [
  {title: 'Government',value: 'government',},
  {title: 'LGU',value: 'lgu',},
  {title: 'Private',value: 'private',},
]

export const businessStructures = [
  {title: 'Corporation',value: 'corporation',},
  {title: 'Partnership',value: 'partnership',},
  {title: 'Sole Proprietorship',value: 'sole_proprietorship',},
  {title: 'Other (govt. agency, cooperative, etc.)',value: 'other',},
]

const PAGE_SIZE = 10

const emptyForm = (): CreateCustomerData => ({
  name: '',
  agency_type: 'government',
  contact_person: '',
  contact_no: '',
  email: '',
  address: '',
  is_active: true,

  is_vat_registered: false,
  tin_number: '',

  business_structure: 'other',
  sec_registration_no: '',
  dti_registration_no: '',

  area: '',
  term_days: null,
  category: null,

  owner_name: null,
  owner_contact_no: null,
  purchaser_name: null,
  purchaser_contact_no: null,
  scheme: [],
  target_sales: null,
  product_sales_list: null,
  markup_percent: null,
  discount_rate: null,
  rebate_rate: null,
  rebate_ratio_distribution: null,
  rebate_payment_mode: null,
  rebate_payment_account_no: null,
})

export function useCustomers() {
  const store = useCustomersDataStore()
  const discountsStore = useDiscountsDataStore()

  const { pagedCustomers, pagedTotalCount, pagedLoading } = storeToRefs(store)

  const toast = useToast()

  const searchInput = ref('')
  const search = ref('')
  const page = ref(1)

  const showForm = ref(false)
  const editingId = ref<number | null>(null)
  const form = ref<CreateCustomerData>(emptyForm())
  // Markup, discount and each person's rebate / ads share — saved to the rows
  // orders price from, after the customer itself.
  const customerTerms = useCustomerTerms()

  const showAll = ref(false)

  const rules = {
    required: (v: unknown) => (!!v && String(v).trim() !== '') || 'Required',

    requiredIfSec: (v: unknown) =>
      (form.value.business_structure !== 'corporation' &&
        form.value.business_structure !== 'partnership') ||
      (!!v && String(v).trim() !== '') ||
      'SEC Registration No. is required for this business structure',

    requiredIfDti: (v: unknown) =>
      form.value.business_structure !== 'sole_proprietorship' ||
      (!!v && String(v).trim() !== '') ||
      'DTI Registration No. is required for this business structure',
  }

  async function reload() {
    await store.fetchCustomersRPC({
      department: showAll.value ? null : 'inhouse',
      includeUnassigned: !showAll.value,
      search: search.value.trim() || null,
      page: page.value,
      pageSize: PAGE_SIZE,
    })
  }

  function applySearch() {
    search.value = searchInput.value.trim()
    page.value = 1

    void reload()
  }

  function clearSearch() {
    searchInput.value = ''
    search.value = ''
    page.value = 1

    void reload()
  }

  watch(search, (value) => {
    if (searchInput.value !== value) {
      searchInput.value = value
    }
  })

  watch(showAll, () => {
    page.value = 1
    void reload()
  })

  watch(page, (newPage, oldPage) => {
    if (newPage === oldPage) {
      return
    }

    void reload()
  })

  const filtered = computed(() => pagedCustomers.value)

  function openCreate() {
    editingId.value = null
    form.value = emptyForm()
    void customerTerms.load(null)
    showForm.value = true
  }

  function openEdit(customer: CustomerType) {
    editingId.value = customer.id

    form.value = {
      name: customer.name,
      agency_type: customer.agency_type,
      contact_person: customer.contact_person,
      contact_no: customer.contact_no,
      email: customer.email,
      address: customer.address,
      is_active: customer.is_active,

      is_vat_registered: customer.is_vat_registered,
      tin_number: customer.tin_number,

      business_structure: customer.business_structure,
      sec_registration_no: customer.sec_registration_no,
      dti_registration_no: customer.dti_registration_no,

      area: customer.area,
      term_days: customer.term_days,
      category: customer.category,

      owner_name: customer.owner_name,
      owner_contact_no: customer.owner_contact_no,
      purchaser_name: customer.purchaser_name,
      purchaser_contact_no: customer.purchaser_contact_no,
      scheme: customer.scheme,
      target_sales: customer.target_sales,
      product_sales_list: customer.product_sales_list,
      markup_percent: customer.markup_percent,
      discount_rate: customer.discount_rate,
      rebate_rate: customer.rebate_rate,
      rebate_ratio_distribution: customer.rebate_ratio_distribution,
      rebate_payment_mode: customer.rebate_payment_mode,
      rebate_payment_account_no: customer.rebate_payment_account_no,
      // Undefined when it was never loaded, so it is not sent (schema 20261111).
      product_preference: customer.product_preference,
    }

    void customerTerms.load(customer)
    showForm.value = true
  }

  function cancelForm() {
    showForm.value = false
    editingId.value = null
    form.value = emptyForm()
  }

  async function submit(): Promise<boolean> {
    if (!form.value.name?.trim()) {
      return false
    }
    if (customerTerms.blocker.value) {
      toast.warning(customerTerms.blocker.value)
      return false
    }

    const category = normalizeCustomerCategory(form.value.category)
    const payload = editingId.value
      ? { ...form.value, category, ...customerTerms.customerColumns() }
      : {
          ...form.value,
          category,
          ...customerTerms.customerColumns(),
          department: 'inhouse',
        }

    const result = editingId.value
      ? await store.updateCustomer(editingId.value, payload)
      : await store.createCustomer(payload)

    if (!result) {
      return false
    }
    await customerTerms.saveFor(result)

    toast.success(editingId.value ? 'Customer updated.' : 'Customer created.')

    cancelForm()

    await reload()

    return true
  }

  // Confirms first, saying what the customer is and what goes with it; a
  // customer with orders is refused with the reason.
  const { confirmAndDelete } = useCustomerDelete()
  async function remove(customer: CustomerType) {
    if (await confirmAndDelete(customer)) await reload()
  }

  // Customers sharing a name, side by side (CustomerDuplicatesDialog).
  const showDuplicates = ref(false)
  function openDuplicates() { showDuplicates.value = true }

  function profileFor(customerId: number | null | undefined) {
    return discountsStore.profileFor(customerId)
  }

  async function init() {
    await Promise.all([reload(), discountsStore.ensureProfilesLoaded()])
  }

  return {
    customers: pagedCustomers,
    totalCount: pagedTotalCount,
    loading: pagedLoading,
    page,
    pageSize: PAGE_SIZE,
    filtered,
    reload,
    searchInput,
    search,
    applySearch,
    clearSearch,
    showAll,
    profileFor,
    showForm,
    editingId,
    form,
    terms: customerTerms.terms,
    termsBlocker: customerTerms.blocker,
    termsLoading: customerTerms.loading,
    termsLoadFailed: customerTerms.loadFailed,
    rules,
    headers,
    openCreate,
    openEdit,
    cancelForm,
    submit,
    remove,
    showDuplicates,
    openDuplicates,
    init,
  }
}