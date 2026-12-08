<script setup lang="ts">
import { ref, reactive, computed, onMounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useTheme } from 'vuetify'
import { createDynamicThemeConfigFromExternal } from '@/themes/index'
import { useToast } from 'vue-toastification'
import { supabase } from '@/lib/supabase'
import {
  requiredValidator,
  passwordValidator,
  confirmedValidator,
  getErrorMessage,
} from '@/lib/validator'

// Composables
const router = useRouter()
const route = useRoute()
const theme = useTheme()
const toast = useToast()

// Reactive state
const themeLoading = ref(true)
const themeError = ref<string | null>(null)
const loading = ref(false)
const sessionReady = ref(false)
const sessionError = ref<string | null>(null)

// Form refs and reactive data
const formRef = ref()
const formValid = ref(false)
const showPassword = ref(false)
const showConfirmPassword = ref(false)

const resetForm = reactive({
  password: '',
  confirmPassword: '',
})

const errors = reactive({
  password: '',
  confirmPassword: '',
})

// Computed
const isLoading = computed(() => loading.value || themeLoading.value)

// Methods
const clearErrors = () => {
  errors.password = ''
  errors.confirmPassword = ''
}

// Load dynamic theme configuration (matches other pages)
const loadDynamicTheme = async () => {
  try {
    themeLoading.value = true
    themeError.value = null

    const themeConfig = await createDynamicThemeConfigFromExternal()

    theme.themes.value.light = themeConfig.themes.light
    theme.themes.value.dark = themeConfig.themes.dark
  } catch (error) {
    themeError.value = error instanceof Error ? error.message : 'Failed to load theme'
  } finally {
    themeLoading.value = false
  }
}

// Establish the Supabase session from the reset link query params
const setSessionFromUrl = async () => {
  const accessToken = route.query.access_token as string | undefined
  const refreshToken = route.query.refresh_token as string | undefined
  const type = route.query.type as string | undefined

  if (!accessToken || !refreshToken || type !== 'recovery') {
    sessionError.value =
      'Invalid or expired password reset link. Please request a new password reset.'
    return
  }

  const { error } = await supabase.auth.setSession({
    access_token: accessToken,
    refresh_token: refreshToken,
  })

  if (error) {
    sessionError.value = error.message || 'Failed to establish reset session'
    return
  }

  sessionReady.value = true
}

const handleReset = async () => {
  if (!formValid.value) {
    toast.error('Please fill in all required fields correctly')
    return
  }

  if (resetForm.password !== resetForm.confirmPassword) {
    toast.error('Passwords do not match')
    return
  }

  loading.value = true
  clearErrors()

  try {
    const { error } = await supabase.auth.updateUser({
      password: resetForm.password,
    })

    if (error) {
      const errorMessage = getErrorMessage(error)
      toast.error(errorMessage || 'Failed to reset password')
      errors.password = errorMessage
      return
    }

    toast.success('Password reset successfully! You can now sign in with your new password.')
    router.push('/auth')
  } catch (error: any) {
    toast.error(error.message || 'An unexpected error occurred')
  } finally {
    loading.value = false
  }
}

// Lifecycle
onMounted(async () => {
  await loadDynamicTheme()
  await setSessionFromUrl()
})
</script>

<template>
<!-- Theme Loading State -->
<v-overlay v-if="themeLoading" class="d-flex align-center justify-center">
  <v-progress-circular indeterminate size="64" color="primary" />
  <div class="text-h6 ml-4">Loading theme...</div>
</v-overlay>

<!-- Theme Error State -->
<v-alert
  v-if="themeError && !themeLoading"
  type="error"
  class="ma-4"
  closable
  @click:close="themeError = null"
>
  <v-alert-title>Theme Loading Error</v-alert-title>
  {{ themeError }}
</v-alert>

<!-- Main Content -->
<v-container v-if="!themeLoading" fluid class="fill-height">
  <v-row align="center" justify="center" class="fill-height">
    <v-col cols="12" sm="8" md="6" lg="4">
      <v-container class="mx-auto text-center" elevation="8" rounded="lg">
        <!-- Session error state (invalid/expired link) -->
        <v-card-text v-if="sessionError" class="py-8">
          <v-icon size="80" color="error" class="mb-4">mdi-alert-outline</v-icon>

          <div class="text-h4 font-weight-light text-error mb-4">Password Reset</div>

          <div class="text-body-1 text-medium-emphasis mb-6">{{ sessionError }}</div>

          <v-btn
            variant="outlined"
            color="error"
            size="large"
            prepend-icon="mdi-login"
            @click="router.push('/auth')"
          >
            Back to Sign In
          </v-btn>
        </v-card-text>

        <!-- Session loading state -->
        <v-card-text v-else-if="!sessionReady" class="py-8">
          <v-progress-circular indeterminate size="48" class="mb-4" />
          <div class="text-body-1 mb-6">Setting up your password reset session...</div>
        </v-card-text>

        <!-- Reset password form -->
        <v-card-text v-else class="py-8">
          <v-icon size="80" color="primary" class="mb-4">mdi-key-change</v-icon>

          <div class="text-h5 font-weight-bold mb-2">Reset Your Password</div>

          <div class="text-body-1 text-medium-emphasis mb-6">
            Enter a new password for your account.
          </div>

          <v-form ref="formRef" v-model="formValid" @submit.prevent="handleReset">
            <v-container class="pa-0">
              <v-row no-gutters>
                <v-col cols="12">
                  <v-text-field
                    v-model="resetForm.password"
                    label="New Password"
                    :type="showPassword ? 'text' : 'password'"
                    variant="outlined"
                    density="comfortable"
                    :rules="[requiredValidator, passwordValidator]"
                    :error-messages="errors.password"
                    prepend-inner-icon="mdi-lock"
                    :append-inner-icon="showPassword ? 'mdi-eye' : 'mdi-eye-off'"
                    @click:append-inner="showPassword = !showPassword"
                    class="mb-4"
                  />
                </v-col>
              </v-row>

              <v-row no-gutters>
                <v-col cols="12">
                  <v-text-field
                    v-model="resetForm.confirmPassword"
                    label="Confirm New Password"
                    :type="showConfirmPassword ? 'text' : 'password'"
                    variant="outlined"
                    density="comfortable"
                    :rules="[requiredValidator, (v) => confirmedValidator(v, resetForm.password)]"
                    :error-messages="errors.confirmPassword"
                    prepend-inner-icon="mdi-lock-check"
                    :append-inner-icon="showConfirmPassword ? 'mdi-eye' : 'mdi-eye-off'"
                    @click:append-inner="showConfirmPassword = !showConfirmPassword"
                    class="mb-6"
                  />
                </v-col>
              </v-row>

              <v-row no-gutters>
                <v-col cols="12">
                  <v-btn
                    type="submit"
                    color="on-primary"
                    variant="elevated"
                    size="large"
                    block
                    :loading="isLoading"
                    :disabled="!formValid || isLoading"
                    class="mb-4"
                  >
                    Reset Password
                  </v-btn>
                </v-col>
              </v-row>

              <v-row no-gutters>
                <v-col cols="12" class="text-center">
                  <span class="text-body-2 text-medium-emphasis"> Remember your password? </span>
                  <v-btn
                    variant="text"
                    size="small"
                    class="ml-1"
                    @click="router.push('/auth')"
                  >
                    Sign In
                  </v-btn>
                </v-col>
              </v-row>
            </v-container>
          </v-form>
        </v-card-text>
      </v-container>
    </v-col>
  </v-row>
</v-container>
</template>