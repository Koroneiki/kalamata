<script setup lang="ts">
import {
  useMutation,
  useMutationCache,
  useQuery,
  useQueryCache,
} from '@pinia/colada'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { Trash2 } from '@lucide/vue'
import { useRoute, useRouter } from 'vue-router'

import CustomManifestDialog from '@/components/forms/CustomManifestDialog.vue'
import DownloadDepotsDialog from '@/components/forms/DownloadDepotsDialog.vue'
import GameSettingsDialog from '@/components/forms/GameSettingsDialog.vue'
import GameGoldbergPanel from '@/components/forms/GameGoldbergPanel.vue'
import ColdClientSetupDialog from '@/components/forms/ColdClientSetupDialog.vue'
import RemoveColdClientDialog from '@/components/forms/RemoveColdClientDialog.vue'
import RemoveLibraryEntryDialog from '@/components/forms/RemoveLibraryEntryDialog.vue'
import AppDetailsActionBar from '@/components/shared/AppDetailsActionBar.vue'
import AppDetailsHeader from '@/components/shared/AppDetailsHeader.vue'
import AppDetailsQueryState from '@/components/shared/AppDetailsQueryState.vue'
import DepotAccordion from '@/components/shared/DepotAccordion.vue'
import BuildHistorySection from '@/components/shared/BuildHistorySection.vue'
import { useHistoricalBuild } from '@/composables/use-historical-build'
import { useBuildHistory } from '@/composables/use-build-history'
import { historicalDepotSupported } from '@/utils/historical-targets'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  appQueryKeys,
  appDetailsQuery,
  libraryQueryKey,
  useSettingsQuery,
  useColdClientDependenciesQuery,
  useColdClientStatusQuery,
  coldClientDependencyUpdateMutationKey,
  coldClientQueryKeys,
} from '@/composables/queries'
import { useFallbackImage } from '@/composables/use-fallback-image'
import { useAppOperationDisplay } from '@/composables/use-app-operation-display'
import { useCustomManifest } from '@/composables/use-custom-manifest'
import { useAvailableUpdates } from '@/composables/use-available-updates'
import { useDepotResourceAcquisition } from '@/composables/use-depot-resource-acquisition'
import { openInstallDirectory } from '@/api/apps'
import { forgetMissingInstallation } from '@/api/install-directory'
import { refreshGoldberg } from '@/api/steam-settings'
import {
  removeColdClient as requestRemoveColdClient,
  updateColdClientCore,
} from '@/api/cold-client'
import {
  addLibraryEntry,
  removeLibraryEntry,
  setDepotPinned,
} from '@/api/library'
import {
  normalizeDepotDraftEdit,
  useDepotOperationDraftStore,
} from '@/stores/depot-operation-drafts'
import { useOperationStore } from '@/stores/operation'
import { useColdClientOperationStore } from '@/stores/cold-client-operation'
import { useBackgroundDownloadsStore } from '@/stores/background-downloads'
import type { AppDepot, AppDetails } from '@/types/rpc'
import { filterDepots } from '@/utils/depots'
import { publicReviewResources } from '@/utils/depot-operation'

import { steamIdStringSchema } from '@/types/schemas'

const route = useRoute()
const router = useRouter()
const operation = useOperationStore()
const coldClientOperation = useColdClientOperationStore()
const backgroundDownloads = useBackgroundDownloadsStore()
const availableUpdates = useAvailableUpdates()
const depotDrafts = useDepotOperationDraftStore()
const resourceAcquisition = useDepotResourceAcquisition()
const queryCache = useQueryCache()
const mutationCache = useMutationCache()
const { data: settings } = useSettingsQuery()
const { data: coldClientDependencies } = useColdClientDependenciesQuery()
const coldClientReady = computed(() =>
  Boolean(
    coldClientDependencies.value?.dependencies.find(
      ({ dependencyId }) => dependencyId === 'gbe',
    )?.currentAssetId,
  ),
)
const parsedAppId = computed(() =>
  steamIdStringSchema.safeParse(String(route.params.appId)),
)
const appId = computed(() =>
  parsedAppId.value.success ? parsedAppId.value.data : 0,
)
const {
  data: coldClientStatus,
  error: coldClientStatusError,
  isPending: coldClientStatusPending,
} = useColdClientStatusQuery(appId)
const validAppId = computed(() => parsedAppId.value.success)
const buildHistory = useBuildHistory(() => appId.value)

