import type {
  AppDetails,
  ApplicationOperationPreview,
  AvailableUpdateCandidate,
} from '../types/rpc.ts'

export function matchesAvailableUpdate(
  details: AppDetails,
  candidate: AvailableUpdateCandidate,
): boolean {
  const installed = new Set(details.installedDepotIds)
  if (
    !details.inLibrary ||
    installed.size !== candidate.installedDepotIds.length ||
    !candidate.installedDepotIds.every((id) => installed.has(id))
  )
    return false

  const expectedDepotIds = new Set(
    candidate.outdatedDepots.map(({ depotId }) => depotId),
  )
  for (const expected of candidate.outdatedDepots) {
    const depot = details.depots.find(
      (item) => item.depotId === expected.depotId,
    )
    if (
      !depot?.eligible ||
      !installed.has(depot.depotId) ||
      depot.pinned ||
      depot.installStatus !== 'outdated' ||
      depot.installedManifestId !== expected.installedManifestId ||
      depot.ownerAppId !== expected.ownerAppId ||
      depot.manifestId !== expected.targetManifestId
    )
      return false
  }
  return !details.depots.some(
    (depot) =>
      depot.eligible &&
      installed.has(depot.depotId) &&
      !depot.pinned &&
      depot.installStatus === 'outdated' &&
      depot.manifestId !== null &&
      !expectedDepotIds.has(depot.depotId),
  )
}

export function matchesAvailableUpdatePreview(
  preview: ApplicationOperationPreview,
  candidate: AvailableUpdateCandidate,
): boolean {
  // The planner reads Steam metadata again. Reject a newer target and any
  // add/remove caused by the installation changing during preparation.
  return (
    preview.depots.length === candidate.outdatedDepots.length &&
    candidate.outdatedDepots.every((expected) =>
      preview.depots.some(
        (depot) =>
          depot.depotId === expected.depotId &&
          depot.action === 'update' &&
          depot.currentManifestId === expected.installedManifestId &&
          depot.targetManifestId === expected.targetManifestId,
      ),
    )
  )
}
