import { z } from 'zod'
import {
  manifestIdSchema,
  steamIdStringSchema,
} from '../../../types/schemas.ts'
import type { ProductInfo } from '../../steam/types.ts'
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

export function createHistoryAnchor(
  product: ProductInfo,
  changes: HistoryChange[],
  currentChangeId: string | null,
): HistoryAnchor | null {
  if (product.missingToken || !('depots' in product.appinfo)) return null
  const revision = String(product.changenumber)
  const matches = changes.filter((change) => change.changeId === revision)
  // A header revision describes the end of this page. Without that provenance,
  // a reused changelist number cannot identify which dated event Steam matches.
  const change =
    currentChangeId === revision
      ? changes.at(-1)
      : matches.length === 1
        ? matches[0]
        : null
  if (!change) return null
  const parsed = productDepotsSchema.safeParse(product.appinfo.depots)
  if (!parsed.success) return null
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
    changeId: change.changeId,
    eventId: historyEventId(change),
    buildId: parsed.data.branches.public.buildid,
    depots: depots.sort((a, b) => a.depotId - b.depotId),
  }
}
