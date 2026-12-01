import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { steamIdSchema } from '../../types/schemas.ts'
import type { ProductInfoService } from '../steam/product-info-service.ts'
import type { SteamSession } from '../steam/steam-session.ts'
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
) {
  const appId = steamIdSchema.parse(appIdInput)
  const product = await products.getProductInfo(appId)
  const metadata = parseAppMetadata(product)
  const [dlc, controller] = await Promise.all([
    products.getListedDlcInfo(product, linkedDlcAppIds(metadata, appId)),
    loadControllerSettings(metadata, session),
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

  const steamSettingsDirectory = await publishSettings(
    outputParent,
    files,
    required,
    controller.actionSets,
  )
  return { steamSettingsDirectory, warnings: controller.warnings }
}

async function publishSettings(
  outputParent: string,
  files: ReadonlyMap<string, string>,
  required: ReadonlyMap<string, string>,
  actionSets: ReadonlyMap<string, string>,
) {
  const parent = resolve(outputParent)
  await mkdir(parent, { recursive: true })
  const steamSettingsDirectory = join(parent, 'steam_settings')
  const stage = join(parent, '.steam_settings.stage')
  // Exclusive creation also guards replacements made by other CLI processes.
  await mkdir(stage)
  const next = join(stage, 'next')
  const previous = join(stage, 'previous')
  let published = false
  try {
    await mkdir(next)
    for (const [path, content] of files)
      await writeFile(join(next, path), content, { flag: 'wx' })
    if (actionSets.size) {
      const directory = join(next, 'controller')
      await mkdir(directory)
      for (const [path, content] of actionSets)
        await writeFile(join(directory, path), content, { flag: 'wx' })
    }
    for (const [path, expected] of required) {
      if ((await readFile(join(next, path), 'utf8')) !== expected)
        throw new Error(`Staged steam_settings has invalid ${path}`)
    }
    await replaceDirectory(next, steamSettingsDirectory, previous)
    published = true
  } finally {
    await rm(next, { recursive: true, force: true })
    if (published) await rm(previous, { recursive: true, force: true })
    if (!(await lstat(previous, { throwIfNoEntry: false }))) await rmdir(stage)
  }
  return steamSettingsDirectory
}

async function replaceDirectory(
  next: string,
  destination: string,
  previous: string,
) {
  const existing = await lstat(destination, { throwIfNoEntry: false })
  if (existing && !existing.isDirectory())
    throw new Error(`Expected a directory at ${destination}`)
  if (existing) await rename(destination, previous)
  try {
    await rename(next, destination)
  } catch (error) {
    if (!existing) throw error
    try {
      await rename(previous, destination)
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        `Could not restore ${destination}; previous settings are in ${previous}`,
      )
    }
    throw error
  }
}

function linesFile(lines: (string | number)[]): string {
  return `${lines.join('\n')}\n`
}
