import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { filenameKey } from './controller-filenames.ts'
import type { ControllerMapping } from './controller-metadata.ts'
import { readSavedSettingsFile, savedIniSection } from './saved-settings.ts'

const ownershipSchema = z.record(z.string(), z.hash('sha256'))

export async function controllerConfigLines(
  mapping: ControllerMapping | undefined,
  existing: string | undefined,
) {
  if (!mapping && existing) {
    // Keep the prior controller settings together with their bindings on failure.
    const ini = await readSavedSettingsFile(existing, 'configs.app.ini')
    const section = savedIniSection(ini ?? '', 'app::controller')
    if (section) return section
  }
  if (!mapping) return ['[app::controller]']
  return [
    '[app::controller]',
    `steam_input=${Number(Boolean(mapping.actionSets.size))}`,
    `type=${mapping.type}`,
  ]
}

export async function writeControllerSettings(
  next: string,
  actionSets: ReadonlyMap<string, string>,
) {
  const directory = join(next, 'controller')
  const entry = await lstat(directory, { throwIfNoEntry: false })
  if (entry && !entry.isDirectory()) return

  const manifest = join(next, '.kalamata-controller.json')
  const owned = await readOwnership(manifest)
  const hashes = new Map<string, string>()
  const occupied = entry
    ? await reconcileBindings(directory, owned, actionSets, hashes)
    : new Set<string>()
  if (!entry && actionSets.size) await mkdir(directory)
  for (const [name, content] of actionSets) {
    if (occupied.has(filenameKey(name))) continue
    await writeFile(join(directory, name), content, { flag: 'wx' })
    hashes.set(name, hash(content))
  }
  if (hashes.size) {
    await writeFile(
      manifest,
      `${JSON.stringify(Object.fromEntries(hashes))}\n`,
      {
        flag: 'wx',
      },
    )
  }
}

async function readOwnership(manifest: string) {
  const entry = await lstat(manifest, { throwIfNoEntry: false })
  if (!entry?.isFile()) return new Map<string, string>()
  const content = await readFile(manifest, 'utf8')
  await rm(manifest)
  try {
    const parsed = ownershipSchema.safeParse(JSON.parse(content))
    if (parsed.success) return new Map(Object.entries(parsed.data))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  // Without a valid record, existing bindings might be manual.
  return new Map<string, string>()
}

async function reconcileBindings(
  directory: string,
  owned: ReadonlyMap<string, string>,
  actionSets: ReadonlyMap<string, string>,
  hashes: Map<string, string>,
) {
  const occupied = new Set<string>()
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const previousHash = owned.get(entry.name)
    // An edited generated file is now a manual binding.
    if (
      entry.isFile() &&
      previousHash &&
      hash(await readFile(path)) === previousHash
    ) {
      const content = actionSets.get(entry.name)
      if (content === undefined || hash(content) !== previousHash) {
        await rm(path)
        continue
      }
      hashes.set(entry.name, previousHash)
    }
    occupied.add(filenameKey(entry.name))
  }
  return occupied
}

function hash(content: string | Buffer) {
  return createHash('sha256').update(content).digest('hex')
}
