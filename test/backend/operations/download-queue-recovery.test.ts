import { afterEach, expect, mock } from 'bun:test'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { installStateDirectory } from '../../../src/backend/depot/install/internal-paths.ts'
import type { ReconcileApplicationOptions } from '../../../src/backend/depot/depot-download-service.ts'
import { parseManifest } from '../../../src/backend/depot/manifests/manifest-codec.ts'
import { ApplicationTransactionError } from '../../../src/backend/depot/install/transaction/types.ts'
import {
  getResumableApplicationTransaction,
  hasRepairFallback,
  recoverApplicationTransaction,
} from '../../../src/backend/depot/install/transaction/recovery.ts'
import {
  DownloadQueueCoordinator,
  type OperationLifecycleEvent,
} from '../../../src/backend/operations/download-queue.ts'
import {
  APP_ID,
  DEPOTS,
  DLC_APP_ID,
  type DownloadQueueFixture,
  addQueueManifest,
  deferred,
  install,
  products,
  queueTest as test,
  setupDownloadQueue,
  successfulReconciliation,
  waitForTerminal,
  writeQueueStagingJournal,
} from './download-queue-fixtures.ts'

let currentFixture: DownloadQueueFixture | undefined

afterEach(async () => {
  await currentFixture?.cleanup()
  currentFixture = undefined
})

async function setup(): Promise<DownloadQueueFixture> {
  currentFixture = await setupDownloadQueue()
  return currentFixture
}

test('unavailable resources remain resumable after staging begins', async () => {
  const fixture = await setup()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        await writeQueueStagingJournal(options)
        throw new ApplicationTransactionError(
          'unavailable-resource',
          'no content servers',
        )
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await waitForTerminal(queue)

  expect(queue.getOperationState()).toMatchObject({
    status: 'resumable',
    error: { kind: 'unavailable-resource' },
  })
})

test('transfer exhaustion remains resumable and cancellable', async () => {
  const fixture = await setup()
  let attempts = 0
  const events: OperationLifecycleEvent[] = []
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        attempts++
        await writeQueueStagingJournal(options)
        throw new ApplicationTransactionError(
          'transfer-exhausted',
          'no content servers',
        )
      },
    },
    fixture.database,
    () => {},
    () => {},
    (event) => events.push(event),
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await waitForTerminal(queue)
  expect(queue.resume()).toEqual({ accepted: true })
  await waitForTerminal(queue)

  expect(attempts).toBe(2)
  expect(queue.getOperationState()).toMatchObject({
    status: 'resumable',
    error: { kind: 'transfer-exhausted' },
  })
  await expect(queue.cancel()).resolves.toEqual({ accepted: true })
  expect(queue.getOperationState().status).toBe('cancelled')
  const started = events.find((event) => event.event === 'operation.started')!
  expect(events).toContainEqual(
    expect.objectContaining({
      event: 'operation.cancelled',
      operationId: started.operationId,
      appId: APP_ID,
      kind: 'download',
    }),
  )
  await expect(
    getResumableApplicationTransaction(
      fixture.installPath,
      APP_ID,
      fixture.database.dataRoot,
    ),
  ).resolves.toBeNull()
})

test('resume keeps the saved manifest after the public target advances', async () => {
  const fixture = await setup()
  const depot = DEPOTS[0]
  let latestManifestId: string = depot.manifestId
  const reconcileApplication = mock(
    async (options: ReconcileApplicationOptions) => {
      if (reconcileApplication.mock.calls.length > 1)
        return successfulReconciliation(options)
      await writeQueueStagingJournal(options)
      throw new ApplicationTransactionError(
        'transfer-exhausted',
        'CDN unavailable',
      )
    },
  )
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () =>
        products(undefined, undefined, {
          buildId: '123',
          manifestId: latestManifestId,
          changeId: 6,
        }),
      reconcileApplication,
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [depot.depotId],
  })
  await waitForTerminal(queue)
  expect(queue.getOperationState().status).toBe('resumable')
  latestManifestId = '20'
  await addQueueManifest(fixture.database, depot.depotId, latestManifestId)

  expect(queue.resume()).toEqual({ accepted: true })
  await waitForTerminal(queue)
  expect(fixture.database.getInstalls(APP_ID)[0]?.installedManifestId).toBe(
    depot.manifestId,
  )
})

