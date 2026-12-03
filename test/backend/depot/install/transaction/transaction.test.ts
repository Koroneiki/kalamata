import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { installStateDirectory } from '../../../../../src/backend/depot/install/internal-paths.ts'
import {
  ApplicationTransactionError,
  type ApplicationTransactionCrashBoundary,
  type ApplicationTransactionProgress,
  type DesiredApplicationDepot,
  type RunApplicationTransactionOptions,
} from '../../../../../src/backend/depot/install/transaction/types.ts'
import {
  archiveUnresolvedApplicationTransaction,
  clearRepairFallback,
  discardPrecommitApplicationTransaction,
  getResumableApplicationTransaction,
  hasRepairFallback,
  recoverApplicationTransaction,
} from '../../../../../src/backend/depot/install/transaction/recovery.ts'
import {
  acquireOutputLock,
  isOutputLockBusyError,
  OutputLockBusyError,
} from '../../../../../src/backend/depot/install/output-lock.ts'
import { HttpStatusError } from '../../../../../src/backend/depot/transfer/chunk-http.ts'
import {
  readJournal,
  writeJournal,
} from '../../../../../src/backend/depot/install/transaction/journal.ts'
import { depot, enospcClient, fakeClient, run } from './transaction-fixtures.ts'

let directory: string | undefined

function statePath(...paths: string[]): string {
  return join(installStateDirectory(directory!, directory!), ...paths)
}

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

