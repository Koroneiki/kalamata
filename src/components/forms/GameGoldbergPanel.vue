<script setup lang="ts">
import { useMutation, useQueryCache } from '@pinia/colada'
import { RefreshCw, Settings2, Trash2, TriangleAlert } from '@lucide/vue'
import { computed, ref } from 'vue'

import { generateSteamSettings } from '@/api/steam-settings'
import GameSteamSettingsPanel from '@/components/forms/GameSteamSettingsPanel.vue'
import GoldbergIniEditor from '@/components/forms/GoldbergIniEditor.vue'
import { Button } from '@/components/ui/button'
import { goldbergIniQueryKey } from '@/composables/queries'
import type { ColdClientStatus } from '@/types/cold-client'

const props = defineProps<{
  appId: number
  hasInstallPath: boolean
  coldClientStatus?: ColdClientStatus
  coldClientReady: boolean
  coldClientDisabled: boolean
  steamSettingsAvailable: boolean
}>()

const emit = defineEmits<{
  removeColdClient: []
  setupColdClient: []
  updateColdClientCore: []
}>()
const editor = ref<InstanceType<typeof GoldbergIniEditor>>()
const editorBlocked = ref(false)
const cache = useQueryCache()

const {
  mutate: generate,
  data: steamSettings,
  error: generationError,
  isLoading: generating,
} = useMutation({
  mutation: generateSteamSettings,
  onSuccess: (_, appId) =>
    cache.invalidateQueries(
      { key: goldbergIniQueryKey(appId), exact: true },
      false,
    ),
})
const operationsBusy = computed(
  () => props.coldClientDisabled || generating.value,
)
const gameActionsDisabled = computed(
  () => operationsBusy.value || editorBlocked.value,
)
const configured = computed(
  () => props.coldClientStatus?.status === 'configured',
)
const invalid = computed(() => props.coldClientStatus?.status === 'invalid')
defineExpose({
  editorBlocked,
  confirmLeave: () => editor.value?.confirmLeave() ?? true,
})
</script>

<template>
  <div class="space-y-5">
    <p v-if="!hasInstallPath" class="text-muted-foreground text-sm">
      Install this game to manage its Goldberg configuration.
    </p>

    <section
      v-if="
        hasInstallPath &&
        coldClientStatus &&
        coldClientStatus.status !== 'unsupported'
      "
      class="max-w-2xl"
    >
      <div class="flex items-center justify-between gap-3">
        <h3 class="text-sm font-medium">ColdClient</h3>
        <span
          v-if="configured"
          class="bg-secondary text-secondary-foreground rounded-full px-2 py-0.5 text-xs font-medium"
        >
          Configured
        </span>
        <span
          v-else-if="invalid"
          class="text-destructive inline-flex items-center gap-1 text-xs font-medium"
        >
          <TriangleAlert class="size-3.5" aria-hidden="true" />
          Repair required
        </span>
      </div>
      <p
        v-if="coldClientStatus.status === 'configured'"
        class="text-muted-foreground mt-1 text-sm"
      >
        GBE {{ coldClientStatus.installedGbeTag ?? 'dependency removed' }}
      </p>
      <p
        v-else-if="coldClientStatus.status === 'invalid'"
        class="text-destructive mt-1 text-sm"
      >
        {{ coldClientStatus.message }} Run setup again to replace it safely.
      </p>
      <p
        v-if="!configured && !coldClientReady"
        class="text-muted-foreground mt-1 text-sm"
      >
        Install GBE Fork in Settings.
      </p>
      <Button
        v-if="coldClientStatus.status !== 'configured'"
        type="button"
        size="sm"
        class="mt-3"
        :disabled="gameActionsDisabled"
        @click="emit('setupColdClient')"
      >
        <Settings2 aria-hidden="true" />
        {{
          coldClientReady
            ? invalid
              ? 'Repair ColdClient'
              : 'Set up ColdClient'
            : 'Open ColdClient settings'
        }}
      </Button>
      <div v-else class="mt-3">
        <div
          v-if="coldClientStatus.coreUpdateAvailable"
          class="bg-muted mb-3 rounded-md p-3"
        >
          <p class="text-sm font-medium">
            GBE {{ coldClientStatus.availableGbeTag }} is ready to install.
          </p>
          <p class="text-muted-foreground mt-1 text-sm">
            Updates managed core files. Configuration, generated settings, and
            custom files are preserved.
          </p>
          <Button
            type="button"
            size="sm"
            class="mt-3"
            :disabled="gameActionsDisabled || !coldClientReady"
            @click="emit('updateColdClientCore')"
          >
            <RefreshCw aria-hidden="true" />
            Update ColdClient
          </Button>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          :disabled="gameActionsDisabled || !coldClientReady"
          @click="emit('setupColdClient')"
        >
          <Settings2 aria-hidden="true" />
          Edit ColdClient setup
        </Button>
      </div>
      <Button
        v-if="configured || invalid"
        type="button"
        size="sm"
        variant="destructive"
        class="mt-3"
        :disabled="gameActionsDisabled"
        @click="emit('removeColdClient')"
      >
        <Trash2 aria-hidden="true" />
        Remove ColdClient
      </Button>
    </section>

    <GameSteamSettingsPanel
      v-if="steamSettingsAvailable"
      :gbe-installed="coldClientReady"
      :disabled="gameActionsDisabled"
      :generating="generating"
      :result="steamSettings"
      :error="generationError?.message"
      @generate="generate(props.appId)"
    />

    <GoldbergIniEditor
      v-if="hasInstallPath"
      ref="editor"
      v-model:blocked="editorBlocked"
      :app-id="appId"
      :disabled="operationsBusy"
      :can-generate="steamSettingsAvailable"
    />
  </div>
</template>
