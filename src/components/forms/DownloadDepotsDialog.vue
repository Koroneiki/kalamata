<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'

import { getAppDetails } from '@/api/apps'
import { previewApplicationOperation } from '@/api/operations'
import { useDepotResourceAcquisition } from '@/composables/use-depot-resource-acquisition'
import { useInstallDirectory } from '@/composables/use-install-directory'
import DownloadDepotChanges from '@/components/forms/DownloadDepotChanges.vue'
import DownloadDialogErrors from '@/components/forms/DownloadDialogErrors.vue'
import DownloadDialogFooter from '@/components/forms/DownloadDialogFooter.vue'
import DownloadInstallDirectorySection from '@/components/forms/DownloadInstallDirectorySection.vue'
import DownloadResourcePlan from '@/components/forms/DownloadResourcePlan.vue'
import { useOperationStore } from '@/stores/operation'
import type { GameBuild } from '@/types/build-history'
import {
  matchesAvailableUpdate,
  matchesAvailableUpdatePreview,
} from '@/utils/available-updates'
import { reviewResources } from '@/utils/depot-operation'
import { validateHistoricalDraft } from '@/utils/historical-targets'
import type {
  AppDetails,
  ApplicationOperationPreview,
  AvailableUpdateCandidate,
  DepotManifestTarget,
  EligibleAppDepot,
} from '@/types/rpc'

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

