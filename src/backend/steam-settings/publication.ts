import { lstat, mkdir, rename, rm, rmdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { acquireFileLock } from '../shared/file-lock.ts'

export async function publishSteamSettings<T>(
  outputParent: string,
  stageSettings: (next: string, destination: string) => Promise<T>,
) {
  const parent = resolve(outputParent)
  await mkdir(parent, { recursive: true })
  const destination = join(parent, 'steam_settings')
  const stage = join(parent, '.steam_settings.stage')
  const lock = join(parent, '.steam_settings.lock')
  const lockStat = await lstat(lock, { throwIfNoEntry: false })
  if (lockStat && !lockStat.isFile())
    throw new Error(`Expected a regular lock file at ${lock}`)
  const release = acquireFileLock(
    lock,
    (cause) =>
      new Error(`Another generator is using ${destination}`, { cause }),
  )
  try {
    const next = join(stage, 'next')
    const previous = join(stage, 'previous')
    await recoverStage(stage, destination, next, previous)
    await mkdir(stage)
    try {
      await mkdir(next)
      const result = await stageSettings(next, destination)
      if (await directoryExists(destination))
        await rename(destination, previous)
      await rename(next, destination)
      return result
    } finally {
      await recoverStage(stage, destination, next, previous)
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

async function recoverStage(
  stage: string,
  destination: string,
  next: string,
  previous: string,
) {
  if (!(await directoryExists(stage))) return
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
  await rmdir(stage)
}
