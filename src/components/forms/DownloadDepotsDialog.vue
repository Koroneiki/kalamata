<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { previewApplicationOperation } from '@/api/operations'
import { useInstallDirectory } from '@/composables/use-install-directory'
import DownloadDepotChanges from '@/components/forms/DownloadDepotChanges.vue'
import DownloadDialogErrors from '@/components/forms/DownloadDialogErrors.vue'
import DownloadDialogFooter from '@/components/forms/DownloadDialogFooter.vue'
import DownloadInstallDirectorySection from '@/components/forms/DownloadInstallDirectorySection.vue'
import DownloadResourcePlan from '@/components/forms/DownloadResourcePlan.vue'
import { useOperationStore } from '@/stores/operation'
import type { GameBuild } from '@/types/build-history'
import { validateHistoricalDraft } from '@/utils/historical-targets'
import type {
  AppDetails,
  ApplicationOperationPreview,
  EligibleAppDepot,
} from '@/types/rpc'

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

const props = withDefaults(
  defineProps<{
    open: boolean
    app: AppDetails
    selectedDepotIds: number[]
    customManifestTargets: ReadonlyMap<number, string>
    priority?: boolean
    historicalBuild?: GameBuild
  }>(),
  { priority: false },
)

const emit = defineEmits<{
  'update:open': [value: boolean]
  'update:selectedDepotIds': [value: number[]]
  'download-started': []
}>()

const operation = useOperationStore()
const { directory, select, path } = useInstallDirectory(
  () => props.app.appId,
  () => props.open && !props.app.installPath,
)
const selectedPath = computed(() =>
  props.app.installPathMissing
    ? ''
    : (props.app.installPath ?? path.value ?? ''),
)
const directoryError = computed(() => {
  if (props.app.installPathMissing)
    return 'Reconnect the drive or open the game in your library to manage its missing installation.'
  const error = directory.error.value
  return pathError.value || (error instanceof Error ? error.message : '')
})
const pathError = ref('')
const startError = ref('')
const previewError = ref('')
const choosingPath = select.isLoading
// The picker suspends install eligibility, not the displayed directory choice.
const displayedPath = computed(
  () =>
    props.app.installPath ??
    (choosingPath.value ? directory.data.value : path.value) ??
    '',
)
const starting = ref(false)
const downloadStarted = ref(false)
const previewLoading = ref(false)
const preview = ref<ApplicationOperationPreview | null>(null)
const acceptedPreviewKey = ref('')
const pendingPreviewKey = ref('')
let previewRequest = 0

