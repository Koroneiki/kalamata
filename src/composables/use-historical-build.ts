import { ref, watch } from 'vue'
import { useDepotResourceAcquisition } from './use-depot-resource-acquisition'
import { useDepotOperationDraftStore } from '@/stores/depot-operation-drafts'
import {
  historicalTargets,
  prepareHistoricalTargets,
} from '@/utils/historical-targets'
import type { AppDetails } from '@/types/rpc'
import type { GameBuild } from '@/types/build-history'

export function useHistoricalBuild(options: {
  app: () => AppDetails | undefined
  selectedDepotIds: () => number[]
  busy: () => boolean
  confirm: () => void
}) {
  const acquiring = ref(false)
  const acquiringBuildId = ref<string | null>(null)
  const error = ref('')
  const resources = useDepotResourceAcquisition()
  const drafts = useDepotOperationDraftStore()
  watch(
    () => options.app()?.appId,
    () => {
      error.value = ''
    },
  )

  async function useBuild(build: GameBuild) {
    const app = options.app()
    if (!app?.inLibrary || options.busy() || acquiring.value) return
    const ids = [...options.selectedDepotIds()]
    acquiring.value = true
    acquiringBuildId.value = build.buildId
    error.value = ''
    try {
      const targets = await prepareHistoricalTargets(
        app,
        ids,
        build,
        resources.acquireRequiredResources,
      )
      if (options.app()?.appId !== app.appId) return
      if (
        options.busy() ||
        JSON.stringify(ids) !== JSON.stringify(options.selectedDepotIds())
      )
        throw new Error(
          'Selection changed while acquiring resources. Choose the build again.',
        )
      historicalTargets(options.app()!, ids, build)
      drafts.setHistoricalTargets(
        app.appId,
        targets.map(({ depotId }) => depotId),
        targets,
        build,
      )
      options.confirm()
    } catch (cause) {
      if (options.app()?.appId === app.appId)
        error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      acquiring.value = false
      acquiringBuildId.value = null
    }
  }
  return { acquiring, acquiringBuildId, error, useBuild }
}
