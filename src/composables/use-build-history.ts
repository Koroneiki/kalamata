import { useMutation, useQuery, useQueryCache } from '@pinia/colada'
import { ref, watch } from 'vue'
import { appToast } from '@/lib/toast'
import { buildHistoryImportOutcome } from '@/utils/build-history-import'
import {
  getBuildHistory,
  importBuildHistory,
  importBuildHistoryFromSteamDb,
  refreshBuildHistory,
} from '@/api/build-history'

export function useBuildHistory(appId: () => number) {
  const cache = useQueryCache()
  const key = (id: number) => ['build-history', id] as const
  const history = useQuery(() => ({
    key: key(appId()),
    query: () => getBuildHistory(appId()),
    enabled: appId() > 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  }))
  const error = ref('')
  const refresh = useMutation({
    mutation: refreshBuildHistory,
    onSuccess: (_, id) =>
      cache.invalidateQueries({ key: key(id), exact: true }),
  })
  const importHistory = useMutation({
    mutation: ({ id, source }: { id: number; source: 'steamdb' | 'file' }) =>
      source === 'steamdb'
        ? importBuildHistoryFromSteamDb(id)
        : importBuildHistory(id),
    onSuccess: (builds, { id }) => {
      if (builds === null) return
      const outcome = buildHistoryImportOutcome(builds)
      appToast[outcome.variant](outcome.message)
      return cache.invalidateQueries({ key: key(id), exact: true })
    },
  })
  const visited = new Set<number>()

  async function runImport(source: 'steamdb' | 'file') {
    const id = appId()
    error.value = ''
    try {
      await importHistory.mutateAsync({ id, source })
    } catch (cause) {
      if (appId() === id)
        error.value = cause instanceof Error ? cause.message : String(cause)
    }
  }
  async function runRefresh() {
    const id = appId()
    error.value = ''
    try {
      await refresh.mutateAsync(id)
    } catch (cause) {
      if (appId() === id)
        error.value = cause instanceof Error ? cause.message : String(cause)
    }
  }
  watch(
    () => [appId(), history.data.value] as const,
    ([id, builds]) => {
      if (builds && !visited.has(id)) {
        visited.add(id)
        void runRefresh()
      }
    },
    { immediate: true },
  )
  watch(appId, () => {
    error.value = ''
  })
  return { history, refresh, importHistory, error, runImport, runRefresh }
}
