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
import { readSavedSettingsFile } from './saved-settings.ts'
import {
  achievementProgress,
  loadStatsSettings,
  type SchemaAchievements,
  type StatsSchemaSource,
} from './stats-metadata.ts'

export async function generateSteamSettings(
  appIdInput: number,
  outputParent: string,
  defaults: SteamSettingsDefaults,
  products: Pick<ProductInfoService, 'getProductInfo' | 'getListedDlcInfo'>,
  session: Pick<SteamSession, 'getClient'>,
  fetcher: Fetcher = networkFetch,
  readStatsSchema?: StatsSchemaSource,
) {
  const appId = steamIdSchema.parse(appIdInput)
  return publishSteamSettings(outputParent, (next, destination) =>
    generateStagedSettings(
      appId,
      next,
      destination,
      defaults,
      products,
      session,
      fetcher,
      readStatsSchema,
    ),
  )
}

async function generateStagedSettings(
  appId: number,
  next: string,
  steamSettingsDirectory: string,
  defaults: SteamSettingsDefaults,
  products: Pick<ProductInfoService, 'getProductInfo' | 'getListedDlcInfo'>,
  session: Pick<SteamSession, 'getClient'>,
  fetcher: Fetcher,
  readStatsSchema: StatsSchemaSource | undefined,
) {
  const existing = await existingSettingsForApp(steamSettingsDirectory, appId)
  const product = await products.getProductInfo(appId)
  const metadata = parseAppMetadata(product)
  const [dlc, controller, achievements, stats, inventory] = await Promise.all([
    products.getListedDlcInfo(product, linkedDlcAppIds(metadata, appId)),
    loadControllerSettings(metadata, session, fetcher),
    loadAchievementSettings(appId, fetcher),
    loadStatsSettings(appId, readStatsSchema, fetcher),
    loadInventorySettings(appId, session, fetcher),
  ])
  const languages = supportedLanguages(metadata)
  const dlcSettings = await buildDlcSettings(product, dlc, existing, fetcher)
  const appBranches = branches(metadata)
  const cloud = cloudDirectories(metadata.ufs)
  const language = languages.includes('english')
    ? 'english'
    : (languages[0] ?? 'english')
  const required = new Map([
    ['steam_appid.txt', `${appId}\n`],
    ...configFiles(
      defaults,
      [
        ['[app::dlcs]', ...dlcSettings.entries],
        await controllerConfigLines(controller.mapping, existing),
        ...cloud,
      ],
      language,
    ),
  ])
  const files = new Map(required)
  if (languages.length)
    files.set('supported_languages.txt', linesFile(languages))
  if (dlcSettings.depots.length)
    files.set('depots.txt', linesFile(dlcSettings.depots))
  if (appBranches.length)
    files.set('branches.json', `${JSON.stringify(appBranches, null, 2)}\n`)
  // Only stage refreshed catalogs; absent ones are kept during publication.
  Object.entries({
    'stats.json': stats.json,
    'items.json': inventory.json,
  }).forEach(([filename, content]) => {
    if (content !== undefined) files.set(filename, content)
  })

  await stageSettings(next, existing, {
    defaults,
    files,
    required,
    actionSets: controller.mapping?.actionSets,
    defaultItemsJson: inventory.defaultItemsJson,
    achievements: achievements.files,
    schemaAchievements: stats.achievements,
  })
  return {
    steamSettingsDirectory,
    stats: stats.json
      ? ('generated' as const)
      : (
            await lstat(join(next, 'stats.json'), { throwIfNoEntry: false })
          )?.isFile()
        ? ('retained' as const)
        : ('unavailable' as const),
    warnings: [
      ...dlcSettings.warnings,
      ...controller.warnings,
      ...achievements.warnings,
      ...stats.warnings,
      ...inventory.warnings,
    ],
  }
}

async function stageSettings(
  next: string,
  existing: string | undefined,
  settings: {
    defaults: SteamSettingsDefaults
    files: ReadonlyMap<string, string>
    required: ReadonlyMap<string, string>
    actionSets: ReadonlyMap<string, string> | undefined
    defaultItemsJson: string | undefined
    achievements: AchievementFiles | null | undefined
    schemaAchievements: SchemaAchievements | undefined
  },
) {
  for (const [path, content] of settings.files)
    await writeFile(join(next, path), content, { flag: 'wx' })
  const replaceAchievementJson = await stageAchievements(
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
      replaceAchievementJson,
      settings.achievements !== undefined,
    )
  }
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
  for (const [path, expected] of settings.required) {
    if ((await readFile(join(next, path), 'utf8')) !== expected)
      throw new Error(`Staged steam_settings has invalid ${path}`)
  }
}

async function stageAchievements(
  next: string,
  existing: string | undefined,
  files: AchievementFiles | null | undefined,
  schema: SchemaAchievements | undefined,
) {
  if (files === null) return true
  if (!files && !schema) return false
  const saved = existing ? await readSavedAchievements(existing) : undefined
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
  if (!merged) return false
  await writeAchievementImages(next, files?.images)
  await writeFile(
    join(next, 'achievements.json'),
    `${JSON.stringify(merged, null, 2)}\n`,
    { flag: 'wx' },
  )
  return true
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
  await mkdir(directory, { recursive: true })
  for (const [filename, content] of images)
    await writeFile(join(directory, filename), content, { flag: 'wx' })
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
const savedAchievement = z.looseObject({
  name: z.string(),
  displayName: savedText,
  description: savedText,
  progress: z.unknown().optional(),
  unlock_percentage: z.number().optional().catch(undefined),
})
const savedAchievements = z.array(savedAchievement)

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
  if (!appIdFile && !(await readdir(existing)).length) return
  throw new Error(
    `Cannot verify ${existing} belongs to AppID ${appId}. Choose a different output folder.`,
  )
}

async function preserveUnreplacedFiles(
  existing: string,
  next: string,
  files: ReadonlyMap<string, string>,
  replaceAchievementJson: boolean,
  replaceAchievementImages: boolean,
) {
  // Keep the previous optional files unless they have been refreshed.
  const regenerated = new Set([
    ...files.keys(),
    'branches.json',
    'depots.txt',
    'supported_languages.txt',
  ])
  if (replaceAchievementJson) regenerated.add('achievements.json')
  if (replaceAchievementImages) regenerated.add(achievementImagesPath)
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

function linesFile(lines: (string | number)[]): string {
  return `${lines.join('\n')}\n`
}