test('startup restores an explicitly paused download with its reserved path', async () => {
  const fixture = await setup()
  const options = await restoreOptions(fixture)
  fixture.database.reserveInstallPath(APP_ID, fixture.installPath)
  await writeQueueStagingJournal(options, true)

  await recoverApplicationTransaction(fixture.installPath, {
    dataRoot: fixture.database.dataRoot,
    appId: APP_ID,
    reconcile: async () => {},
  })
  const resumable = await getResumableApplicationTransaction(
    fixture.installPath,
    APP_ID,
    fixture.database.dataRoot,
  )
  if (!resumable) fixture.database.clearUnusedInstallPath(APP_ID)

  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  await queue.restoreInterrupted()

  expect(fixture.database.getLibraryEntry(APP_ID)?.installPath).toBe(
    fixture.installPath,
  )
  expect(queue.getOperationState()).toMatchObject({
    status: 'paused',
    appId: APP_ID,
    installPath: fixture.installPath,
  })
})

test('startup pauses a download interrupted while running until resumed', async () => {
  const fixture = await setup()
  const options = await restoreOptions(fixture)
  fixture.database.reserveInstallPath(APP_ID, fixture.installPath)
  await writeQueueStagingJournal(options, false, '12')
  const finish = deferred<void>()
  const resumed = deferred<void>()
  const reconcileApplication = mock(
    async (reconcileOptions: ReconcileApplicationOptions) => {
      resumed.resolve()
      await finish.promise
      return successfulReconciliation(reconcileOptions)
    },
  )
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication,
    },
    fixture.database,
  )

  await queue.restoreInterrupted()

  expect(queue.getOperationState()).toMatchObject({
    status: 'paused',
    appId: APP_ID,
    installPath: fixture.installPath,
    estimatedDownloadBytes: '12',
  })
  expect(reconcileApplication).not.toHaveBeenCalled()

  expect(queue.resume()).toEqual({ accepted: true })
  expect(queue.getOperationState()).toMatchObject({
    status: 'active',
    appId: APP_ID,
  })
  await resumed.promise
  expect(reconcileApplication).toHaveBeenCalledTimes(1)
  finish.resolve()
  await waitForTerminal(queue)
})

test('shutdown preserves a downloading journal even when the transfer rejects with AbortError', async () => {
  const fixture = await setup()
  const downloading = deferred<void>()
  const events: OperationLifecycleEvent[] = []
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        await writeQueueStagingJournal(options)
        options.onEvent?.({ type: 'phase', phase: 'downloading' })
        downloading.resolve()
        return new Promise<never>((_, reject) =>
          options.signal!.addEventListener(
            'abort',
            () => reject(new DOMException('Transfer aborted', 'AbortError')),
            { once: true },
          ),
        )
      },
    },
    fixture.database,
    () => {},
    () => {},
    (event) => events.push(event),
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await downloading.promise
  await queue.shutdown()

  expect(queue.getOperationState().status).toBe('resumable')
  expect(
    events.some((event) => event.event === 'operation.cancelled'),
  ).toBeFalse()
  expect(
    await getResumableApplicationTransaction(
      await realpath(fixture.installPath),
      APP_ID,
      fixture.database.dataRoot,
    ),
  ).not.toBeNull()

  const restarted = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  await restarted.restoreInterrupted()
  expect(restarted.getOperationState()).toMatchObject({
    status: 'paused',
    appId: APP_ID,
  })
  expect(restarted.resume()).toEqual({ accepted: true })
  await waitForTerminal(restarted)
  expect(restarted.getOperationState().status).toBe('completed')
})

test('startup leaves a queued paused journal under queue ownership', async () => {
  const fixture = await setup()
  fixture.database.reserveInstallPath(APP_ID, fixture.installPath)
  await writeQueueStagingJournal(await restoreOptions(fixture), true)
  fixture.database.appendApplicationQueueItem({
    id: 'queued-paused',
    appId: APP_ID,
    kind: 'download',
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
    createdAt: 1,
  })
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  await queue.restoreInterrupted()

  expect(queue.getOperationState()).toEqual({ status: 'idle' })
  expect(queue.getDownloadQueue().pending).toHaveLength(1)
})