describe('application filesystem transactions', () => {
  test('failure and cancellation before commit preserve live files', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'old')
    const installed = depot(10, '1', { 'game.bin': 'old' })
    const failed = depot(10, '2', { 'game.bin': 'new' }, fakeClient({}))

    await expect(run(directory, [installed], [failed])).rejects.toMatchObject({
      kind: 'transfer-exhausted',
    })
    expect(await text('game.bin')).toBe('old')

    const controller = new AbortController()
    controller.abort()
    await expect(
      run(directory, [installed], [failed], { signal: controller.signal }),
    ).rejects.toMatchObject({ kind: 'cancellation' })
    expect(await text('game.bin')).toBe('old')
  })

  test('ENOSPC before commit preserves live files', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'old')
    const installed = depot(10, '1', { 'game.bin': 'old' })
    const desired = depot(10, '2', { 'game.bin': 'new' }, enospcClient())

    await expect(run(directory, [installed], [desired])).rejects.toMatchObject({
      kind: 'insufficient-space',
    })
    expect(await text('game.bin')).toBe('old')
  })

  test('honors cancellation before a metadata-only reconciliation', async () => {
    directory = await tempDirectory()
    const installed = depot(10, '1', { 'game.bin': 'same' })
    const wanted = depot(10, '2', { 'game.bin': 'same' })
    await writeFile(join(directory, 'game.bin'), 'same')
    const controller = new AbortController()
    const reconcile = mock(async () => {})

    await expect(
      run(directory, [installed], [wanted], {
        signal: controller.signal,
        reconcile,
        onEvent: (event) => {
          if (event.type === 'progress') controller.abort()
        },
      }),
    ).rejects.toMatchObject({ kind: 'cancellation' })
    expect(reconcile).not.toHaveBeenCalled()
  })

  test('installs, updates, removes, and preserves unrelated files in one transaction', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'update.bin'), 'old')
    await writeFile(join(directory, 'remove.bin'), 'gone')
    await writeFile(join(directory, 'unrelated.bin'), 'keep')
    const installed = depot(10, '1', {
      'update.bin': 'old',
      'remove.bin': 'gone',
    })
    const desired = depot(10, '2', {
      'update.bin': 'new',
      'install.bin': 'added',
    })

    await run(directory, [installed], [desired])

    expect(await text('update.bin')).toBe('new')
    expect(await text('install.bin')).toBe('added')
    expect(await exists('remove.bin')).toBe(false)
    expect(await text('unrelated.bin')).toBe('keep')
  })

  test('replaces an unrelated regular file at an exact target path', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'occupied.bin'), 'user')
    const desired = depot(10, '1', { 'occupied.bin': 'game' })

    await run(directory, [], [desired])
    expect(await text('occupied.bin')).toBe('game')
  })

  test('installs, updates, and removes different depots in one transaction', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'update.bin'), 'old')
    await writeFile(join(directory, 'remove.bin'), 'gone')
    const base = depot(40, '1', { 'base.bin': 'x'.repeat(90) })
    await writeFile(join(directory, 'base.bin'), 'x'.repeat(90))
    const outdated = depot(10, '1', { 'update.bin': 'old' })
    const removed = depot(20, '1', { 'remove.bin': 'gone' })
    const updated = depot(10, '2', { 'update.bin': 'new' })
    const installed = depot(30, '1', { 'install.bin': 'added' })

    const progress: ApplicationTransactionProgress[] = []
    const result = await run(
      directory,
      [base, outdated, removed],
      [base, updated, installed],
      {
        onEvent: (event) => {
          if (event.type === 'progress') progress.push(event)
        },
      },
    )

    expect(progress[0]).toMatchObject({
      operationBytesCompleted: '0',
      operationBytesTotal: '8',
    })
    expect(progress.at(-1)).toMatchObject({
      operationBytesCompleted: '8',
      operationBytesTotal: '8',
    })
    expect(await text('update.bin')).toBe('new')
    expect(await text('install.bin')).toBe('added')
    expect(await exists('remove.bin')).toBe(false)
    expect(result).toMatchObject({
      filesAdded: 1,
      filesModified: 1,
      filesDeleted: 1,
    })
  })

  test('later mounted depot wins for a shared file', async () => {
    directory = await tempDirectory()
    const low = depot(10, '1', { 'shared.bin': 'low' })
    const high = depot(20, '1', { 'shared.bin': 'high' })
    await run(directory, [], [high, low])
    expect(await text('shared.bin')).toBe('low')
  })

  test('higher depot file overrides a lower directory and removal restores it', async () => {
    directory = await tempDirectory()
    const low = depot(10, '1', { 'tree/leaf.bin': 'low' })
    const high = depot(20, '1', { tree: 'high' })

    await run(directory, [], [low, high])
    expect(await text('tree')).toBe('high')

    await run(directory, [low, high], [low])
    expect(await text('tree/leaf.bin')).toBe('low')
  })

  test('repair handles same-size corruption, missing and wrong type, then no-ops', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'corrupt.bin'), 'BAD!')
    await mkdir(join(directory, 'wrong.bin'))
    const desired = depot(10, '1', {
      'corrupt.bin': 'good',
      'missing.bin': 'new',
      'wrong.bin': 'file',
    })
    const client = desired.client

    const repaired = await run(directory, [desired], [desired], {
      kind: 'repair',
    })
    expect(await text('corrupt.bin')).toBe('good')
    expect(await text('missing.bin')).toBe('new')
    expect(await text('wrong.bin')).toBe('file')
    expect(repaired).toMatchObject({
      filesAdded: 0,
      filesModified: 3,
      filesDeleted: 0,
    })
    const calls = (client.downloadChunk as ReturnType<typeof mock>).mock.calls
      .length

    const progress: ApplicationTransactionProgress[] = []
    const result = await run(directory, [desired], [desired], {
      kind: 'repair',
      onEvent: (event) => {
        if (event.type === 'progress') progress.push(event)
      },
    })
    expect(result.transactionId).toBeNull()
    expect(progress[0]).toMatchObject({
      operationBytesCompleted: '0',
      operationBytesTotal: '11',
    })
    expect(progress.at(-1)).toMatchObject({
      operationBytesCompleted: '11',
      operationBytesTotal: '11',
      actualNetwork: '0',
    })
    expect(result).toMatchObject({
      filesAdded: 0,
      filesModified: 0,
      filesDeleted: 0,
    })
    expect(
      (client.downloadChunk as ReturnType<typeof mock>).mock.calls.length,
    ).toBe(calls)
  })

  test('normal updates trust unchanged manifest entries without repairing them', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'BAD!')
    const installed = depot(10, '1', { 'game.bin': 'good' })

    const result = await run(directory, [installed], [installed])

    expect(result.transactionId).toBeNull()
    expect(await text('game.bin')).toBe('BAD!')
    expect(installed.client.downloadChunk).not.toHaveBeenCalled()
  })

  test('normal updates trust unchanged files across manifest versions', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'BAD!')
    const installed = depot(10, '1', { 'game.bin': 'good' })
    const updated = depot(10, '2', { 'game.bin': 'good' })

    const progress: ApplicationTransactionProgress[] = []
    const result = await run(directory, [installed], [updated], {
      onEvent: (event) => {
        if (event.type === 'progress') progress.push(event)
      },
    })

    expect(result.transactionId).toBeNull()
    expect(progress.at(-1)).toMatchObject({
      operationBytesCompleted: '0',
      operationBytesTotal: '0',
    })
    expect(await text('game.bin')).toBe('BAD!')
    expect(updated.client.downloadChunk).not.toHaveBeenCalled()
  })

  test('an update does not hash a whole live file with the wrong size', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'old')
    const installed = depot(10, '1', { 'game.bin': 'old' })
    const updated = depot(10, '2', { 'game.bin': 'larger' })
    const streams = spyOn(fs, 'createReadStream').mockImplementation(() => {
      throw Object.assign(new Error('Unexpected full-file read'), {
        code: 'EIO',
      })
    })
    try {
      await run(directory, [installed], [updated])
    } finally {
      streams.mockRestore()
    }
    expect(await text('game.bin')).toBe('larger')
  })

  test('a same-size patch stages changed chunks without hashing the entire old file', async () => {
    directory = await tempDirectory()
    const path = join(directory, 'game.bin')
    const installed = depot(10, '1', { 'game.bin': 'aaaabbbb' })
    const updated = depot(
      10,
      '2',
      { 'game.bin': 'aaaacccc' },
      fakeClient({ retained: 'aaaa', patch: 'cccc' }),
    )
    const twoChunks = (last: string) => {
      const { files } = depot(10, '3', { first: 'aaaa', last }).manifest
      return [files[0]!.chunks[0]!, { ...files[1]!.chunks[0]!, offset: '4' }]
    }
    installed.manifest.files[0]!.chunks = twoChunks('bbbb')
    updated.manifest.files[0]!.chunks = twoChunks('cccc')
    await writeFile(path, 'aaaabbbb')
    const readStream = fs.createReadStream
    const streams = spyOn(fs, 'createReadStream').mockImplementation(
      (source, options) => {
        if (String(source) === path)
          throw Object.assign(new Error('Unexpected full-file read'), {
            code: 'EIO',
          })
        return readStream(source, options)
      },
    )
    try {
      const result = await run(directory, [installed], [updated])
      expect(result.networkBytes).toBe('4')
    } finally {
      streams.mockRestore()
    }
    expect(await text('game.bin')).toBe('aaaacccc')

    // The chunk probe alone cannot establish that all bytes match the target.
    await writeFile(path, 'xxxxcccc')
    await run(directory, [installed], [updated])
    expect(await text('game.bin')).toBe('aaaacccc')

    const alreadyUpdated = await run(directory, [installed], [updated])
    expect(alreadyUpdated.transactionId).toBeNull()
  })

  test.skipIf(process.platform === 'win32')(
    'a mode-only change survives interruption without rewriting file content',
    async () => {
      directory = await tempDirectory()
      const path = join(directory, 'game.bin')
      const installed = depot(10, '1', { 'game.bin': 'unchanged' })
      const updated = depot(
        10,
        '2',
        { 'game.bin': 'unchanged' },
        fakeClient({}),
      )
      updated.manifest.files[0]!.flags = 32
      await writeFile(path, 'unchanged', { mode: 0o644 })
      const original = await lstat(path)
      const controller = new AbortController()
      await expect(
        run(directory, [installed], [updated], {
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === 'phase' && event.phase === 'staging')
              controller.abort(
                Object.assign(new Error('pause'), { name: 'PauseError' }),
              )
          },
        }),
      ).rejects.toMatchObject({ kind: 'cancellation' })
      expect((await lstat(path)).mode & 0o111).toBe(0)
      await expect(
        run(directory, [installed], [updated], {
          testCrashAt: (at) => {
            if (at === 'filesystem-committed') throw new Error('process crash')
          },
        }),
      ).rejects.toThrow()

      await recoverApplicationTransaction(directory, {
        appId: 100,
        dataRoot: directory,
        reconcile: async () => {},
      })
      const current = await lstat(path)
      expect(current.mode & 0o111).toBe(0o111)
      expect(current.ino).toBe(original.ino)
      expect(await text('game.bin')).toBe('unchanged')
    },
  )

  test('a directory replacement preserves user-owned configurations', async () => {
    directory = await tempDirectory()
    const config = 'tree/nested/settings.cfg'
    const path = join(directory, config)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'saved settings')
    const installed = depot(10, '1', { [config]: 'default' })
    installed.manifest.files[0]!.flags = 1
    const updated = depot(10, '2', { tree: 'replacement' })
    await expect(run(directory, [installed], [updated])).rejects.toMatchObject({
      kind: 'planning',
    })
    expect(await text(config)).toBe('saved settings')
  })

  test('recovers a nested directory replacement with obsolete paths in a legacy journal', async () => {
    directory = await tempDirectory()
    const old = 'tree/nested/old.bin'
    const path = join(directory, old)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'old')
    const installed = depot(10, '1', { [old]: 'old' })
    const updated = depot(10, '2', { tree: 'replacement' })
    await expect(
      run(directory, [installed], [updated], {
        testCrashAt: (at) => {
          if (at === 'some-new-installed') throw new Error('process crash')
        },
      }),
    ).rejects.toThrow()

    const [id] = await transactionEntries()
    const journalPath = statePath('transactions', id!, 'journal.json')
    const journal = await readJournal(journalPath)
    expect(journal.obsoleteDirectories).toEqual([])
    await writeJournal(journalPath, {
      ...journal,
      obsoleteDirectories: ['tree/nested'],
    })
    const reconcile = mock(async () => {})
    await recoverApplicationTransaction(directory, {
      appId: 100,
      dataRoot: directory,
      reconcile,
    })
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(await text('tree')).toBe('replacement')
    expect(await transactionEntries()).toEqual([])
  })

  test('preserves UserConfig through update, repair, and removal', async () => {
    directory = await tempDirectory()
    const installed = depot(10, '1', { 'settings.cfg': 'default' })
    installed.manifest.files[0]!.flags = 1
    await run(directory, [], [installed])
    await writeFile(join(directory, 'settings.cfg'), 'custom')

    const updated = depot(10, '2', { 'settings.cfg': 'new-default' })
    updated.manifest.files[0]!.flags = 1
    await run(directory, [installed], [updated])
    await run(directory, [updated], [updated], { kind: 'repair' })
    await run(directory, [updated], [])

    expect(await text('settings.cfg')).toBe('custom')
  })

  test('versions VersionedUserConfig and applies winning overlap flags', async () => {
    directory = await tempDirectory()
    const installed = depot(10, '1', { 'settings.cfg': 'default' })
    installed.manifest.files[0]!.flags = 2
    await run(directory, [], [installed])
    await writeFile(join(directory, 'settings.cfg'), 'custom')

    await run(directory, [installed], [installed], { kind: 'repair' })
    expect(await text('settings.cfg')).toBe('custom')

    const updated = depot(10, '2', { 'settings.cfg': 'new-default' })
    updated.manifest.files[0]!.flags = 2
    await run(directory, [installed], [updated])
    expect(await text('settings.cfg')).toBe('new-default')

    const userOwned = depot(10, '3', { 'settings.cfg': 'user-default' })
    userOwned.manifest.files[0]!.flags = 1
    const overriding = depot(20, '1', { 'settings.cfg': 'winner' })
    await run(directory, [updated], [userOwned, overriding])
    expect(await text('settings.cfg')).toBe('winner')

    await run(directory, [userOwned, overriding], [])
    expect(await exists('settings.cfg')).toBe(false)
  })

  test('refreshes an edited versioned config even when the new template is identical', async () => {
    directory = await tempDirectory()
    const installed = depot(10, '1', { 'config.ini': 'default' })
    const desired = depot(10, '2', { 'config.ini': 'default' })
    installed.manifest.files[0]!.flags = 2
    desired.manifest.files[0]!.flags = 2
    await writeFile(join(directory, 'config.ini'), 'changed')

    await run(directory, [installed], [desired])

    expect(await text('config.ini')).toBe('default')
  })

  test('trusts a valid completion ledger without downloading the staged chunk', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')

    const progress: ApplicationTransactionProgress[] = []
    await run(directory, [], [desired], {
      onEvent: (event) => {
        if (event.type === 'progress') progress.push(event)
      },
    })

    expect(await text('game.bin')).toBe('good')
    expect(desired.client.downloadChunk).not.toHaveBeenCalled()
    expect(progress[0]).toMatchObject({
      operationBytesCompleted: '4',
      operationBytesTotal: '4',
    })
  })

  test('resume trusts the journal staging selection instead of rechecking the installed file', async () => {
    directory = await tempDirectory()
    const installed = depot(10, '1', { 'game.bin': 'old' })
    const desired = depot(10, '2', { 'game.bin': 'good' })
    await writeFile(join(directory, 'game.bin'), 'good')
    await writeStagingJournal(desired, 'good', undefined, [installed])

    const result = await run(directory, [installed], [desired])

    expect(result.transactionId).toBe('resume-test')
    expect(await text('game.bin')).toBe('good')
    expect(desired.client.downloadChunk).not.toHaveBeenCalled()
  })

  test('resumed repair replans when a retained file changed', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', {
      'staged.bin': 'new',
      'retained.bin': 'good',
    })
    await writeFile(join(directory, 'retained.bin'), 'bad!')
    await writeStagingJournal(desired, 'new', undefined, [desired])
    const journalPath = statePath('transactions/resume-test/journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal.kind = 'repair'
    journal.logicalInstalledTotal = '7'
    journal.retainedBytes = '4'
    journal.retainedFileCount = 1
    await writeFile(journalPath, JSON.stringify(journal))

    const result = await run(directory, [desired], [desired], {
      kind: 'repair',
    })

    expect(result.transactionId).not.toBe('resume-test')
    expect(await text('retained.bin')).toBe('good')
    expect(desired.client.downloadChunk).toHaveBeenCalledTimes(2)
  })

  test('resume downloads incomplete chunks without reusing their installed source', async () => {
    directory = await tempDirectory()
    const installed = depot(10, '1', { 'source.bin': 'shared' })
    const desired = depot(10, '2', { 'target.bin': 'shared' })
    await writeFile(join(directory, 'source.bin'), 'shared')
    await writeStagingJournal(desired, '\0'.repeat(6), null, [installed])

    const result = await run(directory, [installed], [desired])

    expect(await text('target.bin')).toBe('shared')
    expect(desired.client.downloadChunk).toHaveBeenCalledTimes(1)
    expect(result.reusedLocalBytes).toBe('0')
  })

  test('discards staging when the completion ledger is not bound to its layout', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good', 'unknown:4')

    await run(directory, [], [desired])

    expect(await text('game.bin')).toBe('good')
    expect(desired.client.downloadChunk).toHaveBeenCalledTimes(1)
  })

  test('discards staging with a non-canonical journal path', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')
    const journalPath = statePath('transactions/resume-test/journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal.stagedFiles[0].path = '../file'
    await writeFile(journalPath, JSON.stringify(journal))

    const result = await run(directory, [], [desired])

    expect(result.transactionId).not.toBe('resume-test')
    expect(await text('game.bin')).toBe('good')
  })

  test('preserves staging when its journal cannot be read', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')
    const journalPath = statePath('transactions/resume-test/journal.json')
    await rm(journalPath)
    await mkdir(journalPath)

    await expect(run(directory, [], [desired])).rejects.toMatchObject({
      kind: 'recovery',
      message: `Could not read journal ${journalPath}`,
    })
    expect(await transactionEntries()).toEqual(['resume-test'])
  })

  test('discards staging when its retained and staged bytes omit target files', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')
    const journalPath = statePath('transactions/resume-test/journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal.stagedFiles = []
    journal.completedChunks = {}
    await writeFile(journalPath, JSON.stringify(journal))

    await run(directory, [], [desired])

    expect(await text('game.bin')).toBe('good')
    expect(desired.client.downloadChunk).toHaveBeenCalledTimes(1)
  })

  test('discards staging when its file count omits an empty target file', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'empty.bin': '' })
    await writeStagingJournal(desired, '')
    const journalPath = statePath('transactions/resume-test/journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal.stagedFiles = []
    delete journal.retainedFileCount
    await writeFile(journalPath, JSON.stringify(journal))

    const result = await run(directory, [], [desired])

    expect(await text('empty.bin')).toBe('')
    expect(result.transactionId).not.toBe('resume-test')
  })

  test('downloads a duplicate chunk once while counting both installed copies', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', {
      'first.bin': 'same',
      'second.bin': 'same',
    })
    const downloadChunk = desired.client.downloadChunk
    desired.client.downloadChunk = mock(
      async (appId, depotId, sha, server, signal, expectedSize) => ({
        ...(await downloadChunk(
          appId,
          depotId,
          sha,
          server,
          signal,
          expectedSize,
        )),
        networkBytes: 2,
      }),
    )
    const progress: ApplicationTransactionProgress[] = []
    const transactionIds: string[] = []

    const result = await run(directory, [], [desired], {
      onEvent: (event) => {
        if (event.type === 'progress') progress.push(event)
        if (event.type === 'transaction')
          transactionIds.push(event.transactionId)
      },
    })

    expect(result.networkBytes).toBe('2')
    expect(result.estimatedDownloadBytes).toBe('4')
    expect(result.logicalInstalledBytes).toBe('8')
    expect(transactionIds).toEqual([result.transactionId!])
    expect(desired.client.downloadChunk).toHaveBeenCalledTimes(1)
    expect(progress.at(-1)).toMatchObject({
      actualNetwork: '2',
      operationBytesCompleted: '8',
      operationBytesTotal: '8',
      estimatedDownloadBytes: '4',
    })
  })

  test('subtracts verified local chunks from the download estimate', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'old.bin'), 'shared')
    const installed = depot(10, 'old', { 'old.bin': 'shared' })
    const desired = depot(10, 'new', {
      'renamed.bin': 'shared',
      'added.bin': 'new',
    })

    const progress: ApplicationTransactionProgress[] = []
    const result = await run(directory, [installed], [desired], {
      onEvent: (event) => {
        if (event.type === 'progress') progress.push(event)
      },
    })

    expect(progress).toContainEqual(
      expect.objectContaining({
        operationBytesCompleted: '6',
        operationBytesTotal: '9',
        actualNetwork: '0',
      }),
    )
    expect(result.estimatedDownloadBytes).toBe('3')
    expect(result.networkBytes).toBe('3')
    expect(desired.client.downloadChunk).toHaveBeenCalledTimes(1)
  })

  test('rotates retryable content failures and stops after untried servers', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'new' })
    const servers = [{ Host: 'broken' }, { Host: 'working' }]
    desired.client.getContentServers = async () => ({ servers })
    const original = desired.client.downloadChunk
    desired.client.downloadChunk = mock(
      async (appId, depotId, sha, server, signal, expectedSize) => {
        if (server.Host === 'broken') throw new Error('bad response')
        return original(appId, depotId, sha, server, signal, expectedSize)
      },
    )

    await run(directory, [], [desired])
    expect(
      (desired.client.downloadChunk as ReturnType<typeof mock>).mock.calls.map(
        (call) => call[3].Host,
      ),
    ).toEqual(['broken', 'working'])

    await rm(directory, { recursive: true, force: true })
    directory = await tempDirectory()
    const unavailable = depot(10, '1', { 'game.bin': 'new' }, fakeClient({}))
    const unavailableServerRequests = mock(unavailable.client.getContentServers)
    unavailable.client.getContentServers = unavailableServerRequests
    await expect(run(directory, [], [unavailable])).rejects.toMatchObject({
      kind: 'transfer-exhausted',
    })
    expect(unavailableServerRequests).toHaveBeenCalledTimes(2)
    expect(unavailable.client.downloadChunk).toHaveBeenCalledTimes(2)
  })

  test('refreshes the content-server list once after pool exhaustion', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'new' })
    let serverRequestCount = 0
    const getContentServers = mock(async () => ({
      servers:
        ++serverRequestCount === 1
          ? [{ Host: 'broken' }]
          : [{ Host: 'working' }],
    }))
    desired.client.getContentServers = getContentServers
    const original = desired.client.downloadChunk
    const downloadChunk = mock(
      async (appId, depotId, sha, server, signal, expectedSize) => {
        if (server.Host === 'broken') throw new Error('bad response')
        return original(appId, depotId, sha, server, signal, expectedSize)
      },
    )
    desired.client.downloadChunk = downloadChunk

    await run(directory, [], [desired])

    expect(getContentServers).toHaveBeenCalledTimes(2)
    expect(downloadChunk.mock.calls.map((call) => call[3].Host)).toEqual([
      'broken',
      'working',
    ])
  })

  test('uses the refreshed server list for later chunks after mixed failures', async () => {
    directory = await tempDirectory()
    const desired = depot(
      10,
      '1',
      Object.fromEntries(
        Array.from({ length: 16 }, (_, index) => [
          `file-${index}`,
          String(index),
        ]),
      ),
    )
    let serverRequestCount = 0
    desired.client.getContentServers = async () => ({
      servers:
        ++serverRequestCount === 1
          ? [{ Host: 'missing' }, { Host: 'busy' }]
          : [{ Host: 'working' }],
    })
    const original = desired.client.downloadChunk
    const initialChunks = new Set<string>()
    desired.client.downloadChunk = async (
      appId,
      depotId,
      sha,
      server,
      signal,
      size,
    ) => {
      if (server.Host !== 'working') {
        initialChunks.add(sha)
        if (server.Host === 'missing') throw new HttpStatusError(404)
        throw new HttpStatusError(503)
      }
      return original(appId, depotId, sha, server, signal, size)
    }

    await run(directory, [], [desired])

    expect(serverRequestCount).toBe(2)
    expect(initialChunks.size).toBeLessThan(16)
    expect(await text('file-15')).toBe('15')
  })

  test('prefers the least-loaded content server', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'new' })
    desired.client.getContentServers = async () => ({
      servers: [
        { Host: 'busy', weightedload: 100 },
        { Host: 'available', weightedload: 1 },
      ],
    })

    await run(directory, [], [desired])

    expect(desired.client.downloadChunk).toHaveBeenCalledTimes(1)
    expect(
      (desired.client.downloadChunk as ReturnType<typeof mock>).mock
        .calls[0]![3].Host,
    ).toBe('available')
  })

  test('cancellation interrupts a stalled content-server request', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'new' })
    let resolveRequested!: () => void
    const requested = new Promise<void>((resolvePromise) => {
      resolveRequested = resolvePromise
    })
    desired.client.getContentServers = () => {
      resolveRequested()
      return new Promise(() => {})
    }
    const controller = new AbortController()
    const transaction = run(directory, [], [desired], {
      signal: controller.signal,
    })

    await requested
    controller.abort()

    await expect(transaction).rejects.toMatchObject({ kind: 'cancellation' })
  })

  test('preserves staged progress when Steam disconnects', async () => {
    directory = await tempDirectory()
    const controller = new AbortController()
    const desired = depot(10, '1', { 'game.bin': 'new' })
    desired.client.downloadChunk = mock(async () => {
      const error = new ApplicationTransactionError(
        'steam',
        'Steam disconnected during the application operation',
      )
      controller.abort(error)
      throw error
    })

    await expect(
      run(directory, [], [desired], { signal: controller.signal }),
    ).rejects.toMatchObject({ kind: 'steam' })
    await expect(
      getResumableApplicationTransaction(directory, 100, directory),
    ).resolves.toMatchObject({
      appId: 100,
      networkBytes: '0',
    })
  })

  test('preserves staged progress when a transport throws AbortError', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'new' })
    desired.client.downloadChunk = mock(async () => {
      throw new DOMException('Transport request aborted', 'AbortError')
    })

    await expect(run(directory, [], [desired])).rejects.toMatchObject({
      kind: 'transfer-exhausted',
    })
    await expect(
      getResumableApplicationTransaction(directory, 100, directory),
    ).resolves.toMatchObject({
      appId: 100,
      networkBytes: '0',
    })
  })

  test('rotates after one repeated Retry-After response from a server', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'new' })
    const servers = [{ Host: 'busy' }, { Host: 'working' }]
    desired.client.getContentServers = async () => ({ servers })
    const original = desired.client.downloadChunk
    desired.client.downloadChunk = mock(
      async (appId, depotId, sha, server, signal, expectedSize) => {
        if (server.Host === 'busy') throw new HttpStatusError(503, 0)
        return original(appId, depotId, sha, server, signal, expectedSize)
      },
    )

    await run(directory, [], [desired])

    expect(
      (desired.client.downloadChunk as ReturnType<typeof mock>).mock.calls.map(
        (call) => call[3].Host,
      ),
    ).toEqual(['busy', 'busy', 'working'])
  })

  for (const boundary of [
    'ready-to-commit',
    'old-moved',
    'some-new-installed',
    'filesystem-committed',
    'sqlite-reconciled',
  ] as ApplicationTransactionCrashBoundary[]) {
    test(`rolls forward after ${boundary}`, async () => {
      directory = await tempDirectory()
      await writeFile(join(directory, 'game.bin'), 'old')
      const old = depot(10, '1', { 'game.bin': 'old' })
      const desired = depot(10, '2', { 'game.bin': 'new' })
      desired.buildId = '123'
      const buildIds: Array<string | undefined> = []
      const reconcile: RunApplicationTransactionOptions['reconcile'] = async ([
        record,
      ]) => {
        buildIds.push(record?.buildId)
      }

      await expect(
        run(directory, [old], [desired], {
          reconcile,
          testCrashAt: (at) => {
            if (at === boundary) throw new Error(`crash at ${at}`)
          },
        }),
      ).rejects.toBeInstanceOf(ApplicationTransactionError)

      const callsBeforeRecovery = (
        desired.client.downloadChunk as ReturnType<typeof mock>
      ).mock.calls.length
      await recoverApplicationTransaction(directory, {
        dataRoot: directory,
        appId: 100,
        reconcile,
      })
      expect(await text('game.bin')).toBe('new')
      expect(
        (desired.client.downloadChunk as ReturnType<typeof mock>).mock.calls
          .length,
      ).toBe(callsBeforeRecovery)
      expect(buildIds).toEqual(['123'])
      expect(await transactionEntries()).toEqual([])
    })
  }

  test('resumes reconciliation without redownloading and retains backup until it succeeds', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'old')
    const old = depot(10, '1', { 'game.bin': 'old' })
    const desired = depot(10, '2', { 'game.bin': 'new' })

    await expect(
      run(directory, [old], [desired], {
        reconcile: async () => {
          throw new Error('database unavailable')
        },
      }),
    ).rejects.toMatchObject({ kind: 'persistence' })
    const calls = (desired.client.downloadChunk as ReturnType<typeof mock>).mock
      .calls.length
    const [transaction] = await transactionEntries()
    expect(
      await exists(statePath('transactions', transaction!, 'backup/game.bin')),
    ).toBe(true)

    await recoverApplicationTransaction(directory, {
      dataRoot: directory,
      appId: 100,
      reconcile: async () => {},
    })
    expect(await text('game.bin')).toBe('new')
    expect(
      (desired.client.downloadChunk as ReturnType<typeof mock>).mock.calls
        .length,
    ).toBe(calls)
    expect(await transactionEntries()).toEqual([])
  })

  test('retains the archived repair target across repeated repair attempts', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'old')
    const old = depot(10, '1', { 'game.bin': 'old' })
    const desired = depot(10, '2', { 'game.bin': 'new' })

    await expect(
      run(directory, [old], [desired], {
        testCrashAt: (boundary) => {
          if (boundary === 'ready-to-commit') throw new Error('crash')
        },
      }),
    ).rejects.toBeInstanceOf(ApplicationTransactionError)

    const first = await archiveUnresolvedApplicationTransaction(
      directory,
      100,
      directory,
    )
    const second = await archiveUnresolvedApplicationTransaction(
      directory,
      100,
      directory,
    )
    expect(second).toEqual(first)
    expect(second).toEqual([
      expect.objectContaining({ depotId: 10, manifestId: '2', mountIndex: 0 }),
    ])
  })

  test('transaction-tree mutators honor the output lock', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')
    await mkdir(statePath('repair-fallback'), {
      recursive: true,
    })
    const release = await acquireOutputLock(directory, directory)

    try {
      await expect(
        archiveUnresolvedApplicationTransaction(directory, 100, directory),
      ).rejects.toThrow('already using')
      await expect(
        discardPrecommitApplicationTransaction(directory, directory),
      ).rejects.toThrow('already using')
      await expect(clearRepairFallback(directory, directory)).rejects.toThrow(
        'already using',
      )
      expect(await transactionEntries()).toEqual(['resume-test'])
      expect(await exists(statePath('repair-fallback'))).toBe(true)
    } finally {
      await release()
    }
  })

  test('ignores non-transaction files while restoring staged work', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')
    await writeFile(statePath('transactions/.DS_Store'), '')

    await recoverApplicationTransaction(directory, {
      dataRoot: directory,
      appId: 100,
      reconcile: async () => {},
    })

    expect(
      await getResumableApplicationTransaction(directory, 100, directory),
    ).toMatchObject({ appId: 100, paused: true })
  })

  test('reconstructs partial operation progress without counting retained bytes', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', {
      'local.bin': 'local',
      'network.bin': 'net',
      'missing.bin': 'later',
    })
    await writeStagingJournal(desired, 'local')
    const journalPath = statePath('transactions/resume-test/journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal.stagedFiles = desired.manifest.files.map((file) => ({
      path: file.filename,
      size: file.size,
      sha1: file.sha_content,
      chunks: file.chunks.map((chunk) => ({
        key: `${chunk.sha.toLowerCase()}:${chunk.cb_original}`,
        offset: chunk.offset,
        size: chunk.cb_original,
      })),
    }))
    const [local, network] = journal.stagedFiles.flatMap(
      (file: { chunks: Array<{ key: string }> }) => file.chunks,
    )
    journal.completedChunks = {
      [local.key]: { source: 'local', networkBytes: '0' },
      [network.key]: { source: 'network', networkBytes: '2' },
    }
    journal.retainedBytes = '7'
    journal.logicalInstalledTotal = '20'
    await writeFile(journalPath, JSON.stringify(journal))

    expect(
      await getResumableApplicationTransaction(directory, 100, directory),
    ).toMatchObject({
      operationBytesCompleted: '8',
      operationBytesTotal: '13',
      reusedLocalBytes: '12',
      networkBytes: '2',
    })
  })

  test('rejects multiple pending transactions without mutating them', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')
    await mkdir(statePath('transactions/other'))

    await expect(
      recoverApplicationTransaction(directory, {
        dataRoot: directory,
        appId: 100,
        reconcile: async () => {},
      }),
    ).rejects.toMatchObject({ kind: 'recovery' })
    await expect(
      getResumableApplicationTransaction(directory, 100, directory),
    ).rejects.toMatchObject({ kind: 'recovery' })
    expect(await transactionEntries()).toEqual(['other', 'resume-test'])
  })

  test('preserves output-lock contention through recovery classification', async () => {
    directory = await tempDirectory()
    const contention = new OutputLockBusyError(directory)

    const error = await recoverApplicationTransaction(directory, {
      dataRoot: directory,
      appId: 100,
      reconcile: async () => {},
      acquireLock: async () => {
        throw contention
      },
    }).catch((cause) => cause)

    expect(error).toBeInstanceOf(ApplicationTransactionError)
    expect(error).not.toBeInstanceOf(OutputLockBusyError)
    expect(isOutputLockBusyError(error)).toBe(true)
  })

  test('detects archived repair evidence', async () => {
    directory = await tempDirectory()
    expect(await hasRepairFallback(directory, directory)).toBe(false)
    await mkdir(statePath('repair-fallback/pending'), {
      recursive: true,
    })
    await writeFile(statePath('repair-fallback/.DS_Store'), '')

    expect(await hasRepairFallback(directory, directory)).toBe(true)
  })

  test('archives ambiguous journals and repairs from installed metadata', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')
    await mkdir(statePath('transactions/other'))

    expect(
      await archiveUnresolvedApplicationTransaction(directory, 100, directory),
    ).toBeNull()
    expect(await transactionEntries()).toEqual([])
    expect((await readdir(statePath('repair-fallback'))).sort()).toEqual([
      'other',
      'resume-test',
    ])
    await expect(
      archiveUnresolvedApplicationTransaction(directory, 100, directory),
    ).resolves.toBeNull()
  })

  test('malformed recovery journal leaves live files and backups untouched', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'live')
    const root = statePath('transactions/bad')
    await mkdir(join(root, 'backup'), { recursive: true })
    await writeFile(join(root, 'backup/game.bin'), 'backup')
    await writeFile(join(root, 'journal.json'), '{broken')

    await expect(
      recoverApplicationTransaction(directory, {
        dataRoot: directory,
        appId: 100,
        reconcile: async () => {},
      }),
    ).rejects.toMatchObject({ kind: 'recovery' })
    expect(await text('game.bin')).toBe('live')
    expect(await text(statePath('transactions/bad/backup/game.bin'))).toBe(
      'backup',
    )
  })

  test('recovery removes completed transaction leftovers', async () => {
    directory = await tempDirectory()
    await writeFile(join(directory, 'game.bin'), 'live')
    for (const [id, phase] of [['completed', 'completed']] as const) {
      const root = statePath('transactions', id)
      await mkdir(join(root, 'staging'), { recursive: true })
      await writeFile(join(root, 'staging/residue'), 'temporary')
      await writeFile(
        join(root, 'journal.json'),
        JSON.stringify({
          version: 2,
          id,
          generation: 'generation',
          appId: 100,
          kind: 'reconcile',
          installPath: directory,
          phase,
          paused: false,
          source: [],
          desired: [],
          stagedFiles: [],
          completedChunks: {},
          logicalInstalledTotal: '0',
          retainedBytes: '0',
          oldMoves: [],
          installs: [],
          obsoleteDirectories: [],
        }),
      )
    }

    await recoverApplicationTransaction(directory, {
      dataRoot: directory,
      appId: 100,
      reconcile: async () => {},
    })

    expect(await text('game.bin')).toBe('live')
    expect(await transactionEntries()).toEqual([])
  })

  test('rejects journals belonging to another app or install path', async () => {
    directory = await tempDirectory()
    const desired = depot(10, '1', { 'game.bin': 'good' })
    await writeStagingJournal(desired, 'good')

    await expect(
      getResumableApplicationTransaction(directory, 101, directory),
    ).rejects.toMatchObject({ kind: 'recovery' })
    await expect(
      recoverApplicationTransaction(directory, {
        dataRoot: directory,
        appId: 101,
        reconcile: async () => {},
      }),
    ).rejects.toMatchObject({ kind: 'recovery' })

    const journalPath = statePath('transactions/resume-test/journal.json')
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    journal.appId = 100
    journal.installPath = `${directory}-other`
    await writeFile(journalPath, JSON.stringify(journal))

    await expect(
      getResumableApplicationTransaction(directory, 100, directory),
    ).rejects.toMatchObject({ kind: 'recovery' })
  })
})

