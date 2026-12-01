import { z } from 'zod'
import { steamIdSchema, steamIdStringSchema } from '../../types/schemas.ts'
import type { ProductInfo, ProductInfoResult } from '../steam/types.ts'
import { ufsSchema } from './cloud-directories.ts'

const text = z.string().trim().catch('')
const flag = z
  .union([z.boolean(), z.literal([0, 1, '0', '1', 'true', 'false'])])
  .transform(
    (value) =>
      value === true || value === 1 || value === '1' || value === 'true',
  )
  .optional()
  .catch(undefined)
const uint32 = z
  .union([z.number(), z.string().regex(/^\d+$/u).transform(Number)])
  .pipe(z.number().int().min(0).max(0xffffffff))
  .optional()
  .catch(undefined)

const csv = text.transform((value) =>
  value.split(',').map((item) => item.trim()),
)
const appIds = z.union([
  steamIdSchema.transform((id) => [id]),
  csv.transform((values) =>
    values.flatMap((value) => {
      const parsed = steamIdStringSchema.safeParse(value)
      return parsed.success ? [parsed.data] : []
    }),
  ),
])
const keys = z.string()
const branch = z
  .object({
    description: text,
    pwdrequired: flag,
    buildid: uint32,
    timeupdated: uint32,
  })
  .optional()
  .catch(undefined)
const depot = z
  .object({
    dlcappid: appIds,
    config: z.object({ optionaldlc: appIds }).optional().catch(undefined),
  })
  .optional()
  .catch(undefined)
const controller = z
  .object({
    controller_type: text,
    enabled_branches: csv.optional(),
  })
  .optional()
  .catch(undefined)
const launch = z
  .object({
    config: z.object({ ownsdlc: appIds }).optional().catch(undefined),
  })
  .optional()
  .catch(undefined)
const common = z
  .object({
    name: text,
    languages: z.record(keys, flag).catch({}),
    supported_languages: z
      .record(keys, z.object({ supported: flag }).optional().catch(undefined))
      .catch({}),
  })
  .optional()
  .catch(undefined)
const config = z.object({
  launch: z.record(keys, launch).catch({}),
  steamcontrollerconfigdetails: z.record(keys, controller).catch({}),
  steamcontrollerconfigfileids: csv,
})
const depots = z.record(keys, z.json()).catch({})
const appMetadata = z.object({
  common,
  depots,
  config: config.catch(() => config.parse({})),
  steamcontrollerconfigfileids: csv,
  ufs: ufsSchema,
})

export type AppMetadata = z.infer<typeof appMetadata>

export function parseAppMetadata(product: ProductInfo): AppMetadata {
  return appMetadata.parse(product.appinfo)
}

export function supportedLanguages(app: AppMetadata): string[] {
  const legacy = Object.entries(app.common?.languages ?? {}).flatMap(
    ([name, enabled]) => (enabled ? [name] : []),
  )
  const supported = Object.entries(
    app.common?.supported_languages ?? {},
  ).flatMap(([name, details]) => (details?.supported ? [name] : []))
  const base = csv.parse(app.depots.baselanguages)
  const languages = new Set<string>()
  for (const rawName of [...legacy, ...supported, ...base]) {
    const name = rawName.toLowerCase()
    if (/^[a-z][a-z0-9_-]*$/u.test(name)) languages.add(name)
  }
  return [...languages]
}

const depotMap = z.object({ depots })

export function depotIds(products: ProductInfo[]): number[] {
  const ids = products.flatMap(({ appinfo }) =>
    Object.keys(depotMap.parse(appinfo).depots).flatMap((key) => {
      const parsed = steamIdStringSchema.safeParse(key)
      return parsed.success ? [parsed.data] : []
    }),
  )
  return [...new Set(ids)].sort((left, right) => left - right)
}

const branchMap = z.record(keys, branch).catch({})

export function branches(app: AppMetadata) {
  // VS26 supplies defaults for absent properties, including a missing public branch.
  return Object.entries(branchMap.parse(app.depots.branches))
    .flatMap(([name, branch]) =>
      branch
        ? [
            {
              name,
              description: branch.description || undefined,
              protected: branch.pwdrequired,
              build_id: branch.buildid,
              time_updated: branch.timeupdated,
            },
          ]
        : [],
    )
    .sort(
      (left, right) =>
        Number(right.name === 'public') - Number(left.name === 'public'),
    )
}

export function linkedDlcAppIds(app: AppMetadata, appId: number): number[] {
  const linkedDepots = Object.values(app.depots).flatMap((value) => {
    const info = depot.parse(value)
    return [...(info?.dlcappid ?? []), ...(info?.config?.optionaldlc ?? [])]
  })
  const launchIds = Object.values(app.config.launch).flatMap(
    (entry) => entry?.config?.ownsdlc ?? [],
  )
  return [...linkedDepots, ...launchIds].filter((id) => id !== appId)
}

const dlcCommon = z.object({ common })

export function dlcEntries(
  dlc: Pick<ProductInfoResult, 'listedDlcAppIds' | 'dlcProducts'>,
): string[] {
  const names = new Map(
    dlc.dlcProducts.map((product) => [
      product.appId,
      // DLC names are single-line INI values; don't let a name add a key.
      dlcCommon.parse(product.appinfo).common?.name.replace(/[\r\n\0]+/gu, ' '),
    ]),
  )
  return dlc.listedDlcAppIds.map((id) => `${id}=${names.get(id) ?? ''}`)
}
