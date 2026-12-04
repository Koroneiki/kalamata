import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { z } from 'zod'
import { steamIdSchema } from '../../types/schemas.ts'
import { encodeIni } from '../filesystem/ini-encoding.ts'
import { type Fetcher, networkFetch } from '../shared/network-diagnostics.ts'
import type { ProductInfoService } from '../steam/product-info-service.ts'
import type { SteamSession } from '../steam/steam-session.ts'
import {
  type AchievementFiles,
  achievementImagesPath,
  achievementTranslations,
  loadAchievementSettings,
} from './achievement-metadata.ts'
import {
  branches,
  buildDlcSettings,
  linkedDlcAppIds,
  parseAppMetadata,
  supportedLanguages,
} from './app-metadata.ts'
import { cloudDirectories } from './cloud-directories.ts'
import { loadControllerSettings } from './controller-metadata.ts'
import {
  controllerConfigLines,
  writeControllerSettings,
} from './controller-output.ts'
import {
  configFiles,
  copyDefaultAssets,
  type SteamSettingsDefaults,
} from './default-output.ts'
import { loadInventorySettings } from './inventory-metadata.ts'
import { publishSteamSettings } from './publication.ts'
import {
  iniOwnershipFile,
  readIniOwnership,
  refreshIni,
} from './refresh-ini.ts'
import { readSavedIni, readSavedSettingsFile } from './saved-settings.ts'
import {
  achievementProgress,
  loadStatsSettings,
  type SchemaAchievements,
  type StatsSchemaSource,
} from './stats-metadata.ts'

interface SteamSettingsOptions {
  dataRoot: string
  defaults: SteamSettingsDefaults
  products: Pick<ProductInfoService, 'getProductInfo' | 'getListedDlcInfo'>
  session: Pick<SteamSession, 'getClient'>
  fetcher?: Fetcher
  readStatsSchema?: StatsSchemaSource
  installedDepotIds: readonly number[]
}

export async function generateSteamSettings(
  appIdInput: number,
  outputParent: string,
  options: SteamSettingsOptions,
) {
  const appId = steamIdSchema.parse(appIdInput)
  return publishSteamSettings(
    outputParent,
    options.dataRoot,
    (next, destination) =>
      generateStagedSettings(appId, next, destination, options),
  )
}

async function generateStagedSettings(
  appId: number,
  next: string,
  steamSettingsDirectory: string,
  {
    defaults,
    products,
    session,
    fetcher = networkFetch,
    readStatsSchema,
    installedDepotIds,
  }: SteamSettingsOptions,
) {
  const existing = await existingSettingsForApp(steamSettingsDirectory, appId)
  const product = await products.getProductInfo(appId)
  const metadata = parseAppMetadata(product)
  const [dlcSettings, controller, achievements, stats, inventory] =
    await Promise.all([
      products
        .getListedDlcInfo(product, linkedDlcAppIds(metadata, appId))
        .then((dlc) => buildDlcSettings(dlc, existing, fetcher)),
      loadControllerSettings(metadata, session, fetcher),
      loadAchievementSettings(appId, fetcher),
      loadStatsSettings(appId, readStatsSchema, fetcher),
      loadInventorySettings(appId, session, fetcher),
    ])
  const { files, language } = appMetadataFiles(metadata, installedDepotIds)
  files.set('steam_appid.txt', `${appId}\n`)
  const sections = [
    ['[app::dlcs]', 'unlock_all=0', ...dlcSettings.entries],
    await controllerConfigLines(controller.mapping, existing),
    ...cloudDirectories(metadata.ufs),
  ]
  const previous = readIniOwnership(
    existing && (await readSavedSettingsFile(existing, iniOwnershipFile)),
  )
  const owned = new Map<string, string>()
  for (const [name, content] of configFiles(defaults, sections, language)) {
    const saved = existing ? await readSavedIni(existing, name) : undefined
    const refreshed = refreshIni(
      content,
      saved?.text,
      name === 'configs.app.ini' ? previous : undefined,
      owned,
    )
    files.set(name, saved ? encodeIni(refreshed, saved.encoding) : refreshed)
  }
  files.set(iniOwnershipFile, `${JSON.stringify(Object.fromEntries(owned))}\n`)
  // Only stage refreshed catalogs; absent ones are kept during publication.
  if (stats.json !== undefined) files.set('stats.json', stats.json)
  if (inventory.json !== undefined) files.set('items.json', inventory.json)

  await stageSettings(next, existing, {
    defaults,
    files,
    actionSets: controller.mapping?.actionSets,
    defaultItemsJson: inventory.defaultItemsJson,
    achievements: achievements.files,
    schemaAchievements: stats.achievements,
  })
  let statsStatus: 'generated' | 'retained' | 'unavailable' = 'unavailable'
  if (stats.json !== undefined) statsStatus = 'generated'
  else if (
    (await lstat(join(next, 'stats.json'), { throwIfNoEntry: false }))?.isFile()
  )
    statsStatus = 'retained'
  return {
    steamSettingsDirectory,
    stats: statsStatus,
    warnings: [
      ...dlcSettings.warnings,
      ...controller.warnings,
      ...achievements.warnings,
      ...stats.warnings,
      ...inventory.warnings,
    ],
  }
}