const { data, error, isPending, refetch } = useQuery(() => ({
  ...appDetailsQuery(appId.value),
  enabled: validAppId.value,
}))

const selectedPath = ref('')
const artworkFailed = ref(false)
const dialogOpen = ref(false)
const reviewingCurrentBuild = ref(false)
const currentBuildError = ref('')
const emptyManifestTargets = new Map<number, string>()
const gameSettingsOpen = ref(false)
const activeTab = ref<string | number>('depots')
const goldbergPanel = ref<InstanceType<typeof GameGoldbergPanel>>()
const removeDialogOpen = ref(false)
const removeColdClientDialogOpen = ref(false)
const coldClientSetupOpen = ref(false)
const mutationError = ref('')
const manifestError = ref('')
const acquiringManifests = reactive(new Set<string>())
const removeError = ref('')
const removeColdClientError = ref('')
const operationPanel = ref<{ focusHeading: () => void } | null>(null)
const loadedAppId = ref<number | null>(null)

const addMutation = useMutation({
  mutation: (id: number) => addLibraryEntry(id),
})
const removeMutation = useMutation({
  mutation: (id: number) => removeLibraryEntry(id),
})
const forgetInstallation = useMutation({
  mutation: ({ appId, path }: { appId: number; path: string }) =>
    forgetMissingInstallation(appId, path),
  async onSuccess(_, { appId: id }) {
    availableUpdates.removeApp(id)
    await Promise.all([
      invalidateDetailsAndLibrary(id),
      queryCache.invalidateQueries({
        key: coldClientQueryKeys.status(id),
        exact: true,
      }),
    ])
  },
  onError(error, { appId: id }) {
    if (appId.value !== id) return
    mutationError.value = error instanceof Error ? error.message : String(error)
    void refetch()
  },
})
const pinMutation = useMutation({
  mutation: ({
    appId,
    depotId,
    pinned,
  }: {
    appId: number
    depotId: number
    pinned: boolean
  }) => setDepotPinned(appId, depotId, pinned),
})
const openInstallDirectoryMutation = useMutation({
  mutation: (id: number) => openInstallDirectory(id),
})
const updateColdClientCoreMutation = useMutation({
  mutation: (id: number) => updateColdClientCore(id),
})
const removeColdClientMutation = useMutation({
  mutation: (id: number) => requestRemoveColdClient(id),
})
const acceptedDepotIds = computed(() =>
  operation.acceptedDesiredDepotIds(appId.value),
)
const baselineDepotIds = computed(
  () => acceptedDepotIds.value ?? data.value?.installedDepotIds ?? [],
)
const selectedDepotIds = computed(
  () =>
    acceptedDepotIds.value ??
    depotDrafts.get(appId.value)?.depotIds ??
    baselineDepotIds.value,
)
const customManifestTargets = computed(
  () =>
    new Map(
      (depotDrafts.get(appId.value)?.manifestTargets ?? []).map(
        ({ depotId, manifestId }) => [depotId, manifestId],
      ),
    ),
)
const {
  customManifestDialogOpen,
  customManifestDepot,
  customManifestError,
  customManifestAcquiring,
  editCustomManifest,
  resetCustomManifests,
  setCustomManifest,
  removeCustomManifest,
} = useCustomManifest({
  appId,
  customManifestTargets,
  acquiringManifests,
  setCustomManifestTarget: (depotId, manifestId) =>
    depotDrafts.setManifestTarget(appId.value, baselineDepotIds.value, {
      depotId,
      manifestId,
    }),
  removeCustomManifestTarget: (depotId) =>
    depotDrafts.removeManifestTarget(appId.value, depotId),
  acquireDepotKeys: async (id, depotIds) =>
    (await resourceAcquisition.acquireKeys(id, depotIds)).missingDepotIds,
  acquireManifest: async (id, depotId, manifestId, parentAppId) => {
    await resourceAcquisition.acquireManifestResource(
      id,
      depotId,
      manifestId,
      parentAppId,
    )
  },
  setDepotPinned: async (id, depotId, pinned) => {
    await pinMutation.mutateAsync({ appId: id, depotId, pinned })
  },
  invalidateDetails: async (id) => {
    await queryCache.invalidateQueries({
      key: appQueryKeys.details(id),
      exact: true,
    })
  },
  onPinChanged: (id) => availableUpdates.refreshApp(id),
  onAcquireError: (message) => {
    manifestError.value = message
  },
})

