import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { manifestPathKey } from '../../manifests/manifest-utils.ts'
import { installStateDirectory } from '../internal-paths.ts'
import { acquireOutputLock } from '../output-lock.ts'
import { resolveManifestPath } from '../filesystem.ts'
import {
  planCommitActions,
  planOldMoves,
  rollForward,
  validateObstructions,
} from './commit.ts'
import {
  TRANSACTION_VERSION,
  callPersistence,
  checkpointJournal,
  loadResumableJournal,
  stagedAllocatedBytes,
  writeJournal,
} from './journal.ts'
import {
  buildProjection,
  desiredRecords,
  filesystemChangesNeeded,
  hasPathOrAncestor,
  isDirectory,
  isExecutable,
  isUserConfig,
  stagedFileLayout,
  sumProjectionFiles,
  uniqueCompressedChunkSizes,
  validateDesiredDepots,
} from './projection.ts'
import { classifyLocalEntry } from './local-state.ts'
import { reconstructProgress, recoverUnlocked } from './recovery.ts'
import { prepareStagedFiles } from './staging.ts'
import { assertTransactionSpace } from './space.ts'
import {
  ApplicationTransactionError,
  classify,
  emitProgress,
  filesystemErrorCode,
  isFilesystemError,
  isPause,
  isShutdown,
  throwIfAborted,
  type ApplicationTransactionResult,
  type JournalContext,
  type ModeChange,
  type ProgressState,
  type ProjectionEntry,
  type RecoverApplicationTransactionCallbacks,
  type RunApplicationTransactionOptions,
  type TransactionJournal,
} from './types.ts'

export async function runApplicationTransaction(
  options: RunApplicationTransactionOptions,
): Promise<ApplicationTransactionResult> {
  return withTransactionLock(options, () => runUnlocked(options))
}

export async function recoverAndRunApplicationTransaction(
  options: RunApplicationTransactionOptions,
): Promise<ApplicationTransactionResult> {
  return withTransactionLock(options, async () => {
    const recoveryOptions: RecoverApplicationTransactionCallbacks = {
      dataRoot: options.dataRoot,
      appId: options.appId,
      reconcile: options.reconcile,
    }
    if (options.testCrashAt) recoveryOptions.testCrashAt = options.testCrashAt
    await recoverUnlocked(options.outputDirectory, recoveryOptions)
    return runUnlocked(options)
  })
}

async function withTransactionLock<T>(
  options: Pick<
    RunApplicationTransactionOptions,
    'outputDirectory' | 'acquireLock' | 'dataRoot'
  >,
  action: () => Promise<T>,
): Promise<T> {
  const acquire =
    options.acquireLock ??
    ((path: string) => acquireOutputLock(path, options.dataRoot))
  const release = await acquire(options.outputDirectory).catch((error) => {
    throw classify(error, 'filesystem', 'Could not acquire output lock')
  })
  let result: T
  let releaseError: unknown
  try {
    result = await action()
  } finally {
    try {
      await release()
    } catch (error) {
      releaseError = error
    }
  }
  if (releaseError)
    throw classify(releaseError, 'filesystem', 'Could not release output lock')
  return result
}

async function runUnlocked(
  options: RunApplicationTransactionOptions,
): Promise<ApplicationTransactionResult> {
  options.onEvent?.({ type: 'phase', phase: 'planning' })
  throwIfAborted(options.signal)

  const { source, target } = buildValidatedProjections(options)
  const sourceRecords = desiredRecords(options.installedDepots)
  const desired = desiredRecords(options.desiredDepots)
  const resumed = await loadResumableJournal(
    options,
    { source: sourceRecords, desired },
    target,
    options.kind === 'repair'
      ? (journal) => retainedRepairFilesMatch(options, source, target, journal)
      : undefined,
  )
  const repair = options.kind === 'repair'
  const progress = resumed
    ? reconstructProgress(resumed)
    : initialProgress(sumProjectionFiles(target), repair)
  if (repair) {
    emitProgress(options, progress)
    options.onEvent?.({ type: 'phase', phase: 'verifying' })
  }

  const { changed, changedFiles, modeChanges, requiredBytes } =
    await planStaging(options, source, target, progress, resumed)
  emitProgress(options, progress)
  throwIfAborted(options.signal)
  if (
    changed.length + modeChanges.length === 0 &&
    !filesystemChangesNeeded(source, target)
  ) {
    options.onEvent?.({ type: 'phase', phase: 'reconciling' })
    await callPersistence(options.reconcile, desired, 'SQLite reconciliation')
    options.onEvent?.({ type: 'phase', phase: 'completed' })
    return {
      transactionId: null,
      logicalInstalledBytes: progress.logicalInstalledTotal.toString(),
      reusedLocalBytes: progress.reusedLocal.toString(),
      networkBytes: '0',
      estimatedDownloadBytes: '0',
      filesAdded: 0,
      filesModified: 0,
      filesDeleted: 0,
    }
  }

  const transaction = await prepareTransaction(
    options,
    source,
    target,
    changed,
    changedFiles,
    { progress, modeChanges, requiredBytes },
    resumed,
  )
  options.onEvent?.({ type: 'transaction', transactionId: transaction.id })
  return executeTransaction(
    options,
    source,
    target,
    changed,
    changedFiles,
    progress,
    transaction,
  )
}

