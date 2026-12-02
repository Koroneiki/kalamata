<script setup lang="ts">
import { useMutation, useQueryCache } from '@pinia/colada'
import {
  Check,
  Download,
  ExternalLink,
  FolderOpen,
  LoaderCircle,
  RefreshCw,
  Trash2,
  X,
} from '@lucide/vue'
import { computed, ref, watch } from 'vue'

import {
  openUserDataFolder as requestOpenUserDataFolder,
  openExternalUrl,
  updateSettings,
} from '@/api/settings'
import {
  installApplicationUpdate,
  refreshApplicationUpdate,
} from '@/api/application-update'
import {
  checkColdClientDependencyUpdates,
  openColdClientLoginDirectory,
  removeColdClientDependency,
  updateColdClientDependencies,
} from '@/api/cold-client'
import SettingsCheckboxRow from '@/components/forms/SettingsCheckboxRow.vue'
import SteamSettingsPanel from '@/components/forms/SteamSettingsPanel.vue'
import ChangelogButton from '@/components/shared/ChangelogButton.vue'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  applicationUpdateQueryKey,
  hubcapUsageQueryKey,
  coldClientDependenciesQueryKey,
  coldClientDependencyUpdateMutationKey,
  coldClientQueryKeys,
  settingsQueryKey,
  useApplicationUpdateQuery,
  useColdClientDependenciesQuery,
  useHubcapUsageQuery,
  useSettingsQuery,
} from '@/composables/queries'
import { invalidateResourceAcquisitions } from '@/composables/resource-acquisition-cache'
import { cn } from '@/lib/utils'
import { useBackgroundDownloadsStore } from '@/stores/background-downloads'
import type { AppSettings, DepotPlatform } from '@/types/rpc'
import type {
  ColdClientDependencyId,
  ColdClientDependencyItemStatus,
} from '@/types/cold-client'
import { depotPlatforms } from '@/utils/depots'

const queryCache = useQueryCache()
const downloads = useBackgroundDownloadsStore()
const { data: settings, error, isPending } = useSettingsQuery()
const {
  data: hubcapUsage,
  isLoading: hubcapUsageLoading,
  isPending: hubcapUsagePending,
} = useHubcapUsageQuery()
const updateMutation = useMutation({ mutation: updateSettings })
const openFolderMutation = useMutation({ mutation: requestOpenUserDataFolder })
const openExternalUrlMutation = useMutation({ mutation: openExternalUrl })
const {
  data: applicationUpdate,
  error: applicationUpdateQueryError,
  isPending: applicationUpdatePending,
} = useApplicationUpdateQuery()
const installApplicationUpdateMutation = useMutation({
  mutation: installApplicationUpdate,
})
const refreshApplicationUpdateMutation = useMutation({
  mutation: refreshApplicationUpdate,
})
const {
  data: coldClientDependencies,
  error: coldClientQueryError,
  isPending: coldClientPending,
} = useColdClientDependenciesQuery()
const checkColdClientMutation = useMutation({
  mutation: checkColdClientDependencyUpdates,
})
const updateColdClientMutation = useMutation({
  key: coldClientDependencyUpdateMutationKey,
  mutation: updateColdClientDependencies,
  onSettled: async () => {
    await Promise.allSettled([
      queryCache.invalidateQueries({
        key: coldClientDependenciesQueryKey,
        exact: true,
      }),
      queryCache.invalidateQueries({ key: coldClientQueryKeys.all }),
    ])
  },
})
const removeColdClientMutation = useMutation({
  mutation: removeColdClientDependency,
})
const openLoginFolderMutation = useMutation({
  mutation: openColdClientLoginDirectory,
})
const mutationError = ref('')
const coldClientMutationError = ref('')
const applicationUpdateMutationError = ref('')
const hubcapApiKeyDraft = ref('')
const hubcapKeyFocused = ref(false)
const hubcapApiKeysUrl = 'https://hubcapmanifest.com/api-keys'
const hubcapUsageLabels = {
  'missing-key': 'No key configured',
  'invalid-key': 'Key invalid',
  'stats-unavailable': 'Usage unavailable',
} as const
const hasError = computed(() =>
  Boolean(
    error.value ||
    mutationError.value ||
    coldClientQueryError.value ||
    coldClientMutationError.value ||
    applicationUpdateQueryError.value ||
    applicationUpdateMutationError.value,
  ),
)
const errorMessage = computed(
  () =>
    mutationError.value ||
    coldClientMutationError.value ||
    applicationUpdateMutationError.value ||
    error.value?.message ||
    coldClientQueryError.value?.message ||
    applicationUpdateQueryError.value?.message,
)
const dependencyLabels = {
  '7zip': '7-Zip extractor',
  gbe: 'GBE Fork',
  gse: 'GSE Tools',
} satisfies Record<ColdClientDependencyId, string>
const applicationDownloadBusy = computed(() =>
  downloads.jobs.some(
    (job) =>
      job.kind === 'application-update' &&
      (job.status === 'queued' || job.status === 'active'),
  ),
)
function dependencyDownloadBusy(dependencyId: ColdClientDependencyId) {
  return downloads.jobs.some(
    (job) =>
      job.key === `dependency:${dependencyId}` &&
      (job.status === 'queued' || job.status === 'active'),
  )
}
const coldClientBusy = computed(
  () =>
    checkColdClientMutation.isLoading.value ||
    updateColdClientMutation.isLoading.value ||
    removeColdClientMutation.isLoading.value ||
    openLoginFolderMutation.isLoading.value,
)
const hubcapUsageText = computed(() => {
  if (!settings.value?.hubcapApiKey) return 'No key configured'
  if (hubcapUsagePending.value || hubcapUsageLoading.value)
    return 'Checking Hubcap usage…'
  const result = hubcapUsage.value
  if (result?.status === 'available')
    return `${result.usage.dailyUsage} / ${result.usage.dailyLimit} Hubcap requests today`
  return result ? hubcapUsageLabels[result.status] : 'No key configured'
})