test('removing queued paused work discards its journal first', async () => {
  const fixture = await setup()
  fixture.database.reserveInstallPath(APP_ID, fixture.installPath)
  await writeQueueStagingJournal(await restoreOptions(fixture), true)
  fixture.database.appendApplicationQueueItem({
    id: 'queued-paused',
    appId: APP_ID,
    kind: 'download',
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
    createdAt: 1,
  })
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  await queue.removeQueuedOperation('queued-paused')

  expect(
    await getResumableApplicationTransaction(
      fixture.installPath,
      APP_ID,
      fixture.database.dataRoot,
    ),
  ).toBeNull()
  expect(fixture.database.getLibraryEntry(APP_ID)?.installPath).toBeNull()
})

test('commit-ready failures require repair and keep the app protected', async () => {
  const fixture = await setup()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async () => {
        const transaction = join(
          installStateDirectory(fixture.database.dataRoot, fixture.installPath),
          'transactions',
          'pending',
        )
        await mkdir(transaction, { recursive: true })
        await writeFile(join(transaction, 'commit-ready'), '')
        throw new ApplicationTransactionError(
          'persistence',
          'database unavailable',
        )
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await waitForTerminal(queue)

  expect(queue.getOperationState()).toMatchObject({
    status: 'repair-required',
    appId: APP_ID,
  })
  expect(queue.isBusyForApp(APP_ID)).toBe(true)
})

test('repair-required protection does not block a different application', async () => {
  const fixture = await setup()
  const otherInstallPath = join(fixture.root, 'other-install')
  await mkdir(otherInstallPath)
  fixture.database.addLibraryEntry(DLC_APP_ID)
  fixture.database.reserveInstallPath(DLC_APP_ID, otherInstallPath)
  const reconcileApplication = mock(successfulReconciliation)
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication,
    },
    fixture.database,
  )
  queue.markRepairRequired(APP_ID, fixture.installPath)

  await queue.queueDepotUpdate({
    appId: DLC_APP_ID,
    desiredDepotIds: [],
  })
  await waitForTerminal(queue)

  expect(reconcileApplication).toHaveBeenCalledTimes(1)
  expect(queue.getOperationState()).toMatchObject({
    status: 'repair-required',
    appId: APP_ID,
  })
  expect(queue.isBusyForApp(APP_ID)).toBe(true)
})

test('surfaces queued recovery failures one at a time', async () => {
  const fixture = await setup()
  fixture.database.reserveInstallPath(
    APP_ID,
    await realpath(fixture.installPath),
  )
  const otherInstallPath = join(fixture.root, 'other-install')
  await mkdir(otherInstallPath)
  fixture.database.addLibraryEntry(DLC_APP_ID)
  fixture.database.reserveInstallPath(DLC_APP_ID, otherInstallPath)
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  queue.markRepairRequired(APP_ID, fixture.installPath)
  queue.markRepairRequired(DLC_APP_ID, otherInstallPath)

  expect(queue.getOperationState()).toMatchObject({
    status: 'repair-required',
    appId: APP_ID,
  })
  expect(queue.getDownloadQueue().repairRequiredAppIds).toEqual([
    APP_ID,
    DLC_APP_ID,
  ])
  await queue.repairApplication({ appId: APP_ID })
  await waitForTerminal(queue)

  expect(queue.getOperationState()).toMatchObject({
    status: 'repair-required',
    appId: DLC_APP_ID,
    installPath: otherInstallPath,
  })
  expect(queue.getDownloadQueue().repairRequiredAppIds).toEqual([DLC_APP_ID])
})

