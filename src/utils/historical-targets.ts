import type { GameBuild, HistoricalDepot } from '../types/build-history'
import type {
  AppDetails,
  AppDepot,
  DepotManifestTarget,
  EligibleAppDepot,
} from '../types/rpc'

export function historicalTargets(
  app: AppDetails,
  selectedDepotIds: number[],
  build: GameBuild,
): DepotManifestTarget[] {
  if (!build.configuration)
    throw new Error(
      build.unresolvedReason ?? 'Build configuration is unresolved.',
    )
  if (!selectedDepotIds.length) throw new Error('Select depots first.')
  const targets = selectedDepotIds.flatMap((depotId) => {
    const historical = build.configuration!.depots.find(
      (depot) => depot.depotId === depotId,
    )
    if (!historical) return []
    const current = app.depots.find((depot) => depot.depotId === depotId)
    if (!historicalDepotSupported(app.appId, current, historical))
      throw new Error(
        `Depot ${depotId} has unsupported historical ownership, platform, or shared-depot metadata.`,
      )
    return [{ depotId, manifestId: historical.manifestId }]
  })
  // An empty intersection must not turn choosing a build into an uninstall.
  if (!targets.length)
    throw new Error('No selected depots exist in this build.')
  if (
    app.installedDepotIds.some(
      (id) =>
        !targets.some(({ depotId }) => depotId === id) &&
        !app.depots.some(
          (depot) =>
            depot.depotId === id &&
            depot.eligible &&
            depot.metadataSource !== 'installed',
        ),
    )
  )
    throw new Error(
      'Historical installation cannot silently remove hidden or ineligible installed depots.',
    )
  return targets
}

export function validateHistoricalDraft(
  app: AppDetails,
  selectedDepotIds: number[],
  manifestTargets: DepotManifestTarget[],
  build: GameBuild | undefined,
): void {
  if (!build) return
  const expected = historicalTargets(app, selectedDepotIds, build)
  // Unlike the initial selection, an accepted draft must not shrink or fall
  // back to current manifests if its saved targets stop matching the build.
  if (
    expected.length !== selectedDepotIds.length ||
    expected.length !== manifestTargets.length ||
    expected.some(
      (target) =>
        !manifestTargets.some(
          ({ depotId, manifestId }) =>
            depotId === target.depotId && manifestId === target.manifestId,
        ),
    )
  )
    throw new Error('Historical targets changed. Choose the build again.')
}

export function isBuildInstalled(app: AppDetails, build: GameBuild): boolean {
  const depots = build.configuration?.depots
  // Match committed content, not selection, current manifests, or pin state.
  return Boolean(
    depots &&
    app.installedDepotIds.length &&
    app.installedDepotIds.every((id) => {
      const installed = app.depots.find(({ depotId }) => depotId === id)
      return Boolean(
        installed?.installedManifestId &&
        depots.some(
          ({ depotId, manifestId }) =>
            depotId === id && manifestId === installed.installedManifestId,
        ),
      )
    }),
  )
}

export function historicalDepotSupported(
  appId: number,
  current: AppDepot | undefined,
  historical: HistoricalDepot,
): current is EligibleAppDepot {
  return Boolean(
    current?.eligible &&
    current.metadataSource !== 'installed' &&
    historical.sharedAppId === null &&
    !historical.sharedInstall &&
    current.ownerAppId === (historical.dlcAppId ?? appId) &&
    current.group === (historical.dlcAppId === null ? 'Base Game' : 'DLC') &&
    normalizeRestriction(current.platform) ===
      normalizeRestriction(historical.platform) &&
    normalizeRestriction(current.language) ===
      normalizeRestriction(historical.language),
  )
}

function normalizeRestriction(value: string | null) {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .sort()
    .join(',')
}

export async function prepareHistoricalTargets(
  app: AppDetails,
  selectedDepotIds: number[],
  build: GameBuild,
  acquire: (appId: number, depots: EligibleAppDepot[]) => Promise<void>,
) {
  const targets = historicalTargets(app, selectedDepotIds, build)
  // Reuse the approval policy, but never request a current manifest as a fallback.
  const depots = targets.map(({ depotId, manifestId }) => {
    const depot = app.depots.find(
      (depot): depot is EligibleAppDepot =>
        depot.depotId === depotId && depot.eligible,
    )!
    return { ...depot, manifestId, manifestStatus: 'missing' as const }
  })
  await acquire(app.appId, depots)
  return targets
}