watch(
  () => settings.value?.hubcapApiKey,
  (apiKey) => {
    if (!hubcapKeyFocused.value) hubcapApiKeyDraft.value = apiKey ?? ''
  },
  { immediate: true },
)

const platformLabels = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
} satisfies Record<DepotPlatform, string>

type BooleanSettingKey =
  | 'automaticManifestAcquisition'
  | 'hideRedistributables'
  | 'hideUnknownDepots'
  | 'hideUnusedDepots'
  | 'hideUnavailableDepots'

function settingValue(key: BooleanSettingKey) {
  return settings.value?.[key]
}

function platformClass(platform: DepotPlatform) {
  return cn(
    'border-border hover:bg-accent/60 flex h-9 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm font-normal transition-colors',
    settings.value?.platforms.includes(platform) &&
      'border-primary/40 bg-primary/10 text-foreground',
    updateMutation.isLoading.value && 'pointer-events-none opacity-60',
  )
}

async function persist(next: AppSettings, optimistic = true) {
  const previous = settings.value
  mutationError.value = ''
  if (optimistic) queryCache.setQueryData(settingsQueryKey, next)
  try {
    const saved = await updateMutation.mutateAsync(next)
    // Publish acquisition settings only after stale resource attempts are invalidated;
    // the library watcher can start preparing resources immediately.
    if (previous?.hubcapApiKey !== saved.hubcapApiKey) {
      invalidateResourceAcquisitions(queryCache)
    }
    if (
      previous &&
      !previous.automaticManifestAcquisition &&
      saved.automaticManifestAcquisition
    )
      invalidateResourceAcquisitions(queryCache)
    queryCache.setQueryData(settingsQueryKey, saved)
    return true
  } catch (error) {
    if (optimistic && previous)
      queryCache.setQueryData(settingsQueryKey, previous)
    mutationError.value = error instanceof Error ? error.message : String(error)
    return false
  }
}

async function saveHubcapApiKey() {
  if (!settings.value || updateMutation.isLoading.value) return
  const apiKey = hubcapApiKeyDraft.value.trim()
  if (apiKey === settings.value.hubcapApiKey) return
  if (!(await persist({ ...settings.value, hubcapApiKey: apiKey }, false)))
    return
  hubcapApiKeyDraft.value = apiKey
  await queryCache.invalidateQueries({ key: hubcapUsageQueryKey, exact: true })
}