function initialProgress(
  logicalInstalledTotal: bigint,
  repair: boolean,
): ProgressState {
  return {
    operationBytesCompleted: 0n,
    operationBytesTotal: repair ? logicalInstalledTotal : 0n,
    logicalInstalledTotal,
    reusedLocal: 0n,
    actualNetwork: 0n,
    estimatedDownload: null,
  }
}

async function planStaging(
  options: RunApplicationTransactionOptions,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  progress: ProgressState,
  resumed?: TransactionJournal,
): Promise<{
  changed: ProjectionEntry[]
  modeChanges: ModeChange[]
  changedFiles: ProjectionEntry[]
  requiredBytes: bigint
}> {
  const { changed, modeChanges } = await findChangedEntries(
    options,
    source,
    target,
    progress,
    resumed,
  )
  const changedFiles = changed.filter((entry) => !isDirectory(entry.file))
  const requiredBytes = changedFiles.reduce(
    (sum, entry) => sum + BigInt(entry.file.size),
    0n,
  )
  if (options.kind !== 'repair') progress.operationBytesTotal = requiredBytes
  if (progress.estimatedDownload === null) {
    let bytes = 0n
    for (const [key, size] of uniqueCompressedChunkSizes(changedFiles)) {
      // Older journals can lack an estimate, but still record local reuse.
      if (resumed?.completedChunks[key]?.source !== 'local')
        bytes += BigInt(size)
    }
    progress.estimatedDownload = bytes
  }
  return { changed, changedFiles, modeChanges, requiredBytes }
}

async function retainedRepairFilesMatch(
  options: RunApplicationTransactionOptions,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  journal: TransactionJournal,
): Promise<boolean> {
  const staged = new Set(
    journal.stagedFiles.map(({ path }) => manifestPathKey(path)),
  )
  const modes = new Set(
    journal.modeChanges?.map(({ path }) => manifestPathKey(path)),
  )
  for (const [key, entry] of target) {
    if (isDirectory(entry.file) || staged.has(key)) continue
    const state = await classifyEntry(options, entry, source.get(key))
    if (state === 'stage' || (state === 'mode' && !modes.has(key))) return false
  }
  return true
}

function buildValidatedProjections(options: RunApplicationTransactionOptions) {
  try {
    const source = buildProjection(options.installedDepots, options.appId)
    const target = buildProjection(options.desiredDepots, options.appId)
    validateDesiredDepots(options.desiredDepots)
    for (const entry of target.values())
      resolveManifestPath(options.outputDirectory, entry.file.filename)
    return { source, target }
  } catch (error) {
    throw classify(error, 'planning', 'Could not build application projection')
  }
}

async function findChangedEntries(
  options: RunApplicationTransactionOptions,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  progress: ProgressState,
  resumed?: TransactionJournal,
): Promise<{ changed: ProjectionEntry[]; modeChanges: ModeChange[] }> {
  if (resumed) {
    const changedFiles = resumed.stagedFiles.map(({ path }) =>
      target.get(manifestPathKey(path))!,
    )
    const directories = new Map(
      [...target].filter(([, entry]) => isDirectory(entry.file)),
    )
    const { changed } = await findChangedEntries(
      options,
      source,
      directories,
      progress,
    )
    return {
      changed: [...changedFiles, ...changed],
      modeChanges: resumed.modeChanges ?? [],
    }
  }
  const changed: ProjectionEntry[] = []
  const modeChanges: ModeChange[] = []
  for (const entry of target.values()) {
    const previous = source.get(entry.key)
    const state = await classifyEntry(options, entry, previous)
    if (state === 'stage') {
      changed.push(entry)
      continue
    }
    if (state === 'mode')
      modeChanges.push({
        path: entry.file.filename,
        executable: isExecutable(entry.file),
      })
    if (!isDirectory(entry.file)) {
      const size = BigInt(entry.file.size)
      progress.reusedLocal += size
      // Only repair needs to verify retained files as part of the operation.
      if (options.kind === 'repair') {
        progress.operationBytesCompleted += size
        emitProgress(options, progress)
      }
    }
  }
  return { changed, modeChanges }
}