watch(
  appId,
  (id) => {
    if (id) void refreshGoldberg(id).catch(() => {})
  },
  { immediate: true },
)

watch(
  () => data.value,
  (app) => {
    if (app) {
      const appChanged = loadedAppId.value !== app.appId
      loadedAppId.value = app.appId
      if (appChanged) {
        currentBuildError.value = ''
        reviewingCurrentBuild.value = false
        gameSettingsOpen.value = false
        activeTab.value = 'depots'
        removeColdClientDialogOpen.value = false
        coldClientSetupOpen.value = false
        selectedPath.value = app.installPath ?? ''
        manifestError.value = ''
        resetCustomManifests()
      } else if (app.installPath) {
        selectedPath.value = app.installPath
      }
      const retainedDepotIds = new Set([
        ...app.depots.map(({ depotId }) => depotId),
        ...app.installedDepotIds,
        ...(operation.acceptedDesiredDepotIds(app.appId) ?? []),
      ])
      depotDrafts.prune(app.appId, retainedDepotIds)
    }
  },
  { immediate: true },
)

watch(
  () => data.value?.artworkUrl,
  () => {
    artworkFailed.value = false
  },
)

const { imageUrl: iconUrl, handleImageError: handleIconError } =
  useFallbackImage(() => data.value?.iconUrls)
const selectedIdSet = computed(() => new Set(selectedDepotIds.value))
const visibleDepots = computed(() => {
  const depots = data.value?.depots ?? []
  return settings.value
    ? filterDepots(
        depots,
        settings.value.hideRedistributables,
        settings.value.hideUnknownDepots,
        settings.value.hideUnusedDepots,
        settings.value.hideUnavailableDepots,
        settings.value.platforms,
        selectedIdSet.value,
      )
    : depots
})
// History can provide a usable target even when the current manifest is missing.
// Only selection gets this override; current-install readiness stays unchanged.
const selectionDepots = computed(() =>
  visibleDepots.value.map((depot) =>
    depot.eligible &&
    !depot.selectable &&
    buildHistory.history.data.value?.some((build) =>
      build.configuration?.depots.some(
        (historical) =>
          historical.depotId === depot.depotId &&
          historicalDepotSupported(appId.value, depot, historical),
      ),
    )
      ? { ...depot, selectable: true }
      : depot,
  ),
)
const automaticResourceAcquisition = computed(
  () => data.value?.inLibrary && settings.value?.automaticManifestAcquisition,
)
const acquiringDepotIds = computed(() =>
  (data.value?.depots ?? [])
    .filter((depot) =>
      [...acquiringManifests].some((key) =>
        key.startsWith(`${data.value!.appId}:${depot.depotId}:`),
      ),
    )
    .map(({ depotId }) => depotId),
)
const releaseDate = computed(() => {
  if (!data.value?.releaseDate) return 'Unavailable'
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(data.value.releaseDate)
})

