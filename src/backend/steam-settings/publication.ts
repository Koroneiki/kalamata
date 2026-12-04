import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { installStateDirectory } from '../depot/install/internal-paths.ts'
import { acquireFileLock } from '../shared/file-lock.ts'

const stageOwner = 'Kalamata steam_settings publication v1\n'

function publicationPaths(parent: string) {
  const stage = join(parent, '.steam_settings.stage')
  return {
    destination: join(parent, 'steam_settings'),
    stage,
    owner: `${stage}.owner`,
    next: join(stage, 'next'),
    previous: join(stage, 'previous'),
  }
}

export async function hasPendingSteamSettingsPublication(parent: string) {
  const { stage, owner } = publicationPaths(parent)
  return Boolean(
    (await lstat(owner, { throwIfNoEntry: false })) ??
    (await lstat(stage, { throwIfNoEntry: false })),
  )
}

// Hold the game install-path lock when recovering before a ColdClient change.
export async function recoverSteamSettingsPublication(parent: string) {
  const { stage, owner, destination, next, previous } = publicationPaths(parent)
  await recoverOwnedStage(stage, owner, destination, next, previous)
}

export async function publishSteamSettings<T>(
  outputParent: string,
  dataRoot: string,
  stageSettings: (next: string, destination: string) => Promise<T>,
  beforePublish?: () => void,
) {
  const parent = resolve(outputParent)
  await mkdir(parent, { recursive: true })
  const { stage, owner, destination, next, previous } = publicationPaths(parent)
  // Resolve aliases before keying the app-data lock; the stage stays on the output volume.
  const stateDirectory = installStateDirectory(dataRoot, await realpath(parent))
  await mkdir(stateDirectory, { recursive: true })
  if (!(await lstat(stateDirectory)).isDirectory())
    throw new Error(`Expected a directory at ${stateDirectory}`)
  const lock = join(stateDirectory, 'steam-settings.lock')
  const lockStat = await lstat(lock, { throwIfNoEntry: false })
  if (lockStat && !lockStat.isFile())
    throw new Error(`Expected a regular lock file at ${lock}`)
  const release = acquireFileLock(
    lock,
    (cause) =>
      new Error(`Another generator is using ${destination}`, { cause }),
  )
  try {
    await recoverOwnedStage(stage, owner, destination, next, previous)
    // Claim the stage before creating it and keep the marker until cleanup finishes.
    await writeFile(owner, stageOwner, { flag: 'wx' })
    try {
      await mkdir(stage)
    } catch (error) {
      await rm(owner)
      throw error
    }
    try {
      await mkdir(next)
      const result = await stageSettings(next, destination)
      beforePublish?.()
      if (await directoryExists(destination))
        await rename(destination, previous)
      await rename(next, destination)
      return result
    } finally {
      await recoverOwnedStage(stage, owner, destination, next, previous)
    }
  } finally {
    await release()
  }
}

async function directoryExists(path: string) {
  const entry = await lstat(path, { throwIfNoEntry: false })
  if (entry && !entry.isDirectory())
    throw new Error(`Expected a directory at ${path}`)
  return !!entry
}

async function recoverOwnedStage(
  stage: string,
  owner: string,
  destination: string,
  next: string,
  previous: string,
) {
  const marker = await lstat(owner, { throwIfNoEntry: false })
  const staged = await directoryExists(stage)
  if (!marker && !staged) return
  if (!marker?.isFile() || (await readFile(owner, 'utf8')) !== stageOwner)
    throw new Error(
      `Cannot verify that ${stage} belongs to Kalamata. Its contents were left untouched.`,
    )
  if (staged) {
    await recoverStage(destination, next, previous)
    await rmdir(stage)
  }
  await rm(owner)
}

async function recoverStage(
  destination: string,
  next: string,
  previous: string,
) {
  if (await directoryExists(previous)) {
    if (await directoryExists(destination)) {
      // Publication consumes `next`. If it still exists, keep the backup.
      if (await directoryExists(next))
        throw new Error(
          `Cannot recover ${destination}; previous settings are in ${previous}`,
        )
      await rm(previous, { recursive: true })
    } else {
      try {
        await rename(previous, destination)
      } catch (cause) {
        throw new Error(
          `Could not restore ${destination}; previous settings are in ${previous}`,
          { cause },
        )
      }
    }
  }
  await rm(next, { recursive: true, force: true })
}
