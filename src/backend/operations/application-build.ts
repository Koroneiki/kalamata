import type { PublicBuildSnapshot } from '../../types/build-history.ts'
import type { ApplicationDepotInput } from '../depot/depot-download-service.ts'
import type { ApplicationPlanRequest } from './application-planner.ts'

export function plannedBuildId(appId: number, depots: ApplicationDepotInput[]) {
  const base = depots.filter(({ ownerAppId }) => ownerAppId === appId)
  const buildId = base[0]?.buildId
  return buildId && base.every((depot) => depot.buildId === buildId)
    ? buildId
    : null
}

export function assignPlannedBuilds(
  request: ApplicationPlanRequest,
  installed: ApplicationDepotInput[],
  desired: ApplicationDepotInput[],
  currentBuild: PublicBuildSnapshot | null,
) {
  const previous = new Map(installed.map((depot) => [depot.depotId, depot]))
  const base = desired.filter(({ ownerAppId }) => ownerAppId === request.appId)
  const buildId = currentTargetBuildId(request, base, previous, currentBuild)
  const fixed = new Map(
    request.fixedDesired?.map((depot) => [depot.depotId, depot]),
  )
  for (const depot of base) {
    const before = previous.get(depot.depotId)
    // A resumed/repair-fallback plan carries the provenance of its exact targets.
    const id = request.fixedDesired
      ? fixed.get(depot.depotId)?.buildId
      : (buildId ?? (sameDepot(before, depot) ? before?.buildId : undefined))
    if (id !== undefined) depot.buildId = id
  }
}

function currentTargetBuildId(
  request: ApplicationPlanRequest,
  base: ApplicationDepotInput[],
  previous: ReadonlyMap<number, ApplicationDepotInput>,
  currentBuild: PublicBuildSnapshot | null,
) {
  if (request.fixedDesired) return undefined
  if (request.historicalDepots) return request.historicalBuildId
  // A DLC-only change, repair, or a newer label for identical content does
  // not install a different base-game build.
  if (
    !currentBuild ||
    !base.some((depot) => !sameDepot(previous.get(depot.depotId), depot))
  )
    return undefined
  const manual = new Set(request.manifestTargets?.map(({ depotId }) => depotId))
  const published = new Map(
    currentBuild.depots.map(({ depotId, manifestId }) => [depotId, manifestId]),
  )
  return base.every(
    ({ depotId, manifestId }) =>
      !manual.has(depotId) && published.get(depotId) === manifestId,
  )
    ? currentBuild.buildId
    : undefined
}

function sameDepot(
  before: ApplicationDepotInput | undefined,
  after: ApplicationDepotInput,
) {
  return (
    before?.ownerAppId === after.ownerAppId &&
    before.manifestId === after.manifestId
  )
}
