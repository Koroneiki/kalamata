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
  acquiringBuildId: string | null
  installError: string
}>()
const emit = defineEmits<{
  useBuild: [build: GameBuild]
}>()
const { history, refresh, importHistory, error, runImport, runRefresh } =
  props.state
const busy = computed(
  () => refresh.isLoading.value || importHistory.isLoading.value,
)
async function openLink(url: string) {
  try {
    await openExternalUrl(url)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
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
        <Button
          size="sm"
          variant="outline"
          :disabled="busy"
          @click="runRefresh"
          >{{ refresh.isLoading.value ? 'Refreshing…' : 'Refresh' }}</Button
        >
      </div>
    </header>
    <p
      v-if="error || history.error.value || installError"
      class="text-destructive mt-3 text-sm"
      role="alert"
    >
      {{ error || history.error.value?.message || installError }}
    </p>
    <p
      v-if="history.isPending.value"
      class="text-muted-foreground mt-4 text-sm"
    >
      Loading history…
    </p>
    <p
      v-else-if="!history.data.value?.length"
      class="text-muted-foreground mt-4 text-sm"
    >
      No known public builds yet.
    </p>
    <ul v-else class="mt-4 divide-y">
      <li
        v-for="build in history.data.value"
        :key="build.buildId"
        class="min-w-0 py-4"
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0 break-words">
            <div class="flex flex-wrap items-center gap-2">
              <button
                class="font-medium underline"
                @click="
                  openLink(`https://steamdb.info/patchnotes/${build.buildId}/`)
                "
              >
                Build {{ build.buildId }}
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
            :disabled="
              !canUse || acquiringBuildId !== null || !build.configuration
            "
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
