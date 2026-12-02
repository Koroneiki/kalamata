import { z } from 'zod'
import { steamIdSchema, steamIdStringSchema } from '../../types/schemas.ts'
import type { Fetcher } from '../shared/network-diagnostics.ts'
import type { ProductInfoService } from '../steam/product-info-service.ts'
import { StoreBrowseClient } from '../steam/store-browse-client.ts'
import type { ProductInfo } from '../steam/types.ts'
import { ufsSchema } from './cloud-directories.ts'
import { readSavedSettingsFile, savedIniSection } from './saved-settings.ts'
import { steamMetadataTimeoutMs } from './steam-fetch.ts'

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

function parseIdList(values: Iterable<string>): number[] {
  const ids: number[] = []
  for (const value of values) {
    const parsed = steamIdStringSchema.safeParse(value.trim())
    if (parsed.success) ids.push(parsed.data)
  }
  return ids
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
type ListedDlcInfo = Awaited<ReturnType<ProductInfoService['getListedDlcInfo']>>

export async function buildDlcSettings(
  baseProduct: ProductInfo,
  dlc: ListedDlcInfo,
  existing: string | undefined,
  fetcher: Fetcher,
) {
  const { listedDlcAppIds, dlcProducts, failedDlcAppIds } = dlc
  const previous =
    existing && listedDlcAppIds.length
      ? await readSavedDlcSettings(existing)
      : undefined
  const { entries, storeUnavailable } = await buildDlcLabels(
    dlc,
    previous?.names,
    fetcher,
  )
  const depots = new Set(
    [baseProduct, ...dlcProducts].flatMap(({ appinfo }) =>
      parseIdList(Object.keys(depotMap.parse(appinfo).depots)),
    ),
  )
  // depots.txt has no DLC ownership information. Keep its known depot IDs
  // until Steam can resolve all listed DLC and we can rebuild it completely.
  if (previous && failedDlcAppIds.length)
    for (const id of previous.depots) depots.add(id)
  return {
    entries,
    depots: [...depots].sort((left, right) => left - right),
    warnings:
      failedDlcAppIds.length || storeUnavailable
        ? ['Some Steam DLC metadata was unavailable during generation.']
        : [],
  }
}

async function buildDlcLabels(
  { listedDlcAppIds, dlcProducts, failedDlcAppIds }: ListedDlcInfo,
  previous: ReadonlyMap<number, string> | undefined,
  fetcher: Fetcher,
) {
  const names = new Map(
    dlcProducts.map((product) => [
      product.appId,
      dlcCommon.parse(product.appinfo).common?.name,
    ]),
  )
  const unresolved = listedDlcAppIds.filter((id) => !names.get(id))
  const store = new StoreBrowseClient(fetcher)
  const storeNames = unresolved.length
    ? await store
        .getAppNames(unresolved, AbortSignal.timeout(steamMetadataTimeoutMs))
        .catch(() => undefined)
    : new Map<number, string>()
  const failedNames = new Set(storeNames ? failedDlcAppIds : unresolved)
  return {
    entries: listedDlcAppIds.map((id) => {
      const saved = failedNames.has(id) ? previous?.get(id) : undefined
      const name =
        names.get(id) ||
        storeNames?.get(id) ||
        saved ||
        `Unknown Steam app ${id}`
      return `${id}=${dlcLabel(name)}`
    }),
    storeUnavailable: !storeNames,
  }
}

function dlcLabel(name: string) {
  // Keep the value on one line and match the GSE preset's quote handling.
  const line = name.replace(/[\r\n\0]+/gu, ' ').trim()
  return line.includes('"') ? `'${line.replaceAll('"', '')}'` : line
}

async function readSavedDlcSettings(existing: string) {
  const [ini, depots] = await Promise.all([
    readSavedSettingsFile(existing, 'configs.app.ini'),
    readSavedSettingsFile(existing, 'depots.txt'),
  ])
  const names = new Map<number, string>()
  for (const line of savedIniSection(ini ?? '', 'app::dlcs')?.slice(1) ?? []) {
    const [key, ...value] = line.split('=')
    if (!key || !value.length) continue
    const id = steamIdStringSchema.safeParse(key.trim())
    if (id.success)
      names.set(id.data, value.join('=').trim().replaceAll('\0', ' '))
  }
  return { names, depots: parseIdList((depots ?? '').split(/\r?\n/u)) }
}
