<script setup lang="ts">
import { computed } from 'vue'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import type { useBuildHistory } from '@/composables/use-build-history'
import { openExternalUrl } from '@/api/settings'
import type { GameBuild } from '@/types/build-history'
import type { AppDetails } from '@/types/rpc'
import { isBuildInstalled } from '@/utils/historical-targets'

const props = defineProps<{
  app: AppDetails
  state: ReturnType<typeof useBuildHistory>
  canUse: boolean
  canReviewCurrent: boolean
  preparingCurrent: boolean
  acquiringBuildId: string | null
  installError: string
}>()
const emit = defineEmits<{
  useBuild: [build: GameBuild]
  useCurrent: []
}>()
const { history, importHistory, error, discoveryError, runImport } = props.state
const busy = importHistory.isLoading
const current = computed(() => props.app.currentPublicBuild)
const historical = computed(() => history.data.value ?? [])
const showEmpty = computed(() => !historical.value.length && !current.value)
const historyError = computed(() => error.value || history.error.value?.message)
const currentAction = computed(() =>
  props.preparingCurrent ? 'Acquiring resources…' : 'Review current build',
)
async function openLink(url: string) {
  try {
    await openExternalUrl(url)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}
function openPatchNotes(buildId: string) {
  return openLink(`https://steamdb.info/patchnotes/${buildId}/`)
}
</script>

<template>
  <section
    class="mt-6 min-w-0 rounded-lg border p-4"
    aria-label="Build history"
  >
    <header class="flex flex-wrap items-center justify-between gap-3">
      <h2 class="text-base font-semibold">Build history</h2>
      <div class="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="ghost"
          @click="
            openLink(
              `https://steamdb.info/app/${app.appId}/history/?filterkey=2`,
            )
          "
          >SteamDB</Button
        >
        <Button size="sm" :disabled="busy" @click="runImport('steamdb')"
          >Import from SteamDB</Button
        >
        <Button
          size="sm"
          variant="outline"
          :disabled="busy"
          @click="runImport('file')"
          >Import history HTML</Button
        >
      </div>
    </header>
    <p v-if="historyError" class="text-destructive mt-3 text-sm" role="alert">
      {{ historyError }}
    </p>
    <p v-if="installError" class="text-destructive mt-3 text-sm" role="alert">
      {{ installError }}
    </p>
    <p v-if="discoveryError" class="text-muted-foreground mt-3 text-sm">
      {{ discoveryError }}
    </p>
    <div
      v-if="current"
      class="mt-4 flex flex-wrap items-center justify-between gap-3 border-b py-4"
    >
      <div class="min-w-0 break-words">
        <p class="font-medium">Current public build {{ current.buildId }}</p>
        <p class="text-muted-foreground text-xs">
          Steam changelist {{ current.changeId }}
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        :disabled="!canReviewCurrent"
        @click="emit('useCurrent')"
        >{{ currentAction }}</Button
      >
    </div>
    <p
      v-if="history.isPending.value"
      class="text-muted-foreground mt-4 text-sm"
    >
      Loading history…
    </p>
    <p v-else-if="showEmpty" class="text-muted-foreground mt-4 text-sm">
      No known public builds yet.
    </p>
    <ul v-else-if="historical.length" class="mt-4 divide-y">
      <li v-for="build in historical" :key="build.buildId" class="min-w-0 py-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0 break-words">
            <div class="flex flex-wrap items-center gap-2">
              <button
                class="font-medium underline"
                @click="openPatchNotes(build.buildId)"
              >
                Release build {{ build.buildId }}
              </button>
              <Badge v-if="isBuildInstalled(app, build)" variant="outline"
                >Installed</Badge
              >
              <Badge
                v-if="!build.configuration"
                variant="outline"
                :title="build.unresolvedReason ?? undefined"
                >Unresolved</Badge
              >
            </div>
            <p class="mt-1 text-sm">{{ build.title || 'No title' }}</p>
            <p v-if="build.date !== null" class="text-muted-foreground text-xs">
              {{ new Date(build.date).toLocaleString() }}
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            :disabled="!canUse || !build.configuration"
            @click="emit('useBuild', build)"
            >{{
              acquiringBuildId === build.buildId
                ? 'Acquiring resources…'
                : 'Use build'
            }}</Button
          >
        </div>
      </li>
    </ul>
  </section>
</template>
