import type {
  AppDetails,
  DepotManifestTarget,
  DownloadQueueSnapshot,
  EligibleAppDepot,
  OperationState,
  PendingDownload,
} from '../types/rpc.ts'

export function reviewResources(
  app: AppDetails,
  selection: readonly number[],
  manifestTargets: readonly DepotManifestTarget[],
): EligibleAppDepot[] {
  const desired = new Set(selection)
  const installed = new Set(app.installedDepotIds)
  const overrides = new Map(
    manifestTargets.map(({ depotId, manifestId }) => [depotId, manifestId]),
  )
  const pureRemoval =
    desired.size < installed.size && selection.every((id) => installed.has(id))

  return app.depots.flatMap((depot): EligibleAppDepot[] => {
    if (!depot.eligible) return []
    const { depotId, installedManifestId } = depot
    // The preview compares against every installed depot, including removals.
    const publicTarget = depot.pinned || pureRemoval ? null : depot.manifestId
    const desiredTarget = desired.has(depotId)
      ? (overrides.get(depotId) ?? publicTarget)
      : null
    const manifestId = desiredTarget ?? installedManifestId
    if (!manifestId) return []
    return [
      manifestId === depot.manifestId
        ? depot
        : { ...depot, manifestId, manifestStatus: 'missing' },
    ]
  })
}

export function acceptedIntentAppIds(snapshot: DownloadQueueSnapshot) {
  const appIds = new Set([
    ...snapshot.pending.map(({ appId }) => appId),
    ...snapshot.repairRequiredAppIds,
  ])
  const operation = snapshot.operation
  if (
    operation.status === 'active' ||
    operation.status === 'paused' ||
    operation.status === 'resumable' ||
    operation.status === 'repair-required'
  )
    appIds.add(operation.appId)
  return appIds
}

export function isAppInDownloads(
  state: OperationState,
  pending: PendingDownload[],
  repairRequiredAppIds: number[],
  appId: number,
) {
  return (
    repairRequiredAppIds.includes(appId) ||
    pending.some((item) => item.appId === appId) ||
    (state.status !== 'idle' &&
      'appId' in state &&
      state.appId === appId &&
      ['active', 'paused', 'resumable', 'failed', 'repair-required'].includes(
        state.status,
      ))
  )
}

export function resolveAcceptedDesiredDepotIds(
  state: OperationState,
  pending: PendingDownload[],
  appId: number,
): number[] | null {
  const queued = pending.find(
    (item) => item.appId === appId && item.kind !== 'repair',
  )
  if (queued) return [...queued.desiredDepotIds]
  if (
    (state.status === 'active' ||
      state.status === 'paused' ||
      state.status === 'resumable') &&
    state.appId === appId &&
    state.kind !== 'repair'
  )
    return [...state.desiredDepotIds]
  return null
}