const { operationForApp, operationFinished } = useAppOperationDisplay({
  appId,
  operationState: () => operation.stateForApp(appId.value),
  selectedPath,
})
const hasDepotAdditionsOrRemovals = computed(() =>
  data.value?.depots.some(
    (depot) =>
      depot.eligible &&
      ((depot.installStatus === 'not-installed' &&
        selectedIdSet.value.has(depot.depotId)) ||
        (depot.installStatus !== 'not-installed' &&
          !selectedIdSet.value.has(depot.depotId))),
  ),
)
const hasInstalledDepots = computed(() =>
  Boolean(data.value?.installedDepotIds.length),
)
const hasEligibleDepotControl = computed(() =>
  Boolean(data.value?.depots.some((depot) => depot.eligible)),
)
const customManifestRemovable = computed(() =>
  customManifestDepot.value
    ? customManifestTargets.value.has(customManifestDepot.value.depotId) ||
      customManifestDepot.value.pinned
    : false,
)
// A first download reserves installPath before any depot is installed.
const primaryActionLabel = computed(() => {
  if (operation.isAppInDownloads(appId.value)) return 'In Downloads'
  if (!hasInstalledDepots.value) return 'Install'
  if (!hasEligibleDepotControl.value) return 'Uninstall'
  if (selectedDepotIds.value.length === 0) return 'Uninstall'
  return hasDepotAdditionsOrRemovals.value ||
    [...customManifestTargets.value].some(
      ([depotId, manifestId]) =>
        selectedIdSet.value.has(depotId) &&
        data.value?.depots.find((depot) => depot.depotId === depotId)
          ?.installedManifestId !== manifestId,
    ) ||
    data.value!.depots.some(
      (depot) =>
        depot.eligible &&
        depot.installStatus === 'outdated' &&
        selectedIdSet.value.has(depot.depotId),
    )
    ? 'Update'
    : 'Installed'
})
const operationBusy = computed(() => operation.isAppInDownloads(appId.value))
const prepareCurrentBuild = useMutation({
  mutation: async ({
    app,
    selection,
  }: {
    app: AppDetails
    selection: number[]
  }) => {
    await resourceAcquisition.acquireRequiredResources(
      app.appId,
      publicReviewResources(app.depots, selection),
    )
    if (appId.value !== app.appId) return
    if (
      operationBusy.value ||
      JSON.stringify(selection) !== JSON.stringify(selectedDepotIds.value)
    )
      throw new Error(
        'Depot selection changed. Review the current build again.',
      )
    reviewingCurrentBuild.value = true
    dialogOpen.value = true
  },
  onError: (error, { app }) => {
    if (appId.value === app.appId)
      currentBuildError.value =
        error instanceof Error ? error.message : String(error)
  },
})
const preparingCurrentBuild = prepareCurrentBuild.isLoading
const historicalBuild = useHistoricalBuild({
  app: () => data.value,
  selectedDepotIds: () => selectedDepotIds.value,
  busy: () => operationBusy.value || preparingCurrentBuild.value,
  confirm: () => {
    dialogOpen.value = true
  },
})
const depotActionBusy = computed(
  () =>
    operationBusy.value ||
    historicalBuild.acquiring.value ||
    preparingCurrentBuild.value,
)
const canUseBuilds = computed(
  () =>
    data.value?.inLibrary === true &&
    !data.value.installPathMissing &&
    !depotActionBusy.value,
)
const canReviewCurrentBuild = computed(
  () => canUseBuilds.value && selectedDepotIds.value.length > 0,
)
const dialogManifestTargets = computed(() =>
  reviewingCurrentBuild.value
    ? emptyManifestTargets
    : customManifestTargets.value,
)
const dialogHistoricalBuild = computed(() =>
  reviewingCurrentBuild.value
    ? undefined
    : depotDrafts.get(appId.value)?.historicalBuild,
)
const buildActionError = computed(
  () => currentBuildError.value || historicalBuild.error.value,
)
const repairRequiredForApp = computed(() =>
  operation.isRepairRequired(appId.value),
)
const globalOperationBusy = computed(
  () => operationBusy.value && !repairRequiredForApp.value,
)
const coldClientMutationBusy = computed(
  () =>
    coldClientOperation.state.status === 'active' ||
    backgroundDownloads.jobs.some(
      (job) =>
        job.kind === 'steam-settings' &&
        job.appId === appId.value &&
        job.status === 'active',
    ) ||
    mutationCache
      .getEntries({ key: coldClientDependencyUpdateMutationKey })
      .some((entry) => entry.asyncStatus.value === 'loading'),
)
const forgetInstallationDisabled = computed(
  () =>
    globalOperationBusy.value ||
    coldClientMutationBusy.value ||
    forgetInstallation.isLoading.value,
)
const hasLocalInstallationActions = computed(
  () =>
    hasInstalledDepots.value ||
    repairRequiredForApp.value ||
    Boolean(data.value?.installPathMissing),
)
const hasColdClient = computed(
  () =>
    coldClientStatus.value?.status === 'configured' ||
    coldClientStatus.value?.status === 'invalid',
)
const coldClientRemovalMayApply = computed(
  () =>
    coldClientStatusPending.value ||
    Boolean(coldClientStatusError.value) ||
    hasColdClient.value,
)
const canOpenDownload = computed(() => {
  const app = data.value
  if (!app || !canUseBuilds.value) return false
  if (!app.installPath)
    return selectedDepotIds.value.some(
      (depotId) =>
        customManifestTargets.value.has(depotId) ||
        app.depots.find((depot) => depot.depotId === depotId)?.selectable,
    )
  return primaryActionLabel.value !== 'Installed'
})

function openDownload() {
  if (hasInstalledDepots.value && !hasEligibleDepotControl.value)
    depotDrafts.editDepotIds(appId.value, [])
  dialogOpen.value = true
}

