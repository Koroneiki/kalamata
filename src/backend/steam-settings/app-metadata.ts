import { z } from 'zod'
import { steamIdSchema } from '../../types/schemas.ts'
import type { Fetcher } from '../shared/network-diagnostics.ts'
import type { ProductInfoService } from '../steam/product-info-service.ts'
import { parseSteamIds } from '../steam/steam-ids.ts'
import { StoreBrowseClient } from '../steam/store-browse-client.ts'
import type { ProductInfo } from '../steam/types.ts'
import { ufsSchema } from './cloud-directories.ts'
import { dlcFields, readDlcCatalog } from './dlc-ini.ts'
import { parseIni } from './ini.ts'
import { readSavedIni } from './saved-settings.ts'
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

const splitCsv = (value: string) => value.split(',').map((item) => item.trim())
const csv = text.transform(splitCsv)
const appIds = z.union([
  steamIdSchema.transform((id) => [id]),
  csv.transform(parseSteamIds),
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
    controller_type: z.string().trim().min(1),
    enabled_branches: z.string().transform(splitCsv).optional(),
  })
  .nullable()
  .catch(null)
const controllerFileIds = z
  .string()
  .transform((value) => (value.trim() ? splitCsv(value) : []))
  .nullable()
  .optional()
  .catch(null)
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
  steamcontrollerconfigdetails: z
    .record(keys, controller)
    .nullable()
    .optional()
    .catch(null),
  steamcontrollerconfigfileids: controllerFileIds,
})
const depots = z.record(keys, z.json()).catch({})
const appMetadata = z.object({
  common,
  depots,
  config: config
    .default({ launch: {} })
    .catch({ launch: {}, steamcontrollerconfigdetails: null }),
  steamcontrollerconfigfileids: controllerFileIds,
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
  dlc: ListedDlcInfo,
  existing: string | undefined,
  fetcher: Fetcher,
) {
  const { listedDlcAppIds, failedDlcAppIds } = dlc
  const [active, remembered] = existing
    ? await Promise.all([readSavedDlcNames(existing), readDlcCatalog(existing)])
    : [new Map<string, string>(), new Map<string, string>()]
  // The catalog retains names for removed assignments so regeneration cannot turn them back on.
  const enabled = listedDlcAppIds.filter(
    (id) => active.has(String(id)) || !remembered.has(String(id)),
  )
  const { entries, namesUnavailable } = await buildDlcLabels(
    { ...dlc, listedDlcAppIds: enabled },
    active,
    fetcher,
  )
  // Active assignments are enabled even if an earlier toggle left a remembered name.
  // Drop those names before a delisted assignment can disappear from the refreshed INI.
  const disabled = [...remembered].filter(([id]) => !active.has(id))
  return {
    entries,
    disabledCatalog: remembered.size
      ? `${JSON.stringify(Object.fromEntries(disabled))}\n`
      : undefined,
    warnings:
      failedDlcAppIds.length || namesUnavailable
        ? ['Some Steam DLC metadata was unavailable during generation.']
        : [],
  }
}

async function buildDlcLabels(
  { listedDlcAppIds, dlcProducts }: ListedDlcInfo,
  previous: ReadonlyMap<string, string>,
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
  return {
    entries: listedDlcAppIds.map((id) => {
      const name =
        names.get(id) ||
        storeNames?.get(id) ||
        previous.get(String(id)) ||
        `Unknown Steam app ${id}`
      return `${id}=${dlcLabel(name)}`
    }),
    namesUnavailable: unresolved.some((id) => !storeNames?.has(id)),
  }
}

function dlcLabel(name: string) {
  // Keep each DLC name on one INI line.
  const line = name.replace(/[\r\n\0]+/gu, ' ').trim()
  return line.includes('"') ? `'${line.replaceAll('"', '')}'` : line
}

async function readSavedDlcNames(existing: string) {
  const ini = await readSavedIni(existing, 'configs.app.ini')
  return new Map(
    dlcFields(parseIni(ini?.text ?? '')).map(({ key, value }) => [
      key,
      value.replaceAll('\0', ' '),
    ]),
  )
}