async function classifyEntry(
  options: RunApplicationTransactionOptions,
  entry: ProjectionEntry,
  previous?: ProjectionEntry,
) {
  try {
    return await classifyLocalEntry(
      entry,
      previous,
      options.outputDirectory,
      options.kind,
      options.signal,
    )
  } catch (error) {
    if (isFilesystemError(error))
      throw classify(
        error,
        'filesystem',
        `Could not verify ${entry.file.filename}`,
      )
    throw error
  }
}

interface PreparedTransaction {
  id: string
  transactionRoot: string
  stagingRoot: string
  backupRoot: string
  journalPath: string
  journalContext: JournalContext
}

interface TransactionFailure {
  cause: unknown
}

async function prepareTransaction(
  options: RunApplicationTransactionOptions,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  changed: ProjectionEntry[],
  changedFiles: ProjectionEntry[],
  {
    progress,
    modeChanges,
    requiredBytes,
  }: {
    progress: ProgressState
    modeChanges: ModeChange[]
    requiredBytes: bigint
  },
  resumed: TransactionJournal | undefined,
): Promise<PreparedTransaction> {
  const sourceRecords = desiredRecords(options.installedDepots)
  const desired = desiredRecords(options.desiredDepots)
  const stagedFiles = resumed?.stagedFiles ?? stagedFileLayout(changedFiles)
  await validateObstructions(options.outputDirectory, source, changed)
  const allocatedBytes = resumed
    ? await stagedAllocatedBytes(
        options.outputDirectory,
        resumed,
        options.dataRoot,
      )
    : 0n
  const id = resumed?.id ?? randomUUID()
  const transactionRoot = join(
    installStateDirectory(options.dataRoot, options.outputDirectory),
    'transactions',
    id,
  )
  const stagingRoot = join(transactionRoot, 'staging')
  const backupRoot = join(transactionRoot, 'backup')
  const journalPath = join(transactionRoot, 'journal.json')
  await assertTransactionSpace(
    installStateDirectory(options.dataRoot, options.outputDirectory),
    options.outputDirectory,
    requiredBytes,
    allocatedBytes,
    () => planOldMoves(options.outputDirectory, source, target, changed),
  )
  const journal: TransactionJournal = resumed
    ? {
        ...resumed,
        estimatedDownloadBytes: progress.estimatedDownload?.toString(),
      }
    : {
        version: TRANSACTION_VERSION,
        id,
        generation: randomUUID(),
        appId: options.appId,
        kind: options.kind,
        installPath: resolve(options.outputDirectory),
        phase: 'staging',
        paused: false,
        source: sourceRecords,
        desired,
        stagedFiles,
        completedChunks: {},
        logicalInstalledTotal: progress.logicalInstalledTotal.toString(),
        estimatedDownloadBytes: progress.estimatedDownload?.toString(),
        // Before staging begins, local reuse consists only of retained files.
        retainedBytes: progress.reusedLocal.toString(),
        retainedFileCount:
          [...target.values()].filter((entry) => !isDirectory(entry.file))
            .length - stagedFiles.length,
        oldMoves: [],
        installs: [],
        modeChanges,
        obsoleteDirectories: [],
      }
  const journalContext: JournalContext = {
    journal,
    path: journalPath,
    write: Promise.resolve(),
    resumed: resumed !== undefined,
  }
  return {
    id,
    transactionRoot,
    stagingRoot,
    backupRoot,
    journalPath,
    journalContext,
  }
}

