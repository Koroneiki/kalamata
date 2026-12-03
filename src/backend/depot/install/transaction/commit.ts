import { mkdir, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import {
  assertNoSymlinkTraversal,
  resolveManifestPath,
  setExecutable,
  verifyFileSha1,
} from '../filesystem.ts'
import {
  manifestPathKey,
  normalizeManifestSeparators,
} from '../../manifests/manifest-utils.ts'
import { callPersistence, writeJournal } from './journal.ts'
import { movePath } from './move-path.ts'
import {
  isDirectory,
  isUserConfig,
  hasPathOrAncestor,
  pathDepth,
  pathExists,
  removeNestedPaths,
  safeLstat,
} from './projection.ts'
import {
  ApplicationTransactionError,
  filesystemErrorCode,
  type InstallAction,
  type ProjectionEntry,
  type RunApplicationTransactionOptions,
  type StagedFile,
  type TransactionJournal,
} from './types.ts'

export async function validateObstructions(
  outputDirectory: string,
  source: Map<string, ProjectionEntry>,
  changed: ProjectionEntry[],
): Promise<void> {
  for (const entry of changed)
    await inspectReplacement(outputDirectory, source, entry)
}

export async function planCommitActions(
  outputDirectory: string,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  changed: ProjectionEntry[],
  staged: StagedFile[],
  backupRoot: string,
): Promise<
  Pick<TransactionJournal, 'oldMoves' | 'installs' | 'obsoleteDirectories'>
> {
  const oldMoves = await planOldMoves(outputDirectory, source, target, changed)
  const installs = planInstalls(changed, staged, backupRoot)
  const replacedPaths = new Set(
    installs
      .filter((action) => !action.directory)
      .map(({ path }) => manifestPathKey(path)),
  )
  const obsoleteDirectories = [...source.values()]
    .flatMap((entry) =>
      isDirectory(entry.file) &&
      !target.has(entry.key) &&
      !hasPathOrAncestor(replacedPaths, entry.key)
        ? [normalizeManifestSeparators(entry.file.filename)]
        : [],
    )
    .sort((left, right) => pathDepth(right) - pathDepth(left))
  return { oldMoves, installs, obsoleteDirectories }
}

export async function planOldMoves(
  outputDirectory: string,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  changed: ProjectionEntry[],
): Promise<TransactionJournal['oldMoves']> {
  const changedKeys = new Set(changed.map((entry) => entry.key))
  const oldPaths = await sourcePathsToMove(
    outputDirectory,
    source,
    target,
    changedKeys,
  )
  await addChangedPathsToMove(outputDirectory, source, changed, oldPaths)

  return removeNestedPaths([...oldPaths]).map((relativePath) => ({
    path: relativePath,
    backup: normalizeManifestSeparators(join('backup', relativePath)),
  }))
}

async function sourcePathsToMove(
  outputDirectory: string,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  changedKeys: Set<string>,
): Promise<Set<string>> {
  const oldPaths = new Set<string>()
  for (const entry of source.values()) {
    if (await sourcePathShouldMove(outputDirectory, entry, target, changedKeys))
      oldPaths.add(normalizeManifestSeparators(entry.file.filename))
  }
  return oldPaths
}

async function sourcePathShouldMove(
  outputDirectory: string,
  entry: ProjectionEntry,
  target: Map<string, ProjectionEntry>,
  changedKeys: Set<string>,
): Promise<boolean> {
  if (isDirectory(entry.file)) return false
  const wanted = target.get(entry.key)
  if (!wanted) {
    if (isUserConfig(entry.file)) return false
    const info = await safeLstat(
      resolveManifestPath(outputDirectory, entry.file.filename),
    )
    if (info?.isSymbolicLink())
      throw new ApplicationTransactionError(
        'planning',
        `Managed path became a symbolic link: ${entry.file.filename}`,
      )
    if (!info || info.isDirectory()) return false
  }
  return !wanted || isDirectory(wanted.file) || changedKeys.has(entry.key)
}

async function addChangedPathsToMove(
  outputDirectory: string,
  source: Map<string, ProjectionEntry>,
  changed: ProjectionEntry[],
  oldPaths: Set<string>,
): Promise<void> {
  for (const entry of changed) {
    const info = await inspectReplacement(outputDirectory, source, entry)
    if (!info) continue
    if (!isDirectory(entry.file) || !info.isDirectory())
      oldPaths.add(normalizeManifestSeparators(entry.file.filename))
  }
}

async function inspectReplacement(
  outputDirectory: string,
  source: Map<string, ProjectionEntry>,
  entry: ProjectionEntry,
) {
  const { filename } = entry.file
  const info = await safeLstat(resolveManifestPath(outputDirectory, filename))
  if (!info) return undefined
  if (info.isSymbolicLink())
    throw new ApplicationTransactionError(
      'planning',
      `Target path is a symbolic link: ${filename}`,
    )
  const installed = source.get(entry.key)
  if (info.isFile() && installed && isUserConfig(installed.file))
    throw new ApplicationTransactionError(
      'planning',
      `Cannot replace user configuration: ${filename}`,
    )
  if (!isDirectory(entry.file) && info.isDirectory())
    await assertDirectoryIsManaged(outputDirectory, filename, source)
  return info
}

function planInstalls(
  changed: ProjectionEntry[],
  staged: StagedFile[],
  backupRoot: string,
): InstallAction[] {
  const stagedByKey = new Map(staged.map((item) => [item.entry.key, item]))
  return changed
    .sort(
      (left, right) =>
        pathDepth(left.file.filename) - pathDepth(right.file.filename),
    )
    .map((entry): InstallAction => {
      const item = stagedByKey.get(entry.key)
      const directory = isDirectory(entry.file)
      const action: InstallAction = {
        path: normalizeManifestSeparators(entry.file.filename),
        staging: item
          ? normalizeManifestSeparators(
              relative(resolve(dirname(backupRoot)), item.stagingPath),
            )
          : undefined,
        directory,
      }
      if (!directory) {
        action.expectedSize = entry.file.size
        action.expectedSha1 = entry.file.sha_content.toLowerCase()
      }
      return action
    })
}

export async function rollForward(
  transactionRoot: string,
  journalPath: string,
  initial: TransactionJournal,
  callbacks: Pick<
    RunApplicationTransactionOptions,
    'reconcile' | 'testCrashAt'
  >,
): Promise<void> {
  // Backups remain until local configuration and SQLite both reconcile.
  let journal = initial
  const outputDirectory = journal.installPath

  if (journal.phase === 'ready')
    journal = await commitFilesystem(
      transactionRoot,
      outputDirectory,
      journalPath,
      journal,
      callbacks,
    )

  if (journal.phase === 'filesystem-committed') {
    await callPersistence(
      callbacks.reconcile,
      journal.desired,
      'SQLite reconciliation',
    )
    journal = { ...journal, phase: 'sqlite-committed' }
    await writeJournal(journalPath, journal)
    callbacks.testCrashAt?.('sqlite-reconciled')
  }
  if (journal.phase === 'sqlite-committed') {
    journal = { ...journal, phase: 'completed' }
    await writeJournal(journalPath, journal)
  }
  if (journal.phase === 'completed')
    await rm(transactionRoot, { recursive: true, force: true })
}

async function commitFilesystem(
  transactionRoot: string,
  outputDirectory: string,
  journalPath: string,
  journal: TransactionJournal,
  callbacks: Pick<
    RunApplicationTransactionOptions,
    'reconcile' | 'testCrashAt'
  >,
): Promise<TransactionJournal> {
  const movedMarker = join(transactionRoot, 'old-moved')
  // A cross-volume backup can be published before the live source is removed.
  // Finish all removals before publishing this marker or installing any new file.
  if (!(await pathExists(movedMarker))) {
    await moveOldPaths(transactionRoot, outputDirectory, journal, callbacks)
    await writeFile(movedMarker, '')
  }
  callbacks.testCrashAt?.('old-moved')
  await installNewPaths(transactionRoot, outputDirectory, journal, callbacks)
  for (const { path, executable } of journal.modeChanges ?? []) {
    await assertNoSymlinkTraversal(outputDirectory, path)
    const live = resolveManifestPath(outputDirectory, path)
    if (!(await safeLstat(live))?.isFile())
      throw new ApplicationTransactionError(
        'recovery',
        `Cannot set executable mode on ${path}`,
      )
    await setExecutable(live, executable)
  }
  await removeObsoleteDirectories(outputDirectory, journal)

  const committed = { ...journal, phase: 'filesystem-committed' as const }
  await writeJournal(journalPath, committed)
  callbacks.testCrashAt?.('filesystem-committed')
  return committed
}

async function moveOldPaths(
  transactionRoot: string,
  outputDirectory: string,
  journal: TransactionJournal,
  callbacks: Pick<RunApplicationTransactionOptions, 'testCrashAt'>,
): Promise<void> {
  for (const action of journal.oldMoves) {
    const live = resolveManifestPath(outputDirectory, action.path)
    const backup = resolveManifestPath(transactionRoot, action.backup)
    if (await pathExists(backup)) {
      await revalidateDestructivePath(outputDirectory, action.path)
      await rm(live, { recursive: true, force: true })
      continue
    }
    if (!(await pathExists(live))) continue
    await revalidateDestructivePath(outputDirectory, action.path)
    await mkdir(dirname(backup), { recursive: true })
    await movePath(live, backup, journal.id, (boundary) => {
      callbacks.testCrashAt?.(
        boundary === 'copied' ? 'backup-copied' : 'backup-published',
      )
    })
  }
}

async function installNewPaths(
  transactionRoot: string,
  outputDirectory: string,
  journal: TransactionJournal,
  callbacks: Pick<RunApplicationTransactionOptions, 'testCrashAt'>,
): Promise<void> {
  let installed = 0
  for (const action of journal.installs) {
    const live = resolveManifestPath(outputDirectory, action.path)
    if (action.directory) {
      const info = await safeLstat(live)
      if (!info) await mkdir(live, { recursive: true })
      else if (!info.isDirectory() || info.isSymbolicLink())
        throw new ApplicationTransactionError(
          'recovery',
          `Cannot install directory at ${action.path}`,
        )
    } else {
      const staging = resolveManifestPath(transactionRoot, action.staging!)
      if (await pathExists(staging)) {
        await assertNoSymlinkTraversal(outputDirectory, action.path)
        await mkdir(dirname(live), { recursive: true })
        await movePath(staging, live, journal.id, (boundary) => {
          callbacks.testCrashAt?.(
            boundary === 'copied' ? 'new-copied' : 'new-published',
          )
        })
      } else {
        await verifyCommittedFile(live, action)
      }
    }
    installed++
    if (installed === 1) callbacks.testCrashAt?.('some-new-installed')
  }
}

async function removeObsoleteDirectories(
  outputDirectory: string,
  journal: TransactionJournal,
): Promise<void> {
  for (const path of journal.obsoleteDirectories) {
    await revalidateDestructivePath(outputDirectory, path)
    await rmdir(resolveManifestPath(outputDirectory, path)).catch((error) => {
      const code = filesystemErrorCode(error)
      // Older journals can list a directory beneath a newly installed file.
      if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(code ?? ''))
        throw error
    })
  }
}