const visibleDepots = computed(
  () =>
    new Map(
      props.app.depots
        .filter((depot): depot is EligibleAppDepot => depot.eligible)
        .map((depot) => [depot.depotId, depot]),
    ),
)
const manifestTargets = computed(() =>
  [...props.customManifestTargets].flatMap(([depotId, manifestId]) =>
    props.selectedDepotIds.includes(depotId)
      ? [
          {
            depotId,
            manifestId,
          },
        ]
      : [],
  ),
)
const operationTargets = computed(() => ({
  manifestTargets: manifestTargets.value,
  historicalBuildId: props.historicalBuild?.buildId,
  historicalDepots: props.historicalBuild?.configuration?.depots.filter(
    ({ depotId }) => props.selectedDepotIds.includes(depotId),
  ),
}))
const historicalError = computed(() => {
  try {
    validateHistoricalDraft(
      props.app,
      props.selectedDepotIds,
      manifestTargets.value,
      props.historicalBuild,
    )
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
})
const displayedPreviewError = computed(
  () => historicalError.value || previewError.value,
)
const isFirstInstall = computed(() => props.app.installedDepotIds.length === 0)
const confirmationLabel = computed(() => {
  if (isFirstInstall.value) return 'Install'
  return props.selectedDepotIds.length === 0 ? 'Uninstall' : 'Update'
})
const currentPreviewKey = computed(() =>
  JSON.stringify({
    appId: props.app.appId,
    firstInstall: isFirstInstall.value,
    desiredDepotIds: props.selectedDepotIds,
    manifestTargets: [...manifestTargets.value].sort(
      (left, right) => left.depotId - right.depotId,
    ),
    historicalBuild: props.historicalBuild,
  }),
)
const hasPlannedChanges = computed(() => {
  if (!preview.value) return false
  return (
    preview.value.depots.length > 0 ||
    preview.value.logicalSizeDeltaBytes !== '0' ||
    preview.value.estimatedDownloadBytes !== '0' ||
    preview.value.stagingLogicalUpperBoundBytes !== '0'
  )
})
const canStart = computed(
  () =>
    Boolean(selectedPath.value) &&
    preview.value !== null &&
    acceptedPreviewKey.value === currentPreviewKey.value &&
    hasPlannedChanges.value &&
    !previewLoading.value &&
    !displayedPreviewError.value &&
    (!isFirstInstall.value || props.selectedDepotIds.length > 0) &&
    !operation.isAppInDownloads(props.app.appId) &&
    !starting.value,
)

watch(
  () => props.open,
  (open) => {
    if (!open) {
      ++previewRequest
      acceptedPreviewKey.value = ''
      pendingPreviewKey.value = ''
      preview.value = null
      previewLoading.value = false
      return
    }
    pathError.value = ''
    startError.value = ''
    previewError.value = ''
    downloadStarted.value = false
  },
  { immediate: true },
)

watch(
  [() => props.open, currentPreviewKey, historicalError],
  ([open]) => {
    if (!open) return
    if (
      currentPreviewKey.value === acceptedPreviewKey.value ||
      currentPreviewKey.value === pendingPreviewKey.value
    )
      return
    void requestPreview()
  },
  { deep: true, immediate: true },
)

async function requestPreview() {
  // Selection changes can race planning; only the latest response is usable.
  const request = ++previewRequest
  const requestKey = currentPreviewKey.value
  const desiredDepotIds = [...props.selectedDepotIds]
  const targets = operationTargets.value
  previewLoading.value = true
  pendingPreviewKey.value = requestKey
  preview.value = null
  acceptedPreviewKey.value = ''
  previewError.value = ''
  try {
    validateHistoricalDraft(
      props.app,
      desiredDepotIds,
      targets.manifestTargets,
      props.historicalBuild,
    )
    const result = await previewApplicationOperation({
      appId: props.app.appId,
      desiredDepotIds,
      ...targets,
    })
    if (request === previewRequest && requestKey === currentPreviewKey.value) {
      validateHistoricalDraft(
        props.app,
        desiredDepotIds,
        targets.manifestTargets,
        props.historicalBuild,
      )
      const fullyOverridden = new Set(
        result.overlaps
          .filter(({ complete }) => complete)
          .map(({ depotId }) => depotId),
      )
      // With overlapping historical depots, current ordering cannot prove the
      // historical file winner. Never prune or guess an ordering for a rollback.
      if (props.historicalBuild && result.overlaps.length)
        throw new Error(
          'Overlapping historical depots have unsupported ordering. Correct the selection before using this build.',
        )
      if (fullyOverridden.size) {
        // The corrected selection immediately triggers its own preview request.
        emit(
          'update:selectedDepotIds',
          desiredDepotIds.filter((depotId) => !fullyOverridden.has(depotId)),
        )
        return
      }
      preview.value = result
      acceptedPreviewKey.value = requestKey
    }
  } catch (error) {
    if (request === previewRequest) {
      preview.value = null
      previewError.value =
        error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (pendingPreviewKey.value === requestKey) pendingPreviewKey.value = ''
    if (request === previewRequest) previewLoading.value = false
  }
}

function handleOpenChange(value: boolean) {
  if (!value && starting.value) return
  emit('update:open', value)
}

function handleCloseAutoFocus(event: Event) {
  if (!downloadStarted.value) return
  event.preventDefault()
  downloadStarted.value = false
  emit('download-started')
}

async function chooseDirectory() {
  pathError.value = ''
  startError.value = ''
  try {
    await select.mutateAsync(props.app.appId)
  } catch (error) {
    pathError.value = error instanceof Error ? error.message : String(error)
  }
}

async function submit() {
  pathError.value = selectedPath.value ? '' : 'Choose an install directory.'
  startError.value = ''
  if (!canStart.value) return
  starting.value = true
  try {
    const targets = operationTargets.value
    validateHistoricalDraft(
      props.app,
      props.selectedDepotIds,
      targets.manifestTargets,
      props.historicalBuild,
    )
    if (isFirstInstall.value) {
      await operation.install({
        appId: props.app.appId,
        installPath: selectedPath.value,
        depotIds: props.selectedDepotIds,
        ...targets,
      })
    } else {
      await operation.reconcile({
        appId: props.app.appId,
        desiredDepotIds: props.selectedDepotIds,
        ...targets,
        priority: props.priority,
      })
    }
    downloadStarted.value = true
    emit('update:open', false)
  } catch (error) {
    startError.value = error instanceof Error ? error.message : String(error)
  } finally {
    starting.value = false
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="handleOpenChange">
    <DialogContent
      class="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-2xl"
      :show-close-button="!starting"
      @close-auto-focus="handleCloseAutoFocus"
    >
      <DialogHeader class="min-w-0 border-b px-5 py-4 pr-12 sm:px-6">
        <DialogTitle>{{ confirmationLabel }} {{ app.name }}</DialogTitle>
      </DialogHeader>

      <div class="min-w-0 space-y-6 overflow-y-auto px-5 py-5 sm:px-6">
        <dl
          v-if="preview?.build && confirmationLabel !== 'Uninstall'"
          class="text-sm"
        >
          <dt class="text-muted-foreground">Base game build</dt>
          <dd
            class="mt-1 flex flex-wrap items-center gap-x-2 font-mono break-all tabular-nums"
          >
            <template v-if="!isFirstInstall">
              <span>{{ preview.build.currentId ?? 'Unknown' }}</span>
              <span class="text-muted-foreground">→</span>
            </template>
            <span>{{ preview.build.targetId ?? 'Unknown' }}</span>
          </dd>
        </dl>
        <DownloadInstallDirectorySection
          :install-path="app.installPath"
          :selected-path="displayedPath"
          :loading="!app.installPath && directory.isLoading.value"
          :choosing-path="choosingPath"
          :path-error="directoryError"
          @choose="chooseDirectory"
        />

        <DownloadResourcePlan
          :preview="preview"
          :loading="previewLoading"
          :confirmation-label="confirmationLabel"
        />

        <DownloadDepotChanges
          :preview="preview"
          :loading="previewLoading"
          :visible-depots="visibleDepots"
          :has-planned-changes="hasPlannedChanges"
        />

        <DownloadDialogErrors
          :preview-error="displayedPreviewError"
          :start-error="startError"
          @retry="requestPreview"
        />
      </div>
      <DownloadDialogFooter
        :preview="preview"
        :has-planned-changes="hasPlannedChanges"
        :can-start="canStart"
        :starting="starting"
        :confirmation-label="confirmationLabel"
        @cancel="handleOpenChange(false)"
        @confirm="submit"
      />
    </DialogContent>
  </Dialog>
</template>
