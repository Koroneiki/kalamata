<script setup lang="ts">
import { computed, ref } from 'vue'

import DownloadDepotsDialog from '@/components/forms/DownloadDepotsDialog.vue'
import AvailableUpdateRow from '@/components/shared/AvailableUpdateRow.vue'
import AvailableUpdateScanStatus from '@/components/shared/AvailableUpdateScanStatus.vue'
import { useAvailableUpdates } from '@/composables/use-available-updates'
import { useOperationStore } from '@/stores/operation'
import type { AvailableUpdateCandidate } from '@/types/rpc'

const operation = useOperationStore()
const availableUpdates = useAvailableUpdates()
const reviewCandidate = ref<AvailableUpdateCandidate | null>(null)
const reviewDialogOpen = ref(false)
const emptyManifestTargets = new Map<number, string>()
const visibleCandidates = computed(() =>
  availableUpdates.candidates.value.filter(
    ({ app }) => !operation.isAppInDownloads(app.appId),
  ),
)
const hasScanFailure = computed(
  () =>
    Boolean(availableUpdates.scanError.value) ||
    availableUpdates.failures.value.length > 0,
)
const showCurrent = computed(
  () =>
    !availableUpdates.running.value &&
    !hasScanFailure.value &&
    visibleCandidates.value.length === 0,
)

function reviewUpdate(candidate: AvailableUpdateCandidate) {
  reviewCandidate.value = candidate
  reviewDialogOpen.value = true
}

function updateSubmitted() {
  const appId = reviewCandidate.value?.app.appId
  if (appId) void availableUpdates.invalidateApp(appId)
}
</script>

<template>
  <section class="mt-10" aria-labelledby="available-updates-heading">
    <AvailableUpdateScanStatus :candidate-count="visibleCandidates.length" />
    <ul class="divide-border divide-y" aria-label="Available updates">
      <AvailableUpdateRow
        v-for="candidate in visibleCandidates"
        :key="candidate.app.appId"
        :candidate="candidate"
        @review="reviewUpdate(candidate)"
      />
      <li
        v-if="showCurrent"
        class="text-muted-foreground py-5 text-sm"
        role="status"
      >
        Your installed apps are up to date
      </li>
    </ul>
  </section>
  <DownloadDepotsDialog
    v-if="reviewCandidate"
    :key="reviewCandidate.app.appId"
    :open="reviewDialogOpen"
    :app="reviewCandidate"
    :selected-depot-ids="reviewCandidate.installedDepotIds"
    :custom-manifest-targets="emptyManifestTargets"
    priority
    @update:open="reviewDialogOpen = $event"
    @available-update-changed="availableUpdates.refreshApp"
    @download-started="updateSubmitted"
  />
</template>