async function executeTransaction(
  options: RunApplicationTransactionOptions,
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  changed: ProjectionEntry[],
  changedFiles: ProjectionEntry[],
  progress: ProgressState,
  transaction: PreparedTransaction,
): Promise<ApplicationTransactionResult> {
  const {
    id,
    transactionRoot,
    stagingRoot,
    backupRoot,
    journalPath,
    journalContext,
  } = transaction
  try {
    await mkdir(stagingRoot, { recursive: true })
    journalContext.journal = { ...journalContext.journal, paused: false }
    await checkpointJournal(journalContext)
    options.onEvent?.({ type: 'phase', phase: 'staging' })

    const staged = await prepareStagedFiles(
      options,
      source,
      changedFiles,
      stagingRoot,
      progress,
      journalContext,
    )
    throwIfAborted(options.signal)
    const actions = await planCommitActions(
      options.outputDirectory,
      source,
      target,
      changed,
      staged,
      backupRoot,
    )
    const fileCounts = committedFileCounts(source, target, {
      ...actions,
      modeChanges: journalContext.journal.modeChanges,
    })
    throwIfAborted(options.signal)
    options.onEvent?.({ type: 'phase', phase: 'committing' })
    const journal: TransactionJournal = {
      ...journalContext.journal,
      ...actions,
      phase: 'ready',
    }
    journalContext.journal = journal
    await writeJournal(journalPath, journal)
    await writeFile(join(transactionRoot, 'commit-ready'), '')
    options.testCrashAt?.('ready-to-commit')

    await rollForward(transactionRoot, journalPath, journal, options)
    options.onEvent?.({ type: 'phase', phase: 'completed' })
    return {
      transactionId: id,
      logicalInstalledBytes: progress.logicalInstalledTotal.toString(),
      reusedLocalBytes: progress.reusedLocal.toString(),
      networkBytes: progress.actualNetwork.toString(),
      estimatedDownloadBytes: progress.estimatedDownload?.toString() ?? '0',
      ...fileCounts,
    }
  } catch (error) {
    const failure: TransactionFailure = { cause: error }
    await cleanupInterruptedStaging(
      options,
      transactionRoot,
      journalContext,
      failure,
    )
    throwTransactionFailure(options, failure)
  }
}

function committedFileCounts(
  source: Map<string, ProjectionEntry>,
  target: Map<string, ProjectionEntry>,
  actions: Pick<TransactionJournal, 'oldMoves' | 'installs' | 'modeChanges'>,
): Pick<
  ApplicationTransactionResult,
  'filesAdded' | 'filesModified' | 'filesDeleted'
> {
  const fileInstalls = actions.installs.filter((action) => !action.directory)
  const modifiedInstalls = fileInstalls.filter(({ path }) => {
    const previous = source.get(manifestPathKey(path))
    return previous !== undefined && !isDirectory(previous.file)
  }).length
  const filesAdded = fileInstalls.length - modifiedInstalls
  const filesModified = modifiedInstalls + (actions.modeChanges?.length ?? 0)
  const movedRoots = new Set(
    actions.oldMoves.map(({ path }) => manifestPathKey(path)),
  )
  const filesDeleted = [...source].filter(([key, entry]) => {
    if (isDirectory(entry.file) || isUserConfig(entry.file)) return false
    const replacement = target.get(key)
    if (replacement && !isDirectory(replacement.file)) return false
    return hasPathOrAncestor(movedRoots, key)
  }).length

  return { filesAdded, filesModified, filesDeleted }
}

async function cleanupInterruptedStaging(
  options: RunApplicationTransactionOptions,
  transactionRoot: string,
  journalContext: JournalContext,
  failure: TransactionFailure,
): Promise<void> {
  if (journalContext.journal.phase !== 'staging') return
  if (
    isCancellationAbort(failure.cause, options.signal) &&
    !isPause(failure.cause, options.signal) &&
    !isShutdown(failure.cause, options.signal)
  ) {
    await rm(transactionRoot, { recursive: true, force: true }).catch(() => {})
    return
  }
  journalContext.journal = {
    ...journalContext.journal,
    paused: isPause(failure.cause, options.signal),
  }
  try {
    await checkpointJournal(journalContext)
  } catch (checkpointError) {
    throw classify(
      checkpointError,
      'filesystem',
      'Could not checkpoint interrupted staging',
    )
  }
}

function isCancellationAbort(cause: unknown, signal?: AbortSignal): boolean {
  if (cause instanceof ApplicationTransactionError)
    return cause.kind === 'cancellation'
  // Transport failures can abort the shared signal with their own typed error;
  // only an aborted operation with the standard abort reason is cancellation.
  return (
    signal?.aborted === true &&
    (signal.reason instanceof DOMException
      ? signal.reason.name === 'AbortError'
      : signal.reason instanceof Error && signal.reason.name === 'AbortError')
  )
}

function throwTransactionFailure(
  options: RunApplicationTransactionOptions,
  failure: TransactionFailure,
): never {
  if (failure.cause instanceof ApplicationTransactionError) throw failure.cause
  if (isCancellationAbort(failure.cause, options.signal))
    throw new ApplicationTransactionError(
      'cancellation',
      'Transaction cancelled',
      { cause: failure.cause },
    )
  if (filesystemErrorCode(failure.cause) === 'ENOSPC')
    throw new ApplicationTransactionError(
      'insufficient-space',
      'Insufficient disk space for the application transaction',
      { cause: failure.cause },
    )
  throw new ApplicationTransactionError(
    'filesystem',
    'Application transaction failed',
    { cause: failure.cause },
  )
}