function appMetadataFiles(
  metadata: ReturnType<typeof parseAppMetadata>,
  installedDepotIds: readonly number[],
) {
  const languages = supportedLanguages(metadata)
  const appBranches = branches(metadata)
  const files = new Map<string, string | Buffer>()
  if (languages.length)
    files.set('supported_languages.txt', linesFile(languages))
  // GBE reports these depots as installed in this order.
  files.set('depots.txt', linesFile(installedDepotIds))
  if (appBranches.length)
    files.set('branches.json', `${JSON.stringify(appBranches, null, 2)}\n`)
  return {
    files,
    language:
      languages.find((language) => language === 'english') ??
      languages[0] ??
      'english',
  }
}

async function stageSettings(
  next: string,
  existing: string | undefined,
  settings: {
    defaults: SteamSettingsDefaults
    files: ReadonlyMap<string, string | Buffer>
    actionSets: ReadonlyMap<string, string> | undefined
    defaultItemsJson: string | undefined
    achievements: AchievementFiles | null | undefined
    schemaAchievements: SchemaAchievements | undefined
  },
) {
  for (const [path, content] of settings.files)
    await writeFile(join(next, path), content, { flag: 'wx' })
  const replacedAchievements = await stageAchievements(
    next,
    existing,
    settings.achievements,
    settings.schemaAchievements,
  )
  if (existing) {
    await preserveUnreplacedFiles(
      existing,
      next,
      settings.files,
      replacedAchievements,
    )
  }
  await writeAchievementImages(next, settings.achievements?.images)
  if (settings.actionSets)
    await writeControllerSettings(next, settings.actionSets)
  // A saved starting inventory may be user-edited; seed it only when absent.
  const defaultItemsPath = join(next, 'default_items.json')
  if (
    settings.defaultItemsJson &&
    !(await lstat(defaultItemsPath, { throwIfNoEntry: false }))
  )
    await writeFile(defaultItemsPath, settings.defaultItemsJson, { flag: 'wx' })
  await copyDefaultAssets(next, settings.defaults)
}

async function stageAchievements(
  next: string,
  existing: string | undefined,
  files: AchievementFiles | null | undefined,
  schema: SchemaAchievements | undefined,
) {
  if (files === undefined && !schema) return []
  const saved = existing ? await readSavedAchievements(existing) : undefined
  const replaced = files === undefined ? [] : replacedAchievementImages(saved)
  if (files === null) return ['achievements.json', ...replaced]
  // The signed-in schema can still enrich saved rows if the public refresh failed.
  const merged = files
    ? files.entries.map((entry) => {
        const previous = saved?.get(entry.name)
        return {
          ...mergeAchievement(entry, schema, previous, entry),
          unlock_percentage:
            entry.unlock_percentage ?? previous?.unlock_percentage,
        }
      })
    : saved &&
      Array.from(saved.values(), (entry) =>
        mergeAchievement(entry, schema, entry),
      )
  if (!merged) return []
  await writeFile(
    join(next, 'achievements.json'),
    `${JSON.stringify(merged, null, 2)}\n`,
    { flag: 'wx' },
  )
  return ['achievements.json', ...replaced]
}

function mergeAchievement(
  entry: { name: string },
  schema: SchemaAchievements | undefined,
  saved: z.infer<typeof savedAchievement> | undefined,
  community?: AchievementFiles['entries'][number],
) {
  const achievement = schema?.byName.get(entry.name)
  const { display } = achievement ?? {}
  const { name: localizedName, desc: localizedDescription } = display ?? {}
  const { displayName, description } = community ?? {}
  return {
    ...entry,
    displayName: mergeAchievementText(
      displayName,
      localizedName,
      saved?.displayName,
    ),
    description: mergeAchievementText(
      description,
      localizedDescription,
      saved?.description,
    ),
    progress: achievement
      ? achievement.progress
      : retainedProgress(saved, schema?.statNames),
  }
}

function retainedProgress(
  saved: z.infer<typeof savedAchievement> | undefined,
  statNames: ReadonlySet<string> | undefined,
) {
  const progress = saved?.progress
  if (!statNames) return progress
  // An omitted achievement is not evidence that its progress rule was removed.
  const rule = achievementProgress.safeParse(progress).data
  if (rule && statNames.has(rule.value.operand1)) return progress
}

