import { cp, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { z } from 'zod'
import { steamIdSchema } from '../../types/schemas.ts'
import { type Fetcher, networkFetch } from '../shared/network-diagnostics.ts'
import type { ProductInfoService } from '../steam/product-info-service.ts'
import type { SteamSession } from '../steam/steam-session.ts'
import {
  type AchievementFiles,
  achievementImagesPath,
  loadAchievementSettings,
} from './achievement-metadata.ts'
import {
  branches,
  depotIds,
  dlcEntries,
  linkedDlcAppIds,
  parseAppMetadata,
  supportedLanguages,
} from './app-metadata.ts'
import { cloudDirectories } from './cloud-directories.ts'
import { loadControllerSettings } from './controller-metadata.ts'
import { writeControllerSettings } from './controller-output.ts'
import { publishSteamSettings } from './publication.ts'
import { loadStatsSettings, type StatsSchemaSource } from './stats-metadata.ts'

// Explicit defaults from the VS26 examples, without sample paths or user IDs.
const mainDefaults = `[main::general]
new_app_ticket=1
gc_token=1
block_unknown_clients=0

[main::connectivity]
disable_lan_only=0
disable_networking=0
listen_port=47584
offline=0
`
const overlayDefaults = `[overlay::general]
enable_experimental_overlay=0

[overlay::hotkeys]
key_combo=shift + tab
`

export async function generateSteamSettings(
  appIdInput: number,
  outputParent: string,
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
  products: Pick<ProductInfoService, 'getProductInfo' | 'getListedDlcInfo'>,
  session: Pick<SteamSession, 'getClient'>,
  fetcher: Fetcher,
  readStatsSchema: StatsSchemaSource | undefined,
) {
  const product = await products.getProductInfo(appId)
  const metadata = parseAppMetadata(product)
  const [dlc, controller, achievements, stats] = await Promise.all([
    products.getListedDlcInfo(product, linkedDlcAppIds(metadata, appId)),
    loadControllerSettings(metadata, session, fetcher),
    loadAchievementSettings(appId, fetcher),
    loadStatsSettings(appId, readStatsSchema, fetcher),
  ])
  const languages = supportedLanguages(metadata)
  const appDepots = depotIds([product, ...dlc.dlcProducts])
  const appBranches = branches(metadata)
  const cloud = cloudDirectories(metadata.ufs)
  const appIni = [
    ['[app::general]', 'is_beta_branch=0', 'branch_name=public'],
    ['[app::dlcs]', 'unlock_all=0', ...dlcEntries(dlc)],
    [
      '[app::controller]',
      `steam_input=${Number(controller.actionSets.size > 0)}`,
      `type=${controller.type}`,
    ],
    [
      '[app::cloud_save::general]',
      'create_default_dir=0',
      'create_specific_dirs=0',
    ],
    ...cloud,
  ]
    .map(linesFile)
    .join('\n')
  const language = languages.includes('english')
    ? 'english'
    : (languages[0] ?? 'english')
  const userIni = `[user::general]
account_name=gse orca
language=${language}
ip_country=US

[user::saves]
saves_folder_name=GSE Saves
`
  const required = new Map([
    ['steam_appid.txt', `${appId}\n`],
    ['configs.app.ini', appIni],
    ['configs.main.ini', mainDefaults],
    ['configs.overlay.ini', overlayDefaults],
    ['configs.user.ini', userIni],
  ])
  const files = new Map(required)
  if (languages.length)
    files.set('supported_languages.txt', linesFile(languages))
  if (appDepots.length) files.set('depots.txt', linesFile(appDepots))
  if (appBranches.length)
    files.set('branches.json', `${JSON.stringify(appBranches, null, 2)}\n`)
  if (stats.json) files.set('stats.json', stats.json)

  await stageSettings(next, steamSettingsDirectory, {
    files,
    required,
    actionSets: controller.actionSets,
    achievements: achievements.files,
    progress: stats.progress,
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
      ...controller.warnings,
      ...achievements.warnings,
      ...stats.warnings,
    ],
  }
}

async function stageSettings(
  next: string,
  existing: string,
  settings: {
    files: ReadonlyMap<string, string>
    required: ReadonlyMap<string, string>
    actionSets: ReadonlyMap<string, string>
    achievements: AchievementFiles | null | undefined
    progress: ReadonlyMap<string, unknown> | undefined
  },
) {
  for (const [path, content] of settings.files)
    await writeFile(join(next, path), content, { flag: 'wx' })
  const sameApp = await matchesAppId(
    existing,
    settings.files.get('steam_appid.txt')?.trim(),
  )
  let replaceAchievementJson = settings.achievements !== undefined
  if (settings.achievements) {
    const progress =
      settings.progress ??
      (sameApp ? await readSavedProgress(existing) : undefined)
    await writeAchievements(next, settings.achievements, progress)
  } else if (
    settings.achievements === undefined &&
    settings.progress &&
    sameApp
  ) {
    // Public metadata failed, but the schema can still refresh the cached rows.
    const saved = await readSavedAchievements(existing)
    if (saved) {
      await writeAchievementRows(next, saved, settings.progress)
      replaceAchievementJson = true
    }
  }
  if (sameApp) {
    await preserveUnreplacedFiles(
      existing,
      next,
      settings.files,
      replaceAchievementJson,
      settings.achievements !== undefined,
    )
  }
  await writeControllerSettings(next, settings.actionSets)
  for (const [path, expected] of settings.required) {
    if ((await readFile(join(next, path), 'utf8')) !== expected)
      throw new Error(`Staged steam_settings has invalid ${path}`)
  }
}

async function writeAchievements(
  next: string,
  { images, entries }: AchievementFiles,
  progress: ReadonlyMap<string, unknown> | undefined,
) {
  if (images.size) {
    const directory = join(next, achievementImagesPath)
    await mkdir(directory, { recursive: true })
    for (const [filename, content] of images)
      await writeFile(join(directory, filename), content, { flag: 'wx' })
  }
  await writeAchievementRows(next, entries, progress)
}

async function writeAchievementRows(
  next: string,
  entries: ReadonlyArray<{ name: string }>,
  progress: ReadonlyMap<string, unknown> | undefined,
) {
  const merged = entries.map((entry) => ({
    ...entry,
    progress: progress?.get(entry.name),
  }))
  await writeFile(
    join(next, 'achievements.json'),
    `${JSON.stringify(merged, null, 2)}\n`,
    { flag: 'wx' },
  )
}

const savedAchievements = z.array(
  z.looseObject({ name: z.string(), progress: z.unknown().optional() }),
)

async function readSavedAchievements(existing: string) {
  const path = join(existing, 'achievements.json')
  if (!(await lstat(path, { throwIfNoEntry: false }))?.isFile()) return
  const json = await readFile(path, 'utf8')
  try {
    return savedAchievements.safeParse(JSON.parse(json)).data
  } catch {
    return undefined
  }
}

async function readSavedProgress(existing: string) {
  const entries = await readSavedAchievements(existing)
  return new Map(entries?.map(({ name, progress }) => [name, progress]))
}

async function matchesAppId(existing: string, appId: string | undefined) {
  if (!(await lstat(existing, { throwIfNoEntry: false }))?.isDirectory())
    return false
  const appIdPath = join(existing, 'steam_appid.txt')
  if (!(await lstat(appIdPath, { throwIfNoEntry: false }))?.isFile())
    return false
  return (await readFile(appIdPath, 'utf8')).trim() === appId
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