const props = withDefaults(
  defineProps<{
    open: boolean
    app: AppDetails | AvailableUpdateCandidate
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
  'available-update-changed': [appId: number]
  'download-started': []
}>()

const operation = useOperationStore()
const resourceAcquisition = useDepotResourceAcquisition()
const reviewedDetails = ref<AppDetails>()
const appDetails = computed(() =>
  'outdatedDepots' in props.app ? reviewedDetails.value : props.app,
)
const appSummary = computed(() =>
  'outdatedDepots' in props.app ? props.app.app : props.app,
)
const isFirstInstall = computed(
  () => !('outdatedDepots' in props.app) && !props.app.installedDepotIds.length,
)
const installPath = computed(() => appDetails.value?.installPath)
const installPathMissing = computed(() => appDetails.value?.installPathMissing)
const { directory, select, path } = useInstallDirectory(
  () => appSummary.value.appId,
  () => props.open && !!appDetails.value && !installPath.value,
)
const selectedPath = computed(() =>
  installPathMissing.value ? '' : (installPath.value ?? path.value ?? ''),
)
const directoryError = computed(() => {
  if (installPathMissing.value)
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
    installPath.value ??
    (choosingPath.value ? directory.data.value : path.value) ??
    '',
)
const starting = ref(false)
const downloadStarted = ref(false)
const preview = ref<ApplicationOperationPreview | null>(null)
const acceptedPreviewKey = ref('')
const pendingPreviewKey = ref('')
const previewLoading = computed(() => Boolean(pendingPreviewKey.value))
let previewRequest = 0
onScopeDispose(() => {
  ++previewRequest
})

const visibleDepots = computed(
  () =>
    new Map(
      (appDetails.value?.depots ?? [])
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
  if (!appDetails.value) return ''
  try {
    validateHistoricalDraft(
      appDetails.value,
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
const confirmationLabel = computed(() => {
  if (isFirstInstall.value) return 'Install'
  return props.selectedDepotIds.length === 0 ? 'Uninstall' : 'Update'
})
const currentPreviewKey = computed(() =>
  JSON.stringify({
    appId: appSummary.value.appId,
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
    acceptedPreviewKey.value === currentPreviewKey.value &&
    hasPlannedChanges.value &&
    !displayedPreviewError.value &&
    (!isFirstInstall.value || props.selectedDepotIds.length > 0) &&
    !operation.isAppInDownloads(appSummary.value.appId) &&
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
      reviewedDetails.value = undefined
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
  const app = props.app
  const isCurrent = () =>
    request === previewRequest &&
    props.open &&
    requestKey === currentPreviewKey.value
  pendingPreviewKey.value = requestKey
  preview.value = null
  acceptedPreviewKey.value = ''
  previewError.value = ''
  try {
    const details = await preparePreview(
      app,
      desiredDepotIds,
      targets.manifestTargets,
      isCurrent,
    )
    if (!details || !isCurrent()) return
    const result = await previewApplicationOperation({
      appId: details.appId,
      desiredDepotIds,
      ...targets,
    })
    if (!isCurrent() || historicalError.value) return
    if (correctPreviewSelection(app, result, desiredDepotIds)) return
    preview.value = result
    acceptedPreviewKey.value = requestKey
  } catch (error) {
    if (isCurrent()) {
      preview.value = null
      previewError.value =
        error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (request === previewRequest) pendingPreviewKey.value = ''
  }
}

async function preparePreview(
  app: AppDetails | AvailableUpdateCandidate,
  desiredDepotIds: number[],
  manifestTargets: DepotManifestTarget[],
  isCurrent: () => boolean,
) {
  const details =
    'outdatedDepots' in app ? await getAppDetails(app.app.appId) : app
  if (!isCurrent() || historicalError.value) return
  if ('outdatedDepots' in app) {
    if (!matchesAvailableUpdate(details, app))
      rejectChangedUpdate(app.app.appId)
    reviewedDetails.value = details
  }
  // Historical builds acquire their exact targets before saving the draft.
  if (!props.historicalBuild && !details.installPathMissing)
    await resourceAcquisition.acquireRequiredResources(
      details.appId,
      reviewResources(details, desiredDepotIds, manifestTargets),
    )
  return details
}

function correctPreviewSelection(
  app: AppDetails | AvailableUpdateCandidate,
  result: ApplicationOperationPreview,
  desiredDepotIds: number[],
) {
  // An available update must preserve the installed selection, even with overlaps.
  if ('outdatedDepots' in app) {
    if (!matchesAvailableUpdatePreview(result, app))
      rejectChangedUpdate(app.app.appId)
    return false
  }
  // Current ordering cannot establish the historical file winner.
  if (props.historicalBuild && result.overlaps.length)
    throw new Error(
      'Overlapping historical depots have unsupported ordering. Correct the selection before using this build.',
    )
  const fullyOverridden = new Set(
    result.overlaps
      .filter(({ complete }) => complete)
      .map(({ depotId }) => depotId),
  )
  if (!fullyOverridden.size) return false
  emit(
    'update:selectedDepotIds',
    desiredDepotIds.filter((depotId) => !fullyOverridden.has(depotId)),
  )
  return true
}

function rejectChangedUpdate(appId: number): never {
  emit('available-update-changed', appId)
  throw new Error(
    'This update changed. Close this review and check Available updates again.',
  )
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
    await select.mutateAsync(appSummary.value.appId)
  } catch (error) {
    pathError.value = error instanceof Error ? error.message : String(error)
  }
}

async function submit() {
  const details = appDetails.value
  pathError.value = selectedPath.value ? '' : 'Choose an install directory.'
  startError.value = ''
  if (!details || !canStart.value) return
  starting.value = true
  try {
    const targets = operationTargets.value
    validateHistoricalDraft(
      details,
      props.selectedDepotIds,
      targets.manifestTargets,
      props.historicalBuild,
    )
    if (isFirstInstall.value) {
      await operation.install({
        appId: details.appId,
        installPath: selectedPath.value,
        depotIds: props.selectedDepotIds,
        ...targets,
      })
    } else {
      await operation.reconcile({
        appId: details.appId,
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
        <DialogTitle>{{ confirmationLabel }} {{ appSummary.name }}</DialogTitle>
        <DialogDescription class="sr-only">
          Review the planned depot changes before confirming.
        </DialogDescription>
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
          v-if="appDetails"
          :install-path="appDetails.installPath"
          :selected-path="displayedPath"
          :loading="!appDetails.installPath && directory.isLoading.value"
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
