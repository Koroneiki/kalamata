import type { HistoricalDepot } from '../types/build-history.ts'

type DepotCompatibility = {
  ownerAppId: number
  group: string
  platform: string | null
  language: string | null
  shared?: boolean
}

export function canRemoveDuringHistoricalInstall(
  appId: number,
  depot:
    | {
        group: string
        metadataSource?: string
        metadataAppId?: number
        shared?: boolean
      }
    | undefined,
) {
  // Build history covers the base app's product only, not depots published
  // independently by a DLC product or by the source of a shared depot.
  return (
    depot !== undefined &&
    !depot.shared &&
    depot.metadataSource !== 'installed' &&
    (depot.metadataAppId ?? appId) === appId &&
    (depot.group === 'Base Game' || depot.group === 'DLC')
  )
}

export function matchesHistoricalManifestTargets(
  depotIds: ReadonlySet<number>,
  historical: HistoricalDepot[],
  targets: { depotId: number; manifestId: string }[],
) {
  const expected = new Map(historical.map((depot) => [depot.depotId, depot]))
  return (
    expected.size > 0 &&
    depotIds.size === expected.size &&
    historical.length === expected.size &&
    targets.length === expected.size &&
    new Set(targets.map(({ depotId }) => depotId)).size === expected.size &&
    targets.every(
      ({ depotId, manifestId }) =>
        depotIds.has(depotId) &&
        expected.get(depotId)?.manifestId === manifestId,
    )
  )
}

export function matchesHistoricalDepot(
  appId: number,
  current: DepotCompatibility,
  historical: HistoricalDepot,
) {
  return (
    !current.shared &&
    historical.sharedAppId === null &&
    !historical.sharedInstall &&
    current.ownerAppId === (historical.dlcAppId ?? appId) &&
    current.group === (historical.dlcAppId === null ? 'Base Game' : 'DLC') &&
    normalizeRestriction(current.platform) ===
      normalizeRestriction(historical.platform) &&
    normalizeRestriction(current.language) ===
      normalizeRestriction(historical.language)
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