function handleHubcapKeyBlur() {
  hubcapKeyFocused.value = false
  void saveHubcapApiKey()
}

function setPlatform(platform: DepotPlatform, active: boolean) {
  if (!settings.value) return
  const next = new Set(settings.value.platforms)
  if (active) next.add(platform)
  else next.delete(platform)
  void persist({
    ...settings.value,
    platforms: depotPlatforms.filter((item) => next.has(item)),
  })
}

function setHideRedistributables(value: boolean | 'indeterminate') {
  if (!settings.value || value === 'indeterminate') return
  void persist({ ...settings.value, hideRedistributables: value })
}

function setAutomaticManifestAcquisition(value: boolean | 'indeterminate') {
  if (!settings.value || value === 'indeterminate') return
  // Cache updates trigger acquisition, so publish this only after persistence succeeds.
  void persist(
    { ...settings.value, automaticManifestAcquisition: value },
    false,
  )
}

function setHideUnknownDepots(value: boolean | 'indeterminate') {
  if (!settings.value || value === 'indeterminate') return
  void persist({ ...settings.value, hideUnknownDepots: value })
}

function setHideUnusedDepots(value: boolean | 'indeterminate') {
  if (!settings.value || value === 'indeterminate') return
  void persist({ ...settings.value, hideUnusedDepots: value })
}

function setHideUnavailableDepots(value: boolean | 'indeterminate') {
  if (!settings.value || value === 'indeterminate') return
  void persist({ ...settings.value, hideUnavailableDepots: value })
}

async function openUserDataFolder() {
  mutationError.value = ''
  try {
    await openFolderMutation.mutateAsync()
  } catch (error) {
    mutationError.value = error instanceof Error ? error.message : String(error)
  }
}

async function openHubcapApiKeys() {
  mutationError.value = ''
  try {
    await openExternalUrlMutation.mutateAsync(hubcapApiKeysUrl)
  } catch (error) {
    mutationError.value = error instanceof Error ? error.message : String(error)
  }
}

function dependencyStatusLabel(item: ColdClientDependencyItemStatus) {
  if (item.status === 'check-failed') return 'Check failed'
  if (item.status === 'update-available') return 'Update available'
  if (item.status === 'missing') return 'Not installed'
  return 'Current'
}

function dependencyVersionText(item: ColdClientDependencyItemStatus) {
  if (!item.currentTag) return item.availableTag ?? 'Version unavailable'
  if (item.availableTag && item.availableAssetId !== item.currentAssetId) {
    return `${item.currentTag} installed · ${item.availableTag} available`
  }
  return `${item.currentTag} installed`
}

async function checkColdClientDependencies() {
  coldClientMutationError.value = ''
  try {
    const status = await checkColdClientMutation.mutateAsync()
    queryCache.setQueryData(coldClientDependenciesQueryKey, status)
  } catch (error) {
    coldClientMutationError.value =
      error instanceof Error ? error.message : String(error)
  }
}

async function downloadColdClientDependency(
  dependencyId: ColdClientDependencyId,
) {
  coldClientMutationError.value = ''
  try {
    const status = await updateColdClientMutation.mutateAsync([dependencyId])
    queryCache.setQueryData(coldClientDependenciesQueryKey, status)
  } catch (error) {
    coldClientMutationError.value =
      error instanceof Error ? error.message : String(error)
  }
}

async function removeDependency(dependencyId: ColdClientDependencyId) {
  coldClientMutationError.value = ''
  try {
    const status = await removeColdClientMutation.mutateAsync(dependencyId)
    queryCache.setQueryData(coldClientDependenciesQueryKey, status)
    await queryCache.invalidateQueries({ key: coldClientQueryKeys.all })
  } catch (error) {
    coldClientMutationError.value =
      error instanceof Error ? error.message : String(error)
  }
}