test('cleanup failure transitions to repair-required instead of staying active', async () => {
  const fixture = await setup()
  const depot = DEPOTS[0]
  await install(fixture, depot)
  const entered = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        if (options.kind === 'repair') return successfulReconciliation(options)
        const transaction = join(
          installStateDirectory(fixture.database.dataRoot, fixture.installPath),
          'transactions',
          'malformed',
        )
        await mkdir(transaction, { recursive: true })
        await writeFile(join(transaction, 'journal.json'), '{broken')
        entered.resolve()
        await new Promise((_, reject) =>
          options.signal!.addEventListener(
            'abort',
            () => reject(options.signal!.reason),
            { once: true },
          ),
        )
        throw new Error('unreachable')
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await entered.promise
  expect(await queue.cancel()).toEqual({ accepted: true })
  await waitForTerminal(queue)

  expect(queue.getOperationState()).toMatchObject({
    status: 'repair-required',
    appId: APP_ID,
  })

  await queue.repairApplication({ appId: APP_ID })
  await waitForTerminal(queue)
  expect(queue.getOperationState().status).toBe('completed')
  expect(fixture.database.getInstalls(APP_ID)[0]?.installedManifestId).toBe(
    depot.manifestId,
  )
})

test('repair falls back to the installed manifest if the journal target is unavailable', async () => {
  const fixture = await setup()
  const depot = DEPOTS[0]
  await install(fixture, depot)
  const options = await restoreOptions(fixture)
  options.desiredDepots[0]!.manifestId = '20'
  await writeQueueStagingJournal(options)
  const path = join(
    installStateDirectory(options.dataRoot, options.outputDirectory),
    'transactions',
    'queue-resume',
    'journal.json',
  )
  const saved = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...saved, phase: 'ready' }))
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  queue.markRepairRequired(APP_ID, fixture.installPath)

  await queue.repairApplication({ appId: APP_ID })
  await waitForTerminal(queue)
  expect(queue.getOperationState().status).toBe('completed')
  expect(fixture.database.getInstalls(APP_ID)[0]?.installedManifestId).toBe(
    depot.manifestId,
  )
})

test('a saved repair recovers from an unreadable commit-ready journal after restart', async () => {
  const fixture = await setup()
  const depot = DEPOTS[0]
  await install(fixture, depot)
  const stateRoot = installStateDirectory(
    fixture.database.dataRoot,
    fixture.installPath,
  )
  const transaction = join(stateRoot, 'transactions', 'interrupted')
  await mkdir(transaction, { recursive: true })
  await writeFile(join(transaction, 'commit-ready'), '')
  await writeFile(join(transaction, 'journal.json'), '{broken')
  fixture.database.appendApplicationQueueItem({
    id: 'queued-repair',
    kind: 'repair',
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [],
    createdAt: 1,
  })

  await expect(
    recoverApplicationTransaction(fixture.installPath, {
      dataRoot: fixture.database.dataRoot,
      appId: APP_ID,
      reconcile: async () => {},
    }),
  ).rejects.toThrow('Malformed journal')
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        expect(
          await readFile(
            join(stateRoot, 'repair-fallback', 'interrupted', 'journal.json'),
            'utf8',
          ),
        ).toBe('{broken')
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )
  queue.markRepairRequired(APP_ID, fixture.installPath)
  await queue.startPending()
  await waitForTerminal(queue)

  expect(queue.getOperationState().status).toBe('completed')
  expect(queue.getDownloadQueue().pending).toEqual([])
  expect(queue.getDownloadQueue().repairRequiredAppIds).toEqual([])
  expect(fixture.database.getInstalls(APP_ID)[0]?.installedManifestId).toBe(
    depot.manifestId,
  )
  expect(
    await hasRepairFallback(fixture.installPath, fixture.database.dataRoot),
  ).toBe(false)
})

async function restoreOptions(
  fixture: DownloadQueueFixture,
): Promise<ReconcileApplicationOptions> {
  const depot = DEPOTS[0]
  const row = fixture.database
    .getManifestRows(depot.depotId)
    .find(({ manifestId }) => manifestId === depot.manifestId)!
  const depotKey = Buffer.from(depot.key, 'hex')
  const manifest = parseManifest(
    await readFile(join(fixture.database.dataRoot, row.relativePath)),
    depotKey,
  )
  return {
    dataRoot: fixture.database.dataRoot,
    kind: 'download',
    appId: APP_ID,
    outputDirectory: fixture.installPath,
    installedDepots: [],
    desiredDepots: [
      {
        depotId: depot.depotId,
        ownerAppId: APP_ID,
        manifestId: depot.manifestId,
        manifest,
        depotKey,
      },
    ],
    reconcile: async () => {},
  }
}