async function assertDirectoryIsManaged(
  outputDirectory: string,
  filename: string,
  source: Map<string, ProjectionEntry>,
): Promise<void> {
  const root = resolveManifestPath(outputDirectory, filename)
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const relativePath = normalizeManifestSeparators(
        relative(outputDirectory, path),
      )
      const installed = source.get(manifestPathKey(relativePath))
      if (!installed)
        throw new ApplicationTransactionError(
          'planning',
          `Cannot replace directory containing unrelated path: ${relativePath}`,
        )
      if (isUserConfig(installed.file))
        throw new ApplicationTransactionError(
          'planning',
          `Cannot replace directory containing user configuration: ${relativePath}`,
        )
      if (entry.isSymbolicLink())
        throw new ApplicationTransactionError(
          'planning',
          `Cannot replace directory containing symbolic link: ${relativePath}`,
        )
      if (entry.isDirectory()) await visit(path)
    }
  }
  await visit(root)
}

async function revalidateDestructivePath(
  outputDirectory: string,
  filename: string,
): Promise<void> {
  // The output lock is the coordination boundary; Node has no portable renameat2 API.
  await assertNoSymlinkTraversal(outputDirectory, filename)
  const path = resolveManifestPath(outputDirectory, filename)
  const info = await safeLstat(path)
  if (info?.isSymbolicLink())
    throw new ApplicationTransactionError(
      'filesystem',
      `Destructive path became a symbolic link: ${filename}`,
    )
}

async function verifyCommittedFile(
  path: string,
  action: InstallAction,
): Promise<void> {
  const info = await safeLstat(path)
  if (
    !info?.isFile() ||
    info.isSymbolicLink() ||
    action.expectedSize === undefined ||
    BigInt(info.size) !== BigInt(action.expectedSize) ||
    action.expectedSha1 === undefined
  )
    throw new ApplicationTransactionError(
      'recovery',
      `Installed file identity is uncertain for ${action.path}`,
    )
  try {
    await verifyFileSha1(path, action.expectedSha1)
  } catch (error) {
    throw new ApplicationTransactionError(
      'recovery',
      `Installed file identity is uncertain for ${action.path}`,
      { cause: error },
    )
  }
}