async function openColdClientLoginFolder() {
  coldClientMutationError.value = ''
  try {
    await openLoginFolderMutation.mutateAsync()
  } catch (error) {
    coldClientMutationError.value =
      error instanceof Error ? error.message : String(error)
  }
}

async function installUpdate() {
  applicationUpdateMutationError.value = ''
  try {
    await installApplicationUpdateMutation.mutateAsync()
  } catch (error) {
    applicationUpdateMutationError.value =
      error instanceof Error ? error.message : String(error)
  }
}

async function checkApplicationUpdateAgain() {
  applicationUpdateMutationError.value = ''
  try {
    const status = await refreshApplicationUpdateMutation.mutateAsync()
    queryCache.setQueryData(applicationUpdateQueryKey, status)
  } catch (error) {
    applicationUpdateMutationError.value =
      error instanceof Error ? error.message : String(error)
  }
}
</script>

<template>
  <main class="mx-auto w-full max-w-xl px-4 py-6 sm:px-8 sm:py-10">
    <h1 class="text-lg font-semibold">Settings</h1>

    <section
      class="border-border bg-card mt-6 overflow-hidden rounded-xl border"
      :aria-busy="isPending"
    >
      <div class="p-4 sm:p-5">
        <h2 class="text-sm font-medium">Show platform depots</h2>
        <div v-if="settings" class="mt-3 flex flex-wrap gap-2">
          <Label
            v-for="platform in depotPlatforms"
            :key="platform"
            :for="`platform-${platform}`"
            :class="platformClass(platform)"
          >
            <Checkbox
              :id="`platform-${platform}`"
              class="border-muted-foreground/70"
              :model-value="settings.platforms.includes(platform)"
              :disabled="updateMutation.isLoading.value"
              @update:model-value="setPlatform(platform, $event === true)"
            />
            {{ platformLabels[platform] }}
          </Label>
        </div>
        <div v-else class="mt-3 flex gap-2" aria-label="Loading platforms">
          <Skeleton class="h-9 w-24" />
          <Skeleton class="h-9 w-24" />
          <Skeleton class="h-9 w-24" />
        </div>
      </div>

      <SettingsCheckboxRow
        id="automatic-manifest-acquisition"
        label="Automatically acquire depot keys and latest manifests"
        :model-value="settingValue('automaticManifestAcquisition')"
        :disabled="updateMutation.isLoading.value"
        @update:model-value="setAutomaticManifestAcquisition"
      />
      <div class="border-border border-t p-4 sm:p-5">
        <div class="flex items-center justify-between gap-2">
          <Label for="hubcap-api-key">Hubcap API key</Label>
          <Button
            variant="ghost"
            size="icon-sm"
            :disabled="openExternalUrlMutation.isLoading.value"
            aria-label="Open Hubcap API keys"
            title="Open Hubcap API keys"
            @click="openHubcapApiKeys"
          >
            <ExternalLink aria-hidden="true" />
          </Button>
        </div>
        <Input
          id="hubcap-api-key"
          v-model="hubcapApiKeyDraft"
          class="mt-2"
          type="password"
          autocomplete="off"
          :disabled="!settings || updateMutation.isLoading.value"
          aria-describedby="hubcap-api-key-status"
          @focus="hubcapKeyFocused = true"
          @blur="handleHubcapKeyBlur"
          @keydown.enter.prevent="saveHubcapApiKey"
        />
        <p
          id="hubcap-api-key-status"
          class="text-muted-foreground mt-1.5 text-xs"
        >
          {{ hubcapUsageText }}
        </p>
      </div>
      <SettingsCheckboxRow
        id="hide-redistributables"
        label="Hide redistributables"
        :model-value="settingValue('hideRedistributables')"
        :disabled="updateMutation.isLoading.value"
        @update:model-value="setHideRedistributables"
      />
      <SettingsCheckboxRow
        id="hide-unknown-depots"
        label="Hide unknown depots"
        :model-value="settingValue('hideUnknownDepots')"
        :disabled="updateMutation.isLoading.value"
        @update:model-value="setHideUnknownDepots"
      />
      <SettingsCheckboxRow
        id="hide-unused-depots"
        label="Hide unused depots"
        :model-value="settingValue('hideUnusedDepots')"
        :disabled="updateMutation.isLoading.value"
        @update:model-value="setHideUnusedDepots"
      />
      <SettingsCheckboxRow
        id="hide-unavailable-depots"
        label="Hide unavailable depots"
        :model-value="settingValue('hideUnavailableDepots')"
        :disabled="updateMutation.isLoading.value"
        @update:model-value="setHideUnavailableDepots"
      />
    </section>

    <SteamSettingsPanel :dependencies="coldClientDependencies" />

    <section
      class="border-border bg-card mt-6 overflow-hidden rounded-xl border"
      :aria-busy="coldClientPending || coldClientBusy"
    >
      <div class="p-4 sm:p-5">
        <h2 class="text-sm font-medium">ColdClient dependencies</h2>
      </div>

      <div v-if="coldClientPending" class="border-border border-t p-4 sm:p-5">
        <div class="space-y-3" aria-label="Loading ColdClient dependencies">
          <Skeleton v-for="index in 3" :key="index" class="h-10 w-full" />
        </div>
      </div>

      <div
        v-else-if="coldClientDependencies && !coldClientDependencies.supported"
        class="border-border text-muted-foreground border-t p-4 text-sm sm:p-5"
      >
        ColdClient setup is available only in the Windows build.
      </div>

      <template v-else-if="coldClientDependencies">
        <div class="border-border divide-border divide-y border-t">
          <div
            v-for="item in coldClientDependencies.dependencies"
            :key="item.dependencyId"
            class="flex min-w-0 flex-wrap items-start justify-between gap-3 px-4 py-3 sm:flex-nowrap sm:px-5"
          >
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <p class="text-sm font-medium">
                  {{ dependencyLabels[item.dependencyId] }}
                </p>
                <Tooltip v-if="item.dependencyId === 'gse'">
                  <TooltipTrigger as-child>
                    <Badge
                      as="span"
                      role="img"
                      tabindex="0"
                      :variant="
                        coldClientDependencies.loginFileExists
                          ? 'secondary'
                          : 'destructive'
                      "
                      class="gap-1"
                      :aria-label="
                        coldClientDependencies.loginFileExists
                          ? 'GSE Tools login file present'
                          : 'GSE Tools login file missing'
                      "
                    >
                      <Check
                        v-if="coldClientDependencies.loginFileExists"
                        class="size-3"
                        aria-hidden="true"
                      />
                      <X v-else class="size-3" aria-hidden="true" />
                      Login
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    Indicates whether my_login.txt is present.
                  </TooltipContent>
                </Tooltip>
              </div>
              <p
                class="text-muted-foreground mt-0.5 truncate text-xs tabular-nums"
              >
                {{ dependencyVersionText(item) }}
              </p>
              <p v-if="item.error" class="text-destructive mt-1 text-xs">
                {{ item.error }}
              </p>
            </div>
            <div class="ml-auto flex shrink-0 items-center gap-2">
              <Button
                v-if="item.dependencyId === 'gse'"
                variant="outline"
                size="sm"
                :disabled="
                  !coldClientDependencies.loginDirectory || coldClientBusy
                "
                @click="openColdClientLoginFolder"
              >
                <FolderOpen aria-hidden="true" />
                Open Folder
              </Button>
              <Badge
                :variant="
                  item.status === 'check-failed' ? 'destructive' : 'secondary'
                "
              >
                {{ dependencyStatusLabel(item) }}
              </Badge>
              <LoaderCircle
                v-if="dependencyDownloadBusy(item.dependencyId)"
                class="size-4 animate-spin"
                role="status"
                :aria-label="`Downloading ${dependencyLabels[item.dependencyId]}`"
              />
              <Button
                v-else-if="item.status === 'missing'"
                variant="outline"
                size="icon-sm"
                :disabled="coldClientBusy"
                :aria-label="`Download ${dependencyLabels[item.dependencyId]}`"
                @click="downloadColdClientDependency(item.dependencyId)"
              >
                <Download aria-hidden="true" />
              </Button>
              <Button
                v-if="item.currentAssetId !== null"
                variant="ghost"
                size="icon-sm"
                :disabled="
                  coldClientBusy || dependencyDownloadBusy(item.dependencyId)
                "
                :aria-label="`Remove ${dependencyLabels[item.dependencyId]}`"
                @click="removeDependency(item.dependencyId)"
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </div>
          </div>
        </div>

        <div class="border-border border-t p-4 sm:p-5">
          <div class="flex flex-wrap gap-2">
            <Button
              variant="outline"
              :disabled="coldClientBusy"
              @click="checkColdClientDependencies"
            >
              <RefreshCw aria-hidden="true" />
              Check again
            </Button>
          </div>
        </div>
      </template>
    </section>

    <Button
      variant="outline"
      class="mt-4"
      :disabled="openFolderMutation.isLoading.value"
      @click="openUserDataFolder"
    >
      <FolderOpen aria-hidden="true" />
      Open user data folder
    </Button>

    <section
      class="border-border bg-card mt-6 overflow-hidden rounded-xl border"
      :aria-busy="
        applicationUpdatePending ||
        installApplicationUpdateMutation.isLoading.value
      "
    >
      <div class="flex flex-wrap items-center justify-between gap-2 p-4 sm:p-5">
        <h2 class="text-sm font-medium">Application updates</h2>
        <ChangelogButton />
      </div>

      <div
        v-if="applicationUpdatePending"
        class="border-border border-t p-4 sm:p-5"
        aria-label="Checking for application updates"
      >
        <Skeleton class="h-10 w-full" />
      </div>

      <div
        v-else
        class="border-border flex min-w-0 flex-wrap items-center justify-between gap-3 border-t px-4 py-3 sm:flex-nowrap sm:px-5"
      >
        <div class="min-w-0">
          <p class="text-sm font-medium">Kalamata</p>
          <p
            v-if="applicationUpdate"
            class="text-muted-foreground mt-0.5 text-xs tabular-nums"
          >
            v{{ applicationUpdate.currentVersion }} installed<span
              v-if="applicationUpdate.availableVersion"
            >
              · v{{ applicationUpdate.availableVersion }} available</span
            >
          </p>
          <p v-else class="text-destructive mt-0.5 text-xs">
            Update status unavailable
          </p>
        </div>

        <div class="ml-auto flex shrink-0 items-center gap-2">
          <Badge
            :variant="
              applicationUpdate && !applicationUpdate.error
                ? 'secondary'
                : 'destructive'
            "
          >
            {{
              applicationUpdate?.error
                ? 'Update failed'
                : applicationUpdate?.ready
                  ? 'Ready to install'
                  : applicationUpdate?.availableVersion
                    ? 'Downloading update'
                    : applicationUpdate?.checking
                      ? 'Checking'
                      : applicationUpdate
                        ? 'Current'
                        : 'Check failed'
            }}
          </Badge>
          <Button
            v-if="applicationUpdate?.error"
            variant="outline"
            size="icon-sm"
            :disabled="refreshApplicationUpdateMutation.isLoading.value"
            aria-label="Check application update again"
            @click="checkApplicationUpdateAgain"
          >
            <RefreshCw aria-hidden="true" />
          </Button>
          <LoaderCircle
            v-if="applicationUpdate?.checking || applicationDownloadBusy"
            class="size-4 animate-spin"
            role="status"
            aria-label="Checking or downloading application update"
          />
          <Button
            v-if="applicationUpdate?.ready"
            size="sm"
            :disabled="installApplicationUpdateMutation.isLoading.value"
            @click="installUpdate"
          >
            <RefreshCw aria-hidden="true" />
            {{
              installApplicationUpdateMutation.isLoading.value
                ? 'Installing…'
                : `Install v${applicationUpdate.availableVersion}`
            }}
          </Button>
        </div>
      </div>
      <p
        v-if="applicationUpdate?.error"
        class="text-destructive px-4 pb-3 text-sm sm:px-5"
        role="alert"
      >
        {{ applicationUpdate.error }}
      </p>
    </section>

    <p v-if="hasError" class="text-destructive mt-3 text-sm" role="alert">
      {{ errorMessage }}
    </p>
  </main>
</template>
