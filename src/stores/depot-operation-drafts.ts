import { defineStore } from 'pinia'
import { reactive } from 'vue'

import type { DepotManifestTarget } from '../types/rpc'
import type { GameBuild } from '../types/build-history'

interface DepotOperationDraft {
  depotIds: number[]
  manifestTargets: DepotManifestTarget[]
  historicalBuild?: GameBuild
}

function manualTargets(draft?: DepotOperationDraft) {
  return draft?.historicalBuild ? [] : (draft?.manifestTargets ?? [])
}

export function normalizeDepotDraftEdit(
  depotIds: number[],
  eligibleDepotIds: ReadonlySet<number>,
) {
  return depotIds.some((depotId) => eligibleDepotIds.has(depotId))
    ? depotIds
    : []
}

export const useDepotOperationDraftStore = defineStore(
  'depot-operation-drafts',
  () => {
    const drafts = reactive(new Map<number, DepotOperationDraft>())

    function get(appId: number) {
      return drafts.get(appId) ?? null
    }

    function editDepotIds(appId: number, depotIds: number[]) {
      const current = drafts.get(appId)
      const selected = new Set(depotIds)
      if (
        current?.historicalBuild &&
        current.depotIds.length === selected.size &&
        current.depotIds.every((id) => selected.has(id))
      )
        return
      drafts.set(appId, {
        depotIds: [...depotIds],
        // Manual edits replace a historical draft, never leave mixed old/current targets.
        manifestTargets: manualTargets(current).filter(({ depotId }) =>
          selected.has(depotId),
        ),
      })
    }

    function setManifestTarget(
      appId: number,
      baselineDepotIds: number[],
      target: DepotManifestTarget,
    ) {
      const current = drafts.get(appId) ?? {
        depotIds: [...baselineDepotIds],
        manifestTargets: [],
      }
      const depotIds = current.depotIds.includes(target.depotId)
        ? current.depotIds
        : [...current.depotIds, target.depotId]
      drafts.set(appId, {
        depotIds,
        manifestTargets: [
          ...manualTargets(current).filter(
            ({ depotId }) => depotId !== target.depotId,
          ),
          target,
        ],
      })
    }

    function setHistoricalTargets(
      appId: number,
      depotIds: number[],
      manifestTargets: DepotManifestTarget[],
      build: GameBuild,
    ) {
      if (
        depotIds.length !== manifestTargets.length ||
        new Set(depotIds).size !== depotIds.length ||
        depotIds.some(
          (id) =>
            manifestTargets.filter(({ depotId }) => depotId === id).length !==
            1,
        )
      )
        throw new Error(
          'Historical targets must cover the complete depot selection.',
        )
      drafts.set(appId, {
        depotIds: [...depotIds],
        manifestTargets: manifestTargets.map((target) => ({ ...target })),
        // Keep the chosen configuration so reopened drafts can be revalidated,
        // independently of history query refreshes or route lifetimes.
        historicalBuild: {
          ...build,
          configuration: build.configuration
            ? {
                ...build.configuration,
                depots: build.configuration.depots.map((depot) => ({
                  ...depot,
                })),
              }
            : null,
        },
      })
    }

    function removeManifestTarget(appId: number, depotId: number) {
      const current = drafts.get(appId)
      if (!current) return
      current.manifestTargets = manualTargets(current).filter(
        (target) => target.depotId !== depotId,
      )
      delete current.historicalBuild
    }

    function prune(appId: number, retainedDepotIds: ReadonlySet<number>) {
      const current = drafts.get(appId)
      if (!current) return
      // Historical intent must fail explicitly if metadata disappears, not shrink
      // into a partial rollback when a details query refreshes.
      if (current.historicalBuild) return
      const depotIds = current.depotIds.filter((depotId) =>
        retainedDepotIds.has(depotId),
      )
      const selected = new Set(depotIds)
      current.depotIds = depotIds
      current.manifestTargets = current.manifestTargets.filter(({ depotId }) =>
        selected.has(depotId),
      )
    }

    function clear(appId: number) {
      drafts.delete(appId)
    }

    return {
      get,
      editDepotIds,
      setManifestTarget,
      setHistoricalTargets,
      removeManifestTarget,
      prune,
      clear,
    }
  },
)