async function tempDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'application-transaction-'))
}

async function text(path: string): Promise<string> {
  return readFile(resolve(directory!, path), 'utf8')
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(resolve(directory!, path))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function transactionEntries(): Promise<string[]> {
  try {
    return (await readdir(statePath('transactions'))).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function writeStagingJournal(
  desired: DesiredApplicationDepot,
  contents: string,
  completionKey?: string | null,
  installed: DesiredApplicationDepot[] = [],
): Promise<void> {
  const id = 'resume-test'
  const root = statePath('transactions', id)
  const staging = join(root, 'staging')
  await mkdir(staging, { recursive: true })
  const file = desired.manifest.files[0]!
  await writeFile(join(staging, file.filename), contents)
  const chunks = file.chunks.map((chunk) => ({
    key: `${chunk.sha.toLowerCase()}:${chunk.cb_original}`,
    offset: chunk.offset,
    size: chunk.cb_original,
  }))
  const key = chunks[0]?.key
  await writeFile(
    join(root, 'journal.json'),
    JSON.stringify({
      version: 3,
      id,
      generation: 'generation',
      appId: 100,
      kind: 'reconcile',
      installPath: directory,
      phase: 'staging',
      paused: true,
      source: installed.map((depot, mountIndex) => ({
        depotId: depot.depotId,
        manifestId: depot.manifest.gid_manifest,
        pinned: depot.pinned ?? false,
        mountIndex,
        ownerAppId: depot.ownerAppId ?? depot.appId,
      })),
      desired: [
        {
          depotId: desired.depotId,
          manifestId: desired.manifest.gid_manifest,
          mountIndex: 0,
          ownerAppId: desired.ownerAppId,
        },
      ],
      stagedFiles: [
        {
          path: file.filename,
          size: file.size,
          sha1: file.sha_content,
          chunks,
        },
      ],
      completedChunks:
        completionKey === null || !key
          ? {}
          : {
              [completionKey ?? key]: {
                source: 'network',
                networkBytes: '3',
              },
            },
      logicalInstalledTotal: file.size,
      retainedBytes: '0',
      retainedFileCount: 0,
      oldMoves: [],
      installs: [],
      obsoleteDirectories: [],
    }),
  )
}
