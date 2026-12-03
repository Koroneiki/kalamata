import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  readChunk,
  resolveManifestPath,
  verifyFileSha1,
} from '../filesystem.ts'
import type { ManifestFile } from '../../manifests/types.ts'
import {
  executableModeMatches,
  fileSize,
  isConfigFile,
  isDirectory,
  isUserConfig,
  safeLstat,
  sameFileContentAndMode,
  sameManifestOwner,
} from './projection.ts'
import {
  ApplicationTransactionError,
  isFilesystemError,
  throwIfAborted,
  type ProjectionEntry,
} from './types.ts'

// Execution checks live state here; preview mirrors these rules while assuming
// the files described by the current manifest are intact.
export async function classifyLocalEntry(
  entry: ProjectionEntry,
  previous: ProjectionEntry | undefined,
  outputDirectory: string,
  kind: 'download' | 'reconcile' | 'repair',
  signal?: AbortSignal,
): Promise<'retain' | 'stage' | 'mode'> {
  throwIfAborted(signal)
  const path = resolveManifestPath(outputDirectory, entry.file.filename)
  const info = await safeLstat(path)
  if (info?.isSymbolicLink())
    throw new ApplicationTransactionError(
      'planning',
      `Managed path became a symbolic link: ${entry.file.filename}`,
    )
  const sameOwner = sameManifestOwner(previous, entry)
  if (kind !== 'repair' && sameOwner) return 'retain'
  if (isDirectory(entry.file)) return info?.isDirectory() ? 'retain' : 'stage'
  if (!info?.isFile()) return 'stage'
  if (isConfigFile(entry.file) && (isUserConfig(entry.file) || sameOwner))
    return 'retain'
  return classifyExistingFile(
    path,
    info,
    entry,
    // A previous config file may contain user edits even when its manifest
    // template matches the new version byte for byte.
    kind === 'repair' || (previous && isConfigFile(previous.file))
      ? undefined
      : previous,
    signal,
  )
}

async function classifyExistingFile(
  path: string,
  info: Stats,
  entry: ProjectionEntry,
  previous: ProjectionEntry | undefined,
  signal?: AbortSignal,
): Promise<'retain' | 'stage' | 'mode'> {
  if (sameFileContentAndMode(previous, entry)) return 'retain'
  // A file with a different size cannot already match the target.
  if (info.size !== fileSize(entry.file)) return 'stage'
  try {
    const mismatch =
      previous && (await differsAtChangedChunk(path, previous.file, entry.file))
    throwIfAborted(signal)
    if (mismatch) return 'stage'
    await verifyFileSha1(path, entry.file.sha_content, signal)
    return executableModeMatches(info.mode, entry.file) ? 'retain' : 'mode'
  } catch (error) {
    throwIfAborted(signal)
    if (isFilesystemError(error)) throw error
    return 'stage'
  }
}

async function differsAtChangedChunk(
  path: string,
  previous: ManifestFile,
  target: ManifestFile,
): Promise<boolean> {
  if (
    target.chunks.length < 2 ||
    previous.sha_content.toLowerCase() === target.sha_content.toLowerCase()
  )
    return false
  const previousAtOffset = new Map(
    previous.chunks.map((chunk) => [chunk.offset, chunk]),
  )
  const changed = target.chunks.find((chunk) => {
    const old = previousAtOffset.get(chunk.offset)
    return (
      old?.cb_original === chunk.cb_original &&
      old.sha.toLowerCase() !== chunk.sha.toLowerCase()
    )
  })
  if (!changed) return false
  // Probe where the manifests disagree. A match still requires full verification
  // before retaining an already-updated file in place.
  const data = await readChunk(path, changed)
  return (
    !data ||
    createHash('sha1').update(data).digest('hex') !== changed.sha.toLowerCase()
  )
}
