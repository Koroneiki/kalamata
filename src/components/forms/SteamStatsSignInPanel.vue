<script setup lang="ts">
import { useMutation, useQuery, useQueryCache } from '@pinia/colada'
import { useIntervalFn } from '@vueuse/core'
import { computed, ref, watch } from 'vue'
import {
  cancelSteamStatsSignIn,
  getSteamStatsSignIn,
  signOutSteamStats,
  startSteamStatsSignIn,
  submitSteamStatsGuardCode,
} from '@/api/steam-settings'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { SteamStatsSignIn } from '@/types/steam-stats'

const accountName = ref('')
const password = ref('')
const code = ref('')
const signInKey = ['steam-stats-sign-in'] as const
const queryCache = useQueryCache()
const {
  data: signIn,
  error: signInError,
  refetch: refreshSignIn,
} = useQuery({
  key: signInKey,
  query: async () => {
    const next = await getSteamStatsSignIn()
    const previous = queryCache.getQueryData<SteamStatsSignIn>(signInKey)
    // Polls with identical status should not update the form.
    return previous && JSON.stringify(previous) === JSON.stringify(next)
      ? previous
      : next
  },
  staleTime: 0,
})
const phase = computed(() => signIn.value?.status)
const guard = computed(() =>
  signIn.value?.status === 'guard' ? signIn.value : undefined,
)
const changing = computed(
  () =>
    phase.value === 'starting' ||
    phase.value === 'guard' ||
    phase.value === 'saving',
)
// Steam mobile approval can finish without any further interaction in Kalamata.
const poll = useIntervalFn(() => void refreshSignIn(), 1000, {
  immediate: false,
})
watch(changing, (active) => (active ? poll.resume() : poll.pause()), {
  immediate: true,
})

const actions = {
  start: () => {
    const credentials = {
      accountName: accountName.value,
      password: password.value,
    }
    password.value = ''
    return startSteamStatsSignIn(credentials)
  },
  code: () => {
    const value = code.value
    code.value = ''
    return submitSteamStatsGuardCode(value)
  },
  cancel: () => {
    code.value = ''
    return cancelSteamStatsSignIn()
  },
  signOut: signOutSteamStats,
}
const {
  mutate: changeSignIn,
  error: actionError,
  isLoading: changingSignIn,
} = useMutation({
  // Keep the password and Steam Guard code out of the mutation cache.
  mutation: (action: keyof typeof actions) => actions[action](),
  onSettled: async () => {
    await refreshSignIn()
  },
})
const signInMessage = computed(() => {
  const status = signIn.value
  const statusError = status && 'error' in status ? status.error : null
  const requestErrors = [signInError.value, actionError.value].map(
    (error) => error?.message,
  )
  return [...requestErrors, statusError].find(Boolean)
})
</script>

<template>
  <section class="border-border bg-card mt-6 overflow-hidden rounded-xl border">
    <div class="p-4 sm:p-5">
      <h2 class="text-sm font-medium">Steam sign-in</h2>
      <p class="text-muted-foreground mt-1 text-sm">
        Sign in once to fetch typed stats, achievement progress, and translated
        achievement text. Public metadata is available without signing in.
      </p>
    </div>
    <div class="border-border border-t p-4 sm:p-5">
      <form
        v-if="signIn?.status === 'signed-out' || signIn?.status === 'expired'"
        class="space-y-3"
        autocomplete="off"
        @submit.prevent="changeSignIn('start')"
      >
        <div class="grid gap-3 sm:grid-cols-2">
          <div class="space-y-1.5">
            <Label for="steam-stats-account">Steam account name</Label>
            <Input
              id="steam-stats-account"
              v-model="accountName"
              required
              autocapitalize="off"
            />
          </div>
          <div class="space-y-1.5">
            <Label for="steam-stats-password">Steam password</Label>
            <Input
              id="steam-stats-password"
              v-model="password"
              type="password"
              required
            />
          </div>
        </div>
        <Button type="submit" variant="outline" :disabled="changingSignIn"
          >Sign in to Steam</Button
        >
        <Button
          v-if="signIn.status === 'expired'"
          type="button"
          variant="ghost"
          :disabled="changingSignIn"
          @click="changeSignIn('signOut')"
        >
          Clear saved sign-in
        </Button>
      </form>

      <div
        v-else-if="signIn?.status === 'signed-in'"
        class="flex flex-wrap items-center justify-between gap-2"
      >
        <p class="min-w-0 text-sm wrap-break-word">
          Saved Steam sign-in: <strong>{{ signIn.accountName }}</strong>
        </p>
        <Button
          variant="outline"
          :disabled="changingSignIn"
          @click="changeSignIn('signOut')"
        >
          Sign out
        </Button>
      </div>

      <template v-else-if="changing">
        <p v-if="guard?.approval" class="text-sm" role="status">
          {{
            guard.approval === 'app'
              ? 'Approve the sign-in in the Steam mobile app. Kalamata will continue automatically.'
              : 'Approve the sign-in in the email from Steam. Kalamata will continue automatically.'
          }}
        </p>
        <form
          v-if="guard?.code"
          class="mt-3 space-y-2"
          @submit.prevent="changeSignIn('code')"
        >
          <Label for="steam-stats-code">
            {{
              guard.code === 'email'
                ? 'Steam Guard code from email'
                : 'Steam Guard code from the app'
            }}
          </Label>
          <div class="flex flex-wrap gap-2">
            <Input
              id="steam-stats-code"
              v-model="code"
              class="max-w-40"
              autocomplete="one-time-code"
              required
            />
            <Button type="submit" variant="outline" :disabled="changingSignIn"
              >Submit code</Button
            >
          </div>
        </form>
        <p v-else-if="!guard?.approval" class="text-sm" role="status">
          {{
            signIn?.status === 'saving'
              ? 'Saving Steam sign-in…'
              : 'Waiting for Steam…'
          }}
        </p>
        <Button
          v-if="phase !== 'saving'"
          class="mt-3"
          variant="ghost"
          :disabled="changingSignIn"
          @click="changeSignIn('cancel')"
        >
          Cancel sign-in
        </Button>
      </template>

      <Button v-else-if="signInError" variant="outline" @click="refreshSignIn()"
        >Try again</Button
      >
      <p v-else class="text-muted-foreground text-sm" role="status">
        Checking Steam sign-in…
      </p>
      <p
        v-if="signInMessage"
        class="text-destructive mt-3 text-sm"
        role="alert"
      >
        {{ signInMessage }}
      </p>
    </div>
  </section>
</template>
