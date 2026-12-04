import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useDepotResourceAcquisition } from './use-depot-resource-acquisition'
import { useDepotOperationDraftStore } from '@/stores/depot-operation-drafts'
import {
  prepareHistoricalTargets,
  validateHistoricalDraft,
} from '@/utils/historical-targets'
import type { AppDetails, DepotManifestTarget } from '@/types/rpc'
import type { GameBuild } from '@/types/build-history'

export function useHistoricalBuild(options: {
  app: () => AppDetails | undefined
  selectedDepotIds: () => number[]
  busy: () => boolean
  confirm: () => void
}) {
  const pending = shallowRef<{ buildId: string }>()
  const acquiringBuildId = computed(() => pending.value?.buildId ?? null)
  const error = ref('')
  const resources = useDepotResourceAcquisition()
  const drafts = useDepotOperationDraftStore()
  onScopeDispose(() => {
    pending.value = undefined
  })
  watch(
    () => options.app()?.appId,
    () => {
      pending.value = undefined
      error.value = ''
    },
    { flush: 'sync' },
  )

  async function useBuild(build: GameBuild) {
    const app = options.app()
    if (!app?.inLibrary || options.busy() || pending.value) return
    const request = { buildId: build.buildId }
    const ids = [...options.selectedDepotIds()]
    pending.value = request
    error.value = ''
    try {
      const targets = await prepareHistoricalTargets(
        app,
        ids,
        build,
        resources.acquireRequiredResources,
      )
      if (pending.value === request) reviewPreparedBuild(ids, targets, build)
    } catch (cause) {
      if (pending.value === request)
        error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (pending.value === request) pending.value = undefined
    }
  }

  function reviewPreparedBuild(
    selection: number[],
    targets: DepotManifestTarget[],
    build: GameBuild,
  ) {
    const app = options.app()
    if (!app?.inLibrary || app.installPathMissing) return
    if (
      options.busy() ||
      JSON.stringify(selection) !== JSON.stringify(options.selectedDepotIds())
    )
      throw new Error(
        'Selection changed while acquiring resources. Choose the build again.',
      )
    const depotIds = targets.map(({ depotId }) => depotId)
    validateHistoricalDraft(app, depotIds, targets, build)
    drafts.setHistoricalTargets(app.appId, depotIds, targets, build)
    options.confirm()
  }

  return { acquiringBuildId, error, useBuild }
}
