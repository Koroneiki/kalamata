import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from '../../shared/file-lock.ts'
import { installStateDirectory } from './internal-paths.ts'
import { assertSafeInternalStatePaths } from './internal-state.ts'

export class OutputLockBusyError extends Error {
  constructor(outputDirectory: string, options?: ErrorOptions) {
    super(
      `Another install-path operation is already using ${outputDirectory}`,
      options,
    )
    this.name = 'OutputLockBusyError'
  }
}

export function isOutputLockBusyError(error: Error): boolean {
  const seen = new Set<Error>()
  let current: Error | undefined = error
  while (current && !seen.has(current)) {
    if (current instanceof OutputLockBusyError) return true
    seen.add(current)
    current = current.cause instanceof Error ? current.cause : undefined
  }
  return false
}

export async function acquireOutputLock(
  outputDirectory: string,
  dataRoot: string,
): Promise<() => Promise<void>> {
  const directory = installStateDirectory(dataRoot, outputDirectory)
  await assertSafeInternalStatePaths(directory)
  const ownerPath = join(directory, 'download.lock')
  await mkdir(directory, { recursive: true })
  return acquireFileLock(
    ownerPath,
    (cause) => new OutputLockBusyError(outputDirectory, { cause }),
  )
}