async function selectTab(tab: string | number) {
  if (tab === activeTab.value) return
  if (await (goldbergPanel.value?.confirmLeave() ?? true)) activeTab.value = tab
}

function reviewCurrentBuild() {
  const app = data.value
  if (!app || !canReviewCurrentBuild.value) return
  currentBuildError.value = ''
  prepareCurrentBuild.mutate({ app, selection: [...selectedDepotIds.value] })
}

function setDownloadDialogOpen(open: boolean) {
  dialogOpen.value = open
  if (!open) reviewingCurrentBuild.value = false
}

async function invalidateDetailsAndLibrary(id = appId.value) {
  await Promise.all([
    queryCache.invalidateQueries({
      key: appQueryKeys.details(id),
      exact: true,
    }),
    queryCache.invalidateQueries({ key: libraryQueryKey, exact: true }),
  ])
}

async function addToLibrary() {
  const targetAppId = appId.value
  mutationError.value = ''
  try {
    await addMutation.mutateAsync(targetAppId)
    await invalidateDetailsAndLibrary(targetAppId)
  } catch (error) {
    if (appId.value === targetAppId)
      mutationError.value =
        error instanceof Error ? error.message : String(error)
  }
}

function updateSelectedDepots(depotIds: number[]) {
  const eligibleDepotIds = new Set(
    data.value?.depots
      .filter((depot) => depot.eligible)
      .map(({ depotId }) => depotId),
  )
  const next = normalizeDepotDraftEdit(depotIds, eligibleDepotIds)
  depotDrafts.editDepotIds(appId.value, next)
  mutationError.value = ''
}

function correctSelectedDepots(depotIds: number[]) {
  updateSelectedDepots(depotIds)
}

function openRemoveDialog() {
  gameSettingsOpen.value = false
  removeDialogOpen.value = true
}

function openColdClientSetup() {
  mutationError.value = ''
  if (!coldClientReady.value) {
    void router.push('/settings')
    return
  }
  coldClientSetupOpen.value = true
}

async function updateColdClient() {
  const targetAppId = appId.value
  mutationError.value = ''
  try {
    await updateColdClientCoreMutation.mutateAsync(targetAppId)
  } catch (error) {
    if (appId.value === targetAppId) {
      mutationError.value =
        error instanceof Error ? error.message : String(error)
    }
  }
}

function openRemoveColdClientDialog() {
  removeColdClientError.value = ''
  removeColdClientDialogOpen.value = true
}

async function removeColdClient() {
  const targetAppId = appId.value
  removeColdClientError.value = ''
  try {
    await removeColdClientMutation.mutateAsync(targetAppId)
    await queryCache.invalidateQueries({
      key: coldClientQueryKeys.status(targetAppId),
      exact: true,
    })
    if (appId.value === targetAppId) {
      removeColdClientDialogOpen.value = false
    }
  } catch (error) {
    if (appId.value === targetAppId) {
      removeColdClientError.value =
        error instanceof Error ? error.message : String(error)
    }
  }
}

async function removeFromLibrary() {
  const targetAppId = appId.value
  removeError.value = ''
  try {
    await removeMutation.mutateAsync(targetAppId)
    availableUpdates.removeApp(targetAppId)
    depotDrafts.clear(targetAppId)
    if (appId.value === targetAppId) {
      removeDialogOpen.value = false
    }
    await invalidateDetailsAndLibrary(targetAppId)
  } catch (error) {
    if (appId.value === targetAppId)
      removeError.value = error instanceof Error ? error.message : String(error)
  }
}

async function getManifest(depot: AppDepot, targetAppId: number) {
  if (!depot.manifestId) return
  const targetManifestId = depot.manifestId
  manifestError.value = ''
  try {
    await resourceAcquisition.acquireManifestResource(
      depot.ownerAppId,
      depot.depotId,
      targetManifestId,
      targetAppId,
    )
  } catch (error) {
    if (
      appId.value === targetAppId &&
      data.value?.depots.some(
        (current) =>
          current.depotId === depot.depotId &&
          current.manifestId === targetManifestId,
      )
    ) {
      const message = error instanceof Error ? error.message : String(error)
      manifestError.value = message
    }
  }
}

