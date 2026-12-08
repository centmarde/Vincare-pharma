<template>
  <div class="d-flex justify-center pt-6">
    <v-card color="white" class="pa-4" rounded="lg" elevation="2">
      <v-img src="/vincare.png" alt="Vincare" width="140" height="140" contain />
    </v-card>
  </div>

  <v-card-title class="text-h5 text-center py-6"> Sign In </v-card-title>

  <v-card-text class="px-6 pb-6">
    <v-form ref="formRef" v-model="formValid" @submit.prevent="handleLogin">
      <v-container class="pa-0">
        <v-row no-gutters>
          <v-col cols="12">
            <v-text-field
              v-model="loginForm.email"
              label="Email"
              type="email"
              variant="outlined"
              density="comfortable"
              :rules="[requiredValidator, emailValidator]"
              :error-messages="errors.email"
              prepend-inner-icon="mdi-email"
              class="mb-4"
            />
          </v-col>
        </v-row>

        <v-row no-gutters>
          <v-col cols="12">
            <v-text-field
              v-model="loginForm.password"
              :label="passwordLabel"
              :type="showPassword ? 'text' : 'password'"
              variant="outlined"
              density="comfortable"
              :rules="[requiredValidator]"
              :error-messages="errors.password"
              prepend-inner-icon="mdi-lock"
              :append-inner-icon="showPassword ? 'mdi-eye' : 'mdi-eye-off'"
              @click:append-inner="showPassword = !showPassword"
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
              Sign In
            </v-btn>
          </v-col>
        </v-row>

        <v-row no-gutters>
          <v-col cols="12" class="text-center">
            <v-btn
              variant="text"
              color="light"
              size="small"
              class="mb-6"
              @click="openForgotPasswordDialog"
            >
              Forgot your password?
            </v-btn>
          </v-col>
        </v-row>

        <v-row no-gutters>
          <v-col cols="12" class="text-center">
            <span class="text-body-2 text-medium-emphasis"> Don't have an account? </span>
            <v-btn variant="text" size="small" class="ml-1" @click="$emit('switch-to-register')">
              Sign Up
            </v-btn>
          </v-col>
        </v-row>
      </v-container>
    </v-form>

    <!-- Forgot Password Dialog -->
    <v-dialog v-model="forgotPasswordDialog" max-width="400">
      <v-card rounded="lg">
        <v-card-title class="text-h6 font-weight-bold">Reset Password</v-card-title>
        <v-card-text class="pa-4">
          <p class="text-body-2 mb-6">Enter your email address and we will send you a link to reset your password.</p>
          <v-form ref="forgotFormRef" v-model="forgotFormValid">
            <v-container class="pa-0">
              <v-text-field
                v-model="forgotPasswordForm.email"
                label="Email"
                type="email"
                variant="outlined"
                density="comfortable"
                :rules="[requiredValidator, emailValidator]"
                :error-messages="forgotPasswordErrors.email"
                prepend-inner-icon="mdi-email"
                class="mb-6"
                autofocus
              />
            </v-container>
          </v-form>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" color="light" size="small" @click="closeForgotPasswordDialog">
            Cancel
          </v-btn>
          <v-btn
            variant="elevated"
            color="on-primary"
            size="small"
            :loading="forgotPasswordLoading"
            :disabled="!forgotFormValid || forgotPasswordLoading"
            @click="handleForgotPassword"
          >
            Send Reset Link
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-card-text>
</template>

<script setup lang="ts">
import { ref, reactive, computed } from 'vue'
import { requiredValidator, emailValidator, getErrorMessage } from '@/lib/validator'
import { useAuthUserStore } from '@/stores/authUser'
import { useToast } from 'vue-toastification'
import { useRouter } from 'vue-router'

// Emits
defineEmits<{
  'switch-to-register': []
}>()

// Composables
const authStore = useAuthUserStore()
const toast = useToast()
const router = useRouter()

// Navigate to the account home page after successful login. Any unread
// "What's New" version logs are handled (dialog) on that page.
const goHome = () => {
  router.push('/account/home')
}

// Form refs and reactive data
const formRef = ref()
const formValid = ref(false)
const loading = ref(false)
const showPassword = ref(false)

// Forgot password
const forgotPasswordDialog = ref(false)
const forgotPasswordLoading = ref(false)
const forgotFormRef = ref()
const forgotFormValid = ref(false)
const forgotPasswordForm = reactive({
  email: '',
})
const forgotPasswordErrors = reactive({
  email: '',
})

// Form data
const loginForm = reactive({
  email: '',
  password: '',
})

// Error handling
const errors = reactive({
  email: '',
  password: '',
})

// Computed
const isLoading = computed(() => loading.value || authStore.loading)
const passwordLabel = 'Password'

// Methods
const clearErrors = () => {
  errors.email = ''
  errors.password = ''
}

const handleLogin = async () => {
  if (!formValid.value) {
    toast.error('Please fill in all required fields correctly')
    return
  }

  // Normalize email to avoid case-sensitive login issues
  const normalizedEmail = loginForm.email.trim().toLowerCase()

  loading.value = true
  clearErrors()

  try {
    const result = await authStore.signIn(normalizedEmail, loginForm.password)

    if (result.error) {
      const errorMessage = getErrorMessage(result.error)
      toast.error(errorMessage || 'Login failed')

      // Handle specific error types
      if (errorMessage.toLowerCase().includes('email')) {
        errors.email = errorMessage
      } else if (errorMessage.toLowerCase().includes('password')) {
        errors.password = errorMessage
      }
    } else {
      toast.success('Login successful!')
      resetForm()

      // Land on /account/home first; the "What's New" dialog (if any unread
      // version logs exist) is handled there.
      goHome()
    }
  } catch (error: any) {
    toast.error(error.message || 'An unexpected error occurred')
  } finally {
    loading.value = false
  }
}

// Forgot password methods
const openForgotPasswordDialog = () => {
  forgotPasswordForm.email = ''
  forgotPasswordErrors.email = ''
  forgotFormRef.value?.resetValidation()
  forgotPasswordDialog.value = true
}

const closeForgotPasswordDialog = () => {
  forgotPasswordDialog.value = false
}

const clearForgotPasswordErrors = () => {
  forgotPasswordErrors.email = ''
}

const handleForgotPassword = async () => {
  if (!forgotFormValid.value) {
    toast.error('Please enter a valid email address')
    return
  }

  // Normalize email to avoid case-sensitive reset issues
  const normalizedEmail = forgotPasswordForm.email.trim().toLowerCase()

  forgotPasswordLoading.value = true
  clearForgotPasswordErrors()

  try {
    const result = await authStore.resetPassword(normalizedEmail)

    if (result.error) {
      const errorMessage = getErrorMessage(result.error)
      toast.error(errorMessage || 'Failed to send reset link')
      forgotPasswordErrors.email = errorMessage
    } else {
      toast.success('Password reset link sent! Please check your email.')
      closeForgotPasswordDialog()
    }
  } catch (error: any) {
    toast.error(error.message || 'An unexpected error occurred')
  } finally {
    forgotPasswordLoading.value = false
  }
}

// Reset form
const resetForm = () => {
  loginForm.email = ''
  loginForm.password = ''
  clearErrors()
  formRef.value?.resetValidation()
}

// Expose methods for parent component
defineExpose({
  resetForm,
})
</script>
