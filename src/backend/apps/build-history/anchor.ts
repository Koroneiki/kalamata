import { z } from 'zod'
import {
  manifestIdSchema,
  steamIdStringSchema,
} from '../../../types/schemas.ts'
import type { ProductInfo } from '../../steam/types.ts'
import type { PublicBuildSnapshot } from '../../../types/build-history.ts'
import {
  historyEventId,
  type HistoryChange,
  type HistoryAnchor,
} from './model.ts'

const depotSchema = z
  .looseObject({
    config: z
      .object({
        oslist: z.string().nullable().default(null),
        language: z.string().nullable().default(null),
      })
      .prefault({}),
    manifests: z
      .object({
        public: z.object({ gid: manifestIdSchema }).nullable().default(null),
      })
      .prefault({}),
    dlcappid: steamIdStringSchema.nullable().default(null),
    depotfromapp: steamIdStringSchema.nullable().default(null),
    sharedinstall: z
      .union([
        z.literal('0'),
        z.literal('1'),
        z.literal(0),
        z.literal(1),
        z.boolean(),
      ])
      .transform((value) => value === '1' || value === 1 || value === true)
      .default(false),
  })
  .transform((depot) => ({
    manifestId: depot.manifests.public?.gid ?? null,
    platform: depot.config.oslist,
    language: depot.config.language,
    dlcAppId: depot.dlcappid,
    sharedAppId: depot.depotfromapp,
    sharedInstall: depot.sharedinstall,
  }))

const productDepotsSchema = z.looseObject({
  branches: z.object({ public: z.object({ buildid: manifestIdSchema }) }),
})

function readPublicBuild(product: ProductInfo) {
  if (product.missingToken || !('depots' in product.appinfo)) return null
  const parsed = productDepotsSchema.safeParse(product.appinfo.depots)
  const changeId = manifestIdSchema.safeParse(String(product.changenumber))
  if (!parsed.success || !changeId.success) return null
  const depots: HistoryAnchor['depots'] = []
  for (const [id, value] of Object.entries(parsed.data)) {
    const depotId = steamIdStringSchema.safeParse(id)
    if (!depotId.success) continue
    const result = depotSchema.safeParse(value)
    // Incomplete Steam data must not silently become absent metadata.
    if (!result.success) return null
    depots.push({
      depotId: depotId.data,
      ...result.data,
    })
  }
  return {
    changeId: changeId.data,
    buildId: parsed.data.branches.public.buildid,
    depots: depots.sort((a, b) => a.depotId - b.depotId),
  }
}

export function getCurrentPublicBuild(
  product: ProductInfo,
): PublicBuildSnapshot | null {
  const build = readPublicBuild(product)
  if (!build) return null
  const depots = build.depots.flatMap(({ manifestId, ...depot }) =>
    manifestId === null ? [] : [{ ...depot, manifestId }],
  )
  return depots.length ? { ...build, depots } : null
}

export function createHistoryAnchor(
  product: ProductInfo,
  changes: HistoryChange[],
  currentChangeId: string | null,
): HistoryAnchor | null {
  const build = readPublicBuild(product)
  if (!build) return null
  const matches = changes.filter((change) => change.changeId === build.changeId)
  // A header revision describes the end of this page. Without that provenance,
  // a reused changelist number cannot identify which dated event Steam matches.
  const change =
    currentChangeId === build.changeId
      ? changes.at(-1)
      : matches.length === 1
        ? matches[0]
        : null
  return change
    ? {
        changeId: change.changeId,
        eventId: historyEventId(change),
        buildId: build.buildId,
        depots: build.depots,
      }
    : null
}
