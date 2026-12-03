import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  coldClientRelativePathSchema,
  managedCoreFilesSchema,
  type ColdClientLoaderArchitecture,
} from '../../types/cold-client.ts'
import { manifestPathKey } from '../depot/manifests/manifest-utils.ts'
import { filesystemErrorCode } from '../depot/install/transaction/types.ts'

export const gbeCoreDirectory = 'release/steamclient_experimental'
export const loaderIniFile = 'ColdClientLoader.ini'
const sharedCoreFiles = [
  'GameOverlayRenderer.dll',
  'GameOverlayRenderer64.dll',
  'extra_dlls/steamclient_extra_x64.dll',
  'extra_dlls/steamclient_extra_x86.dll',
  'steamclient.dll',
  'steamclient64.dll',
]
export const loaderExecutables = {
  x86: 'steamclient_loader_x86.exe',
  x64: 'steamclient_loader_x64.exe',
} satisfies Record<ColdClientLoaderArchitecture, string>
export const gbeRequiredCoreFiles = [
  loaderIniFile,
  ...sharedCoreFiles,
  ...Object.values(loaderExecutables),
].map((path) => `${gbeCoreDirectory}/${path}`)

export function gbeManagedCoreFiles(
  architecture: ColdClientLoaderArchitecture,
): string[] {
  return [...sharedCoreFiles, loaderExecutables[architecture]]
}

export async function assertCoreUpdateOwnership(
  liveRoot: string,
  previousManagedFiles: string[],
  targetManagedFiles: string[],
): Promise<void> {
  await assertSafeDirectory(liveRoot, 'ColdClient directory')
  const previous = managedPathMap(previousManagedFiles)
  const target = managedPathMap(targetManagedFiles)

  for (const path of previous.values()) {
    await assertDirectoryAncestors(liveRoot, path)
    const metadata = await lstatOrNull(pathInRoot(liveRoot, path))
    if (metadata && (!metadata.isFile() || metadata.isSymbolicLink())) {
      throw new Error(`ColdClient managed path conflicts with ${path}`)
    }
  }

  for (const [key, path] of target) {
    await assertDirectoryAncestors(liveRoot, path)
    if (previous.has(key)) continue
    if (await lstatOrNull(pathInRoot(liveRoot, path))) {
      throw new Error(`ColdClient custom path conflicts with ${path}`)
    }
  }
}

export async function assertSafeRelativeFile(
  root: string,
  path: string,
): Promise<void> {
  const validated = coldClientRelativePathSchema.parse(path)
  await assertDirectoryAncestors(root, validated)
  const metadata = await lstatOrNull(pathInRoot(root, validated))
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`ColdClient file is missing or unsafe: ${validated}`)
  }
}

export async function assertSafeDirectory(
  path: string,
  label: string,
): Promise<void> {
  const metadata = await lstatOrNull(path)
  if (!metadata?.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`${label} is missing or unsafe`)
  }
}

function managedPathMap(paths: string[]): Map<string, string> {
  if (paths.length === 0) return new Map()
  const validated = managedCoreFilesSchema.parse(paths)
  return new Map(
    validated.map((path) => [manifestPathKey(path, 'win32'), path]),
  )
}

async function assertDirectoryAncestors(
  root: string,
  path: string,
): Promise<void> {
  const segments = path.split('/')
  for (let length = 1; length < segments.length; length++) {
    const ancestor = pathInRoot(root, segments.slice(0, length).join('/'))
    const metadata = await lstatOrNull(ancestor)
    if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink())) {
      throw new Error(`ColdClient path has an unsafe ancestor: ${path}`)
    }
  }
}

function pathInRoot(root: string, path: string): string {
  return join(root, ...path.split('/'))
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return null
    throw error
  }
}