async function getDepotResources(depot: AppDepot) {
  if (!depot.eligible) return
  const targetAppId = appId.value
  const key = manifestKey(targetAppId, depot)
  let keyError = ''
  acquiringManifests.add(key)
  try {
    // A saved manifest is required to verify newly acquired depot keys.
    if (depot.manifestStatus !== 'ready') await getManifest(depot, targetAppId)
    else if (appId.value === targetAppId) manifestError.value = ''

    if (depot.keyStatus !== 'present') {
      try {
        const result = await resourceAcquisition.acquireKeys(targetAppId, [
          depot.depotId,
        ])
        if (result.missingDepotIds.includes(depot.depotId)) {
          keyError = `Depot key ${depot.depotId} is unavailable.`
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        keyError = `Depot key acquisition failed: ${message}`
      }
    }
    if (appId.value === targetAppId && keyError)
      manifestError.value = [manifestError.value, keyError]
        .filter(Boolean)
        .join(' ')
    await queryCache.invalidateQueries({
      key: appQueryKeys.details(targetAppId),
      exact: true,
    })
  } finally {
    acquiringManifests.delete(key)
  }
}

function manifestKey(appId: number, depot: AppDepot) {
  return `${appId}:${depot.depotId}:${depot.manifestId}`
}

async function focusDownloadQueue() {
  await nextTick()
  operationPanel.value?.focusHeading()
}

function openGameSettings() {
  gameSettingsOpen.value = true
  void refetch()
}

function forgetSavedInstallation() {
  const path = data.value?.installPath
  if (!path) return
  gameSettingsOpen.value = false
  mutationError.value = ''
  forgetInstallation.mutate({ appId: appId.value, path })
}

async function verifyGameFiles() {
  mutationError.value = ''
  gameSettingsOpen.value = false
  try {
    await operation.verify({ appId: appId.value })
    await nextTick()
    operationPanel.value?.focusHeading()
  } catch (error) {
    mutationError.value = error instanceof Error ? error.message : String(error)
    void refetch()
  }
}

async function browseLocalFiles() {
  mutationError.value = ''
  try {
    await openInstallDirectoryMutation.mutateAsync(appId.value)
  } catch (error) {
    mutationError.value = error instanceof Error ? error.message : String(error)
    void refetch()
  }
}
</script>

<template>
  <div class="mx-auto w-full max-w-5xl px-4 py-6 sm:px-8 sm:py-10">
    <AppDetailsQueryState
      :valid-app-id="validAppId"
      :pending="isPending"
      :error="error"
      :has-data="Boolean(data)"
      @retry="refetch()"
    >
      <template v-if="data">
        <AppDetailsHeader
          :app="data"
          :icon-url="iconUrl"
          :release-date="releaseDate"
          :artwork-failed="artworkFailed"
          @icon-error="handleIconError"
          @artwork-error="artworkFailed = true"
        />

        <Teleport to="#app-header-actions">
          <Button
            v-if="data.inLibrary"
            type="button"
            size="icon-sm"
            variant="ghost"
            :disabled="
              globalOperationBusy ||
              coldClientMutationBusy ||
              goldbergPanel?.editorBlocked
            "
            aria-label="Remove from library"
            title="Remove from library"
            @click="openRemoveDialog"
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </Teleport>

        <section class="mt-8" aria-label="Install game content">
          <AppDetailsActionBar
            ref="operationPanel"
            :app="data"
            :primary-action="{
              label: primaryActionLabel,
              enabled: canOpenDownload,
              pending: addMutation.isLoading.value,
            }"
            :local-actions="{
              hasInstalledDepots: hasLocalInstallationActions,
              browsePending: openInstallDirectoryMutation.isLoading.value,
              globalOperationBusy:
                globalOperationBusy || forgetInstallation.isLoading.value,
            }"
            :operation-for-app="operationForApp"
            :operation-finished="operationFinished"
            @open-download="openDownload"
            @add-to-library="addToLibrary"
            @browse="browseLocalFiles"
            @open-settings="openGameSettings"
          />

          <p
            v-if="mutationError"
            class="text-destructive mb-5 text-sm"
            role="alert"
          >
            {{ mutationError }}
          </p>

          <Tabs
            :model-value="activeTab"
            activation-mode="manual"
            @update:model-value="selectTab"
          >
            <TabsList aria-label="Game details" class="max-w-full">
              <TabsTrigger value="depots">Depots</TabsTrigger>
              <TabsTrigger value="build-history">Build History</TabsTrigger>
              <TabsTrigger value="goldberg">Goldberg</TabsTrigger>
            </TabsList>
            <TabsContent value="depots">
              <DepotAccordion
                :depots="selectionDepots"
                :selected-depot-ids="selectedDepotIds"
                :read-only="!data.inLibrary"
                :selection-pending="depotActionBusy"
                :acquiring-depot-ids="acquiringDepotIds"
                :automatic-resource-acquisition="automaticResourceAcquisition"
                :custom-manifest-targets="customManifestTargets"
                @update:selected-depot-ids="updateSelectedDepots"
                @acquire-resources="getDepotResources"
                @edit-custom-manifest="editCustomManifest"
              />
              <p
                v-if="manifestError"
                class="text-destructive mt-3 text-sm"
                role="alert"
              >
                {{ manifestError }}
              </p>
            </TabsContent>
            <TabsContent value="build-history">
              <BuildHistorySection
                :key="appId"
                :app="data"
                :state="buildHistory"
                :can-use="canUseBuilds"
                :can-review-current="canReviewCurrentBuild"
                :preparing-current="preparingCurrentBuild"
                :acquiring-build-id="historicalBuild.acquiringBuildId.value"
                :install-error="buildActionError"
                @use-build="historicalBuild.useBuild"
                @use-current="reviewCurrentBuild"
              />
            </TabsContent>
            <TabsContent value="goldberg" class="min-w-0 pt-3">
              <GameGoldbergPanel
                :key="data.appId"
                ref="goldbergPanel"
                :app-id="data.appId"
                :has-install-path="Boolean(data.inLibrary && data.installPath)"
                :cold-client-status="coldClientStatus"
                :cold-client-ready="coldClientReady"
                :cold-client-disabled="
                  globalOperationBusy || coldClientMutationBusy
                "
                :steam-settings-available="
                  Boolean(
                    coldClientDependencies?.supported &&
                    hasInstalledDepots &&
                    data.installPath,
                  )
                "
                @remove-cold-client="openRemoveColdClientDialog"
                @setup-cold-client="openColdClientSetup"
                @update-cold-client-core="updateColdClient"
              />
            </TabsContent>
          </Tabs>
        </section>

        <template v-if="data.inLibrary">
          <DownloadDepotsDialog
            :open="dialogOpen"
            :app="{ ...data, depots: visibleDepots }"
            :selected-depot-ids="selectedDepotIds"
            :custom-manifest-targets="dialogManifestTargets"
            :historical-build="dialogHistoricalBuild"
            @update:open="setDownloadDialogOpen"
            @update:selected-depot-ids="correctSelectedDepots"
            @download-started="focusDownloadQueue"
          />

          <RemoveLibraryEntryDialog
            :open="removeDialogOpen"
            :app-name="data.name"
            :removing="removeMutation.isLoading.value"
            :error="removeError"
            :removes-cold-client="coldClientRemovalMayApply"
            @update:open="removeDialogOpen = $event"
            @confirm="removeFromLibrary"
          />

          <RemoveColdClientDialog
            :open="removeColdClientDialogOpen"
            :app-name="data.name"
            :removing="removeColdClientMutation.isLoading.value"
            :error="removeColdClientError"
            @update:open="removeColdClientDialogOpen = $event"
            @confirm="removeColdClient"
          />

          <ColdClientSetupDialog
            v-if="data.installPath"
            :open="coldClientSetupOpen"
            :app-id="data.appId"
            :app-name="data.name"
            :install-path="data.installPath"
            @update:open="coldClientSetupOpen = $event"
          />
        </template>

        <CustomManifestDialog
          :open="customManifestDialogOpen"
          :removable="customManifestRemovable"
          :acquiring="customManifestAcquiring"
          :error="customManifestError"
          @update:open="customManifestDialogOpen = $event"
          @confirm="setCustomManifest"
          @remove="removeCustomManifest"
        />

        <GameSettingsDialog
          v-if="data.inLibrary && hasLocalInstallationActions"
          :key="data.appId"
          :open="gameSettingsOpen"
          :app-name="data.name"
          :verify-disabled="globalOperationBusy"
          :install-path-missing="data.installPathMissing"
          :forget-disabled="forgetInstallationDisabled"
          @update:open="gameSettingsOpen = $event"
          @verify="verifyGameFiles"
          @forget="forgetSavedInstallation"
        />
      </template>
    </AppDetailsQueryState>
  </div>
</template>