async function writeAchievementImages(
  next: string,
  images: AchievementFiles['images'] | undefined,
) {
  if (!images?.size) return
  const directory = join(next, achievementImagesPath)
  const entry = await lstat(directory, { throwIfNoEntry: false })
  // Saved paths may be symlinks. Write only into the staged directory.
  if (entry && !entry.isDirectory())
    throw new Error(`Expected a directory at ${directory}`)
  if (!entry) await mkdir(directory)
  for (const [filename, content] of images) {
    const path = join(directory, filename)
    const previous = await lstat(path, { throwIfNoEntry: false })
    // An untracked image can be reused if identical; never overwrite it.
    if (previous?.isFile() && (await readFile(path)).equals(content)) continue
    await writeFile(path, content, { flag: 'wx' })
  }
}

function mergeAchievementText(
  english: string | undefined,
  localized: Record<string, string> | undefined,
  saved: SavedAchievementText | undefined,
) {
  const translations = localized ?? saved?.translations
  const title = english ?? saved?.english
  if (!translations) return title
  if (title === undefined) return translations
  // Prefer Community's English text, including the last known text on a failed refresh.
  return { ...translations, [englishLocaleKey(translations)]: title }
}

function englishLocaleKey(translations: Record<string, string>) {
  return (
    Object.keys(translations).find((key) => key.toLowerCase() === 'english') ??
    'english'
  )
}

interface SavedAchievementText {
  english?: string
  translations?: Record<string, string>
}

const savedText = z
  .union([
    z.string().transform((english): SavedAchievementText => ({ english })),
    achievementTranslations.transform((translations): SavedAchievementText => ({
      english: translations[englishLocaleKey(translations)],
      translations,
    })),
  ])
  .optional()
  .catch(undefined)
const savedIcon = z.string().optional().catch(undefined)
const savedAchievement = z.looseObject({
  name: z.string(),
  displayName: savedText,
  description: savedText,
  icon: savedIcon,
  icon_gray: savedIcon,
  progress: z.unknown().optional(),
  unlock_percentage: z.number().optional().catch(undefined),
})
const savedAchievements = z.array(savedAchievement)

function* replacedAchievementImages(
  saved: Map<string, z.infer<typeof savedAchievement>> | undefined,
) {
  // Older releases kept their whole icon set in this reserved subdirectory.
  yield 'img/kalamata-achievements'
  for (const entry of saved?.values() ?? []) {
    for (const path of [entry.icon, entry.icon_gray]) {
      if (path && /^img\/[^/\\]+\.(?:jpe?g|png)$/iu.test(path))
        yield path.toLowerCase()
    }
  }
}

async function readSavedAchievements(existing: string) {
  const json = await readSavedSettingsFile(existing, 'achievements.json')
  if (!json) return
  try {
    const entries = savedAchievements.safeParse(JSON.parse(json)).data
    if (entries) return new Map(entries.map((entry) => [entry.name, entry]))
  } catch {
    return undefined
  }
}

async function existingSettingsForApp(existing: string, appId: number) {
  const entry = await lstat(existing, { throwIfNoEntry: false })
  if (!entry) return
  if (!entry.isDirectory())
    throw new Error(`Expected a directory at ${existing}`)
  const appIdPath = join(existing, 'steam_appid.txt')
  const appIdFile = await lstat(appIdPath, { throwIfNoEntry: false })
  if (
    appIdFile?.isFile() &&
    (await readFile(appIdPath, 'utf8')).trim() === String(appId)
  )
    return existing
  if (!appIdFile) {
    const files = await readdir(existing)
    if (files.length === 0) return
    // ColdClient can generate its interface list before any Steam settings exist.
    if (
      files.length === 1 &&
      files[0]?.toLowerCase() === 'steam_interfaces.txt' &&
      (await lstat(join(existing, files[0]))).isFile()
    )
      return existing
  }
  throw new Error(
    `Cannot verify ${existing} belongs to AppID ${appId}. Existing files were left untouched.`,
  )
}

async function preserveUnreplacedFiles(
  existing: string,
  next: string,
  files: ReadonlyMap<string, string | Buffer>,
  replacedAchievements: string[],
) {
  // Keep the previous optional files unless they have been refreshed.
  const regenerated = new Set([
    ...files.keys(),
    'branches.json',
    'supported_languages.txt',
    ...replacedAchievements,
  ])
  await cp(existing, next, {
    recursive: true,
    verbatimSymlinks: true,
    force: false,
    filter: (source) => {
      const path = relative(existing, source).split(sep).join('/').toLowerCase()
      return !regenerated.has(path)
    },
  })
}

function linesFile(lines: readonly (string | number)[]): string {
  return `${lines.join('\n')}\n`
}
