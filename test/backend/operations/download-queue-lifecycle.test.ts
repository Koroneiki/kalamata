import { afterEach, expect, mock } from 'bun:test'
import { mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { installStateDirectory } from '../../../src/backend/depot/install/internal-paths.ts'
import { normalizeAppDetails } from '../../../src/backend/apps/product-normalizer.ts'
import type { ProductInfoResult } from '../../../src/backend/steam/types.ts'
import { getResumableApplicationTransaction } from '../../../src/backend/depot/install/transaction/recovery.ts'
import { DownloadHistory } from '../../../src/backend/downloads/download-history.ts'
import type { ReconcileApplicationOptions } from '../../../src/backend/depot/depot-download-service.ts'
import { downloadQueueSnapshotSchema } from '../../../src/types/rpc-schemas.ts'
import type { DownloadQueueSnapshot } from '../../../src/types/rpc.ts'
import {
  DownloadQueueCoordinator,
  type OperationLifecycleEvent,
} from '../../../src/backend/operations/download-queue.ts'
import {
  APP_ID,
  DEPOTS,
  type DownloadQueueFixture,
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

test('publishes changing active servers in download snapshots and clears them after transfer', async () => {
  const fixture = await setup()
  const started = deferred<ReconcileApplicationOptions>()
  const release = deferred<void>()
  const snapshots: DownloadQueueSnapshot[] = []
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        options.onEvent?.({ type: 'phase', phase: 'downloading' })
        started.resolve(options)
        await release.promise
        return successfulReconciliation(options)
      },
    },
    fixture.database,
    (snapshot) => snapshots.push(downloadQueueSnapshotSchema.parse(snapshot)),
  )
  try {
    await queue.start({
      appId: APP_ID,
      installPath: fixture.installPath,
      depotIds: [DEPOTS[0].depotId],
    })
    const options = await started.promise
    const urls = ['https://cdn1.example.com', 'http://cdn2.example.com:8080']
    options.onEvent?.({ type: 'content-servers', urls })
    await Promise.resolve()
    expect(snapshots.at(-1)?.operation).toMatchObject({
      status: 'active',
      phase: 'downloading',
      activeServerUrls: urls,
    })

    options.onEvent?.({ type: 'content-servers', urls: [] })
    await Promise.resolve()
    expect(snapshots.at(-1)?.operation).toMatchObject({ activeServerUrls: [] })
    release.resolve()
    await waitForTerminal(queue)
    expect(queue.getOperationState().status).toBe('completed')
    expect(queue.getOperationState()).not.toHaveProperty('activeServerUrls')
  } finally {
    release.resolve()
    await queue.shutdown()
  }
})

test('a confirmed first install creates its new game folder and updates keep that path', async () => {
  const fixture = await setup()
  const installPath = join(fixture.root, 'New Game')
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        expect(options.outputDirectory).toBe(installPath)
        expect((await stat(installPath)).isDirectory()).toBe(true)
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )
  try {
    expect(await stat(installPath).catch(() => null)).toBeNull()
    await queue.start({
      appId: APP_ID,
      installPath,
      depotIds: [DEPOTS[0].depotId],
    })
    await waitForTerminal(queue)
    expect(queue.getOperationState().status).toBe('completed')
    expect(fixture.database.getLibraryEntry(APP_ID)?.installPath).toBe(
      installPath,
    )
    await queue.queueDepotUpdate({
      appId: APP_ID,
      desiredDepotIds: DEPOTS.map(({ depotId }) => depotId),
    })
    await waitForTerminal(queue)
    expect(queue.getOperationState().status).toBe('completed')
    expect(fixture.database.getLibraryEntry(APP_ID)?.installPath).toBe(
      installPath,
    )
  } finally {
    await queue.shutdown()
  }
})

test('a rejected install does not create the proposed game folder', async () => {
  const fixture = await setup()
  const installPath = join(fixture.root, 'Not Accepted')
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  try {
    await expect(
      queue.start({ appId: 999, installPath, depotIds: [DEPOTS[0].depotId] }),
    ).rejects.toThrow('not in library')
    expect(await stat(installPath).catch(() => null)).toBeNull()
  } finally {
    await queue.shutdown()
  }
})

test('a missing installation can be forgotten and installed again in a new folder', async () => {
  const fixture = await setup()
  await install(fixture, DEPOTS[0])
  const original = fixture.database.getLibraryEntry(APP_ID)!
  const moved = join(fixture.root, 'Moved Install')
  const corrected = join(fixture.root, 'Corrected Install')
  await rename(fixture.installPath, moved)
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  try {
    expect(
      await normalizeAppDetails(products(), fixture.database),
    ).toMatchObject({
      inLibrary: true,
      installPath: fixture.installPath,
      installPathMissing: true,
      installedDepotIds: [DEPOTS[0].depotId],
    })
    await queue.forgetMissingInstallation(APP_ID, fixture.installPath)
    expect(fixture.database.getLibraryEntry(APP_ID)).toEqual({
      ...original,
      installPath: null,
      hasInstalledDepots: false,
    })
    expect((await stat(moved)).isDirectory()).toBe(true)

    await queue.start({
      appId: APP_ID,
      installPath: corrected,
      depotIds: [DEPOTS[0].depotId],
    })
    await waitForTerminal(queue)
    expect(queue.getOperationState().status).toBe('completed')
    expect(fixture.database.getLibraryEntry(APP_ID)).toMatchObject({
      installPath: corrected,
      hasInstalledDepots: true,
    })
  } finally {
    await queue.shutdown()
  }
})

test('forgetting refuses a folder that exists or still has unfinished work', async () => {
  const fixture = await setup()
  await install(fixture, DEPOTS[0])
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  try {
    await expect(
      queue.forgetMissingInstallation(APP_ID, fixture.installPath),
    ).rejects.toThrow('no longer missing')

    await rm(fixture.installPath, { recursive: true })
    const pending = join(
      installStateDirectory(fixture.database.dataRoot, fixture.installPath),
      'transactions',
      'interrupted',
    )
    await mkdir(pending, { recursive: true })
    await writeFile(join(pending, 'commit-ready'), '')
    await expect(
      queue.forgetMissingInstallation(APP_ID, fixture.installPath),
    ).rejects.toThrow('unfinished work')
    expect(fixture.database.getLibraryEntry(APP_ID)).toMatchObject({
      installPath: fixture.installPath,
      hasInstalledDepots: true,
    })
    expect((await stat(pending)).isDirectory()).toBe(true)
  } finally {
    await queue.shutdown()
  }
})

test('a game operation waits for same-game refresh and INI edits before reconciling', async () => {
  const fixture = await setup()
  const releaseRefresh = deferred<void>()
  const releaseEdit = deferred<void>()
  const editStarted = deferred<void>()
  const claimed = deferred<void>()
  let reconciled = false
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        reconciled = true
        return successfulReconciliation(options)
      },
    },
    fixture.database,
    undefined,
    undefined,
    (event) => {
      if (event.event === 'operation.started') claimed.resolve()
    },
  )
  const refresh = queue.runAppMaintenance(APP_ID, () => releaseRefresh.promise)
  const edit = queue.runAppMaintenance(APP_ID, () => {
    editStarted.resolve()
    return releaseEdit.promise
  })
  try {
    const download = queue.start({
      appId: APP_ID,
      installPath: fixture.installPath,
      depotIds: [DEPOTS[0].depotId],
    })
    await claimed.promise
    expect(reconciled).toBe(false)
    releaseRefresh.resolve()
    await editStarted.promise
    expect(reconciled).toBe(false)
    releaseEdit.resolve()
    await download
    await waitForTerminal(queue)
    expect(queue.getOperationState().status).toBe('completed')
  } finally {
    releaseRefresh.resolve()
    releaseEdit.resolve()
    await Promise.all([refresh, edit])
    await queue.shutdown()
  }
})

test('reports correlated operation lifecycle totals', async () => {
  const fixture = await setup()
  const events: OperationLifecycleEvent[] = []
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        options.onEvent?.({
          type: 'transaction',
          transactionId: 'transaction-id',
        })
        options.onEvent?.({ type: 'phase', phase: 'downloading' })
        return successfulReconciliation(options)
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

  const started = events.find((event) => event.event === 'operation.started')!
  expect(events).toContainEqual({
    event: 'operation.phase-changed',
    operationId: started.operationId,
    transactionId: 'transaction-id',
    appId: APP_ID,
    kind: 'download',
    phase: 'downloading',
  })
  expect(events).toContainEqual({
    event: 'operation.completed',
    operationId: started.operationId,
    transactionId: 'transaction-id',
    appId: APP_ID,
    kind: 'download',
    filesAdded: 1,
    filesModified: 2,
    filesDeleted: 3,
    networkBytes: '10',
    reusedLocalBytes: '20',
    desiredDepotIds: [DEPOTS[0].depotId],
    depotCount: 1,
  })
})

test('history retains operation outcomes and only counts affected depots', async () => {
  const fixture = await setup()
  const history = new DownloadHistory(fixture.root)
  await history.initialize()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
    () => {},
    () => {},
    (event) => history.recordOperation(event),
  )
  try {
    await queue.start({
      appId: APP_ID,
      installPath: fixture.installPath,
      depotIds: DEPOTS.map(({ depotId }) => depotId),
    })
    await waitForTerminal(queue)
    await queue.queueDepotUpdate({
      appId: APP_ID,
      desiredDepotIds: [DEPOTS[0].depotId],
    })
    await waitForTerminal(queue)
    await queue.repairApplication({ appId: APP_ID })
    await waitForTerminal(queue)
    await queue.queueDepotUpdate({ appId: APP_ID, desiredDepotIds: [] })
    await waitForTerminal(queue)
    await history.flush()

    const restored = new DownloadHistory(fixture.root)
    await restored.initialize()
    expect(
      restored.snapshot().map(({ operation, depotCount, status }) => ({
        operation,
        depotCount,
        status,
      })),
    ).toEqual([
      { operation: 'uninstall', depotCount: 1, status: 'completed' },
      { operation: 'repair', depotCount: 1, status: 'completed' },
      { operation: 'update', depotCount: 1, status: 'completed' },
      { operation: 'install', depotCount: 2, status: 'completed' },
    ])
  } finally {
    await queue.shutdown()
    await history.flush()
  }
})

async function waitForCompletedApp(
  queue: DownloadQueueCoordinator,
  appId: number,
): Promise<void> {
  while (true) {
    const state = queue.getOperationState()
    if (state.status === 'completed' && state.appId === appId) return
    await Bun.sleep(1)
  }
}

test('retains failures from multiple games until their existing retry path accepts new work', async () => {
  const fixture = await setup()
  const secondAppId = 30
  const secondPath = join(fixture.root, 'second-failed-install')
  await mkdir(secondPath)
  fixture.database.addLibraryEntry(secondAppId)
  fixture.database.reserveInstallPath(secondAppId, secondPath)
  let fail = true
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        if (fail) throw new Error('Download failed')
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )
  const request = {
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  }
  await queue.start(request)
  await waitForTerminal(queue)
  await queue.queueDepotUpdate({ appId: secondAppId, desiredDepotIds: [] })
  await waitForTerminal(queue)
  expect(queue.getDownloadQueue().issues?.map(({ appId }) => appId)).toEqual([
    APP_ID,
    secondAppId,
  ])

  fail = false
  await queue.start(request)
  await waitForTerminal(queue)
  expect(queue.getDownloadQueue().issues?.map(({ appId }) => appId)).toEqual([
    secondAppId,
  ])
})

test('blocks new queue acceptance while an app is being removed', async () => {
  const fixture = await setup()
  const releaseRemoval = deferred<void>()
  const removalStarted = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  const removal = queue.runWhileAppIdle(APP_ID, async () => {
    removalStarted.resolve()
    await releaseRemoval.promise
    fixture.database.removeLibraryEntry(APP_ID)
  })
  await removalStarted.promise

  let startSettled = false
  const start = queue
    .start({
      appId: APP_ID,
      installPath: fixture.installPath,
      depotIds: [DEPOTS[0].depotId],
    })
    .finally(() => {
      startSettled = true
    })
  await Bun.sleep(5)
  expect(startSettled).toBeFalse()

  releaseRemoval.resolve()
  await removal
  await expect(start).rejects.toThrow('App is not in library')
})

test('blocks library removal while a claimed download is preparing to start', async () => {
  const fixture = await setup()
  const nextAppId = APP_ID + 1
  const firstStarted = deferred<void>()
  const finishFirst = deferred<void>()
  const attemptedRemoval = deferred<string | null>()
  const secondFinished = deferred<'completed' | 'failed'>()
  fixture.database.addLibraryEntry(nextAppId)

  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        if (options.appId === APP_ID) {
          firstStarted.resolve()
          await finishFirst.promise
        }
        return successfulReconciliation(options)
      },
    },
    fixture.database,
    undefined,
    undefined,
    (event) => {
      if (event.appId !== nextAppId) return
      if (event.event === 'operation.started') {
        void queue
          .runWhileAppIdle(nextAppId, () =>
            fixture.database.removeLibraryEntry(nextAppId),
          )
          .then(
            () => attemptedRemoval.resolve(null),
            (error: Error) => attemptedRemoval.resolve(error.message),
          )
      }
      if (event.event === 'operation.completed')
        secondFinished.resolve('completed')
      if (event.event === 'operation.failed') secondFinished.resolve('failed')
    },
  )

  try {
    await queue.start({
      appId: APP_ID,
      installPath: fixture.installPath,
      depotIds: [DEPOTS[0].depotId],
    })
    await firstStarted.promise
    await queue.start({
      appId: nextAppId,
      installPath: join(fixture.root, 'second-game'),
      depotIds: [DEPOTS[0].depotId],
    })
    finishFirst.resolve()

    expect(await attemptedRemoval.promise).toBe(
      'This application is already in Downloads',
    )
    expect(await secondFinished.promise).toBe('completed')
    expect(
      fixture.database.getLibraryEntry(nextAppId)?.hasInstalledDepots,
    ).toBe(true)
  } finally {
    finishFirst.resolve()
    await queue.shutdown()
  }
})

test('start returns active operation state before product planning completes', async () => {
  const fixture = await setup()
  const planningStarted = deferred<void>()
  const productInfo = deferred<ProductInfoResult>()
  const reconcileApplication = mock(successfulReconciliation)
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => {
        planningStarted.resolve()
        return productInfo.promise
      },
      reconcileApplication,
    },
    fixture.database,
  )

  const started = await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await planningStarted.promise

  expect(started.operation).toMatchObject({
    status: 'active',
    desiredDepotIds: [DEPOTS[0].depotId],
    phase: 'planning',
  })
  expect(queue.getOperationState()).toMatchObject({
    status: 'active',
    phase: 'planning',
  })
  expect(queue.isBusyForApp(APP_ID)).toBe(true)
  expect(reconcileApplication).not.toHaveBeenCalled()
  await expect(
    queue.start({
      appId: APP_ID,
      installPath: fixture.installPath,
      depotIds: [DEPOTS[0].depotId],
    }),
  ).rejects.toThrow('already in Downloads')

  productInfo.resolve(products())
  await waitForTerminal(queue)
})

test('queues another app and starts it after the current operation', async () => {
  const fixture = await setup()
  const productInfo = deferred<ProductInfoResult>()
  const secondAppId = 30
  const secondPath = join(fixture.root, 'second-install')
  await mkdir(secondPath)
  fixture.database.addLibraryEntry(secondAppId)
  fixture.database.reserveInstallPath(secondAppId, secondPath)
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => productInfo.promise,
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  const queued = await queue.queueDepotUpdate({
    appId: secondAppId,
    desiredDepotIds: [],
  })

  expect(queued.pending).toHaveLength(1)
  expect(queued.pending[0]).toMatchObject({
    appId: secondAppId,
    kind: 'reconcile',
  })
  productInfo.resolve(products())
  await waitForCompletedApp(queue, secondAppId)
  expect(queue.getOperationState()).toMatchObject({
    status: 'completed',
    appId: secondAppId,
  })
  expect(queue.getDownloadQueue().pending).toEqual([])
})

test('cancellation aborts precommit work and yields cancelled typed state', async () => {
  const fixture = await setup()
  const planningStarted = deferred<void>()
  const productInfo = deferred<ProductInfoResult>()
  const reconcileApplication = mock(successfulReconciliation)
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => {
        planningStarted.resolve()
        return productInfo.promise
      },
      reconcileApplication,
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await planningStarted.promise
  expect(await queue.cancel()).toEqual({ accepted: true })
  productInfo.resolve(products())
  await waitForTerminal(queue)

  expect(queue.getOperationState()).toMatchObject({
    status: 'cancelled',
    kind: 'download',
    desiredDepotIds: [DEPOTS[0].depotId],
    error: { kind: 'cancellation' },
  })
  expect(reconcileApplication).not.toHaveBeenCalled()
})

test('planning rejects pause but remains cancellable', async () => {
  const fixture = await setup()
  const planningStarted = deferred<void>()
  const productInfo = deferred<ProductInfoResult>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => {
        planningStarted.resolve()
        return productInfo.promise
      },
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await planningStarted.promise

  expect(await queue.pause()).toEqual({
    accepted: false,
    reason: 'invalid-phase',
  })
  expect(queue.getOperationState()).toMatchObject({
    status: 'active',
    phase: 'planning',
  })
  expect(await queue.cancel()).toEqual({ accepted: true })
  productInfo.resolve(products())
  await waitForTerminal(queue)
  expect(queue.getOperationState()).toMatchObject({ status: 'cancelled' })
})

test('cancellation is rejected after committing starts', async () => {
  const fixture = await setup()
  const committing = deferred<void>()
  const releaseCommit = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        options.onEvent?.({ type: 'phase', phase: 'committing' })
        committing.resolve()
        await releaseCommit.promise
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await committing.promise
  expect(await queue.cancel()).toEqual({
    accepted: false,
    reason: 'commit-in-progress',
  })

  releaseCommit.resolve()
  await waitForTerminal(queue)
  expect(queue.getOperationState()).toMatchObject({ status: 'completed' })
})

test('cancellation is rejected while metadata reconciliation is committing', async () => {
  const fixture = await setup()
  await install(fixture, DEPOTS[0])
  const reconciling = deferred<void>()
  const finish = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        options.onEvent?.({ type: 'phase', phase: 'reconciling' })
        reconciling.resolve()
        await finish.promise
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )

  await queue.repairApplication({ appId: APP_ID })
  await reconciling.promise

  expect(await queue.cancel()).toEqual({
    accepted: false,
    reason: 'commit-in-progress',
  })
  finish.resolve()
  await waitForTerminal(queue)
})

test('releases the install path after a successful uninstall', async () => {
  const fixture = await setup()
  await install(fixture, DEPOTS[0])
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  await queue.queueDepotUpdate({ appId: APP_ID, desiredDepotIds: [] })
  await waitForTerminal(queue)

  expect(fixture.database.getInstalls(APP_ID)).toEqual([])
  expect(fixture.database.getLibraryEntry(APP_ID)?.installPath).toBeNull()
})

test('pause keeps the queue occupied and resume continues the operation', async () => {
  const fixture = await setup()
  const downloading = deferred<void>()
  const urls = ['https://cdn1.example.com', 'https://cdn2.example.com']
  let calls = 0
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        calls++
        if (calls === 1) {
          await writeQueueStagingJournal(options)
          options.onEvent?.({ type: 'phase', phase: 'downloading' })
          options.onEvent?.({ type: 'content-servers', urls })
          downloading.resolve()
          await new Promise((_, reject) =>
            options.signal!.addEventListener(
              'abort',
              () => {
                options.onEvent?.({ type: 'content-servers', urls: [urls[0]!] })
                options.onEvent?.({ type: 'content-servers', urls: [] })
                void writeQueueStagingJournal(options, true).then(() =>
                  reject(options.signal!.reason),
                )
              },
              { once: true },
            ),
          )
        }
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await downloading.promise
  expect(await queue.pause()).toEqual({ accepted: true })
  await waitForTerminal(queue)
  expect(queue.getOperationState()).toMatchObject({
    status: 'paused',
    activeServerUrls: urls,
  })
  expect(queue.resume()).toEqual({ accepted: true })
  await waitForTerminal(queue)
  expect(queue.getOperationState().status).toBe('completed')
  expect(calls).toBe(2)
})

test('priority can pause file preparation to start the selected queued app', async () => {
  const fixture = await setup()
  const selectedAppId = 30
  const selectedPath = join(fixture.root, 'selected-install')
  await mkdir(selectedPath)
  fixture.database.addLibraryEntry(selectedAppId)
  fixture.database.reserveInstallPath(selectedAppId, selectedPath)
  const preparingFiles = deferred<void>()
  const selectedStarted = deferred<void>()
  const finishSelected = deferred<void>()
  let currentCalls = 0
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        if (options.appId === APP_ID && currentCalls++ === 0) {
          await writeQueueStagingJournal(options)
          options.onEvent?.({ type: 'phase', phase: 'preparing-files' })
          preparingFiles.resolve()
          await new Promise((_, reject) =>
            options.signal!.addEventListener(
              'abort',
              () => {
                void writeQueueStagingJournal(options, true).then(() =>
                  reject(options.signal!.reason),
                )
              },
              { once: true },
            ),
          )
        }
        if (options.appId === selectedAppId) {
          selectedStarted.resolve()
          await finishSelected.promise
        }
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await preparingFiles.promise
  const queued = await queue.queueDepotUpdate({
    appId: selectedAppId,
    desiredDepotIds: [],
  })
  await queue.prioritizeQueuedOperation(queued.pending[0]!.id)
  await selectedStarted.promise

  expect(queue.getOperationState()).toMatchObject({
    status: 'active',
    appId: selectedAppId,
  })
  expect(queue.getDownloadQueue().pending.map(({ appId }) => appId)).toEqual([
    APP_ID,
  ])
  expect(
    await getResumableApplicationTransaction(
      await realpath(fixture.installPath),
      APP_ID,
      fixture.database.dataRoot,
    ),
  ).not.toBeNull()

  finishSelected.resolve()
  await waitForCompletedApp(queue, APP_ID)
  expect(queue.getDownloadQueue().pending).toEqual([])
  expect(currentCalls).toBe(2)
})

test('priority waits when the current operation is committing', async () => {
  const fixture = await setup()
  const selectedAppId = 30
  const selectedPath = join(fixture.root, 'selected-install')
  await mkdir(selectedPath)
  fixture.database.addLibraryEntry(selectedAppId)
  fixture.database.reserveInstallPath(selectedAppId, selectedPath)
  const committing = deferred<void>()
  const finishCurrent = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        if (options.appId === APP_ID) {
          options.onEvent?.({ type: 'phase', phase: 'committing' })
          committing.resolve()
          await finishCurrent.promise
        }
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await committing.promise
  const queued = await queue.queueDepotUpdate({
    appId: selectedAppId,
    desiredDepotIds: [],
  })
  const prioritized = await queue.prioritizeQueuedOperation(
    queued.pending[0]!.id,
  )

  expect(prioritized.operation).toMatchObject({
    status: 'active',
    appId: APP_ID,
    phase: 'committing',
  })
  expect(prioritized.pending.map(({ appId }) => appId)).toEqual([selectedAppId])
  finishCurrent.resolve()
  await waitForCompletedApp(queue, selectedAppId)
})

test('priority rejects preparation failure and keeps the selected row', async () => {
  const fixture = await setup()
  const selectedAppId = 30
  const selectedPath = join(fixture.root, 'selected-install')
  await mkdir(selectedPath)
  const transactionPath = join(
    installStateDirectory(fixture.database.dataRoot, selectedPath),
    'transactions',
    'broken',
  )
  await mkdir(transactionPath, { recursive: true })
  await writeFile(join(transactionPath, 'journal.json'), '{broken')
  fixture.database.addLibraryEntry(selectedAppId)
  fixture.database.reserveInstallPath(selectedAppId, selectedPath)
  fixture.database.appendApplicationQueueItem({
    id: 'selected',
    appId: selectedAppId,
    kind: 'reconcile',
    installPath: selectedPath,
    depotIds: [],
    createdAt: 1,
  })
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  await expect(queue.prioritizeQueuedOperation('selected')).rejects.toThrow()

  expect(queue.getOperationState()).toEqual({ status: 'idle' })
  expect(queue.getDownloadQueue().pending.map(({ id }) => id)).toEqual([
    'selected',
  ])
})

test('malformed precommit work can be removed from the queue', async () => {
  const fixture = await setup()
  const transactionPath = join(
    installStateDirectory(fixture.database.dataRoot, fixture.installPath),
    'transactions',
    'broken',
  )
  await mkdir(transactionPath, { recursive: true })
  await writeFile(join(transactionPath, 'journal.json'), '{broken')
  fixture.database.appendApplicationQueueItem({
    id: 'malformed',
    appId: APP_ID,
    kind: 'reconcile',
    installPath: fixture.installPath,
    depotIds: [],
    createdAt: 1,
  })
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )

  const snapshot = await queue.removeQueuedOperation('malformed')

  expect(snapshot.pending).toEqual([])
  expect(fixture.database.getApplicationQueueItem('malformed')).toBeNull()
})

test('failed priority preparation does not restart completed work', async () => {
  const fixture = await setup()
  const selectedAppId = 30
  const selectedPath = join(fixture.root, 'selected-install')
  await mkdir(selectedPath)
  const transactionPath = join(
    installStateDirectory(fixture.database.dataRoot, selectedPath),
    'transactions',
    'broken',
  )
  await mkdir(transactionPath, { recursive: true })
  await writeFile(join(transactionPath, 'journal.json'), '{broken')
  fixture.database.addLibraryEntry(selectedAppId)
  fixture.database.reserveInstallPath(selectedAppId, selectedPath)
  fixture.database.appendApplicationQueueItem({
    id: 'selected',
    appId: selectedAppId,
    kind: 'reconcile',
    installPath: selectedPath,
    depotIds: [],
    createdAt: 1,
  })
  const staging = deferred<void>()
  let currentCalls = 0
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        if (options.appId === APP_ID) {
          currentCalls++
          options.onEvent?.({ type: 'phase', phase: 'staging' })
          staging.resolve()
          await new Promise<void>((resolve) =>
            options.signal!.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          )
        }
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await staging.promise
  await expect(queue.prioritizeQueuedOperation('selected')).rejects.toThrow()

  expect(queue.getOperationState()).toMatchObject({
    status: 'completed',
    appId: APP_ID,
  })
  expect(currentCalls).toBe(1)
  expect(queue.getDownloadQueue().pending.map(({ id }) => id)).toEqual([
    'selected',
  ])
})

test('completed work is not left queued when a priority pause fails', async () => {
  const fixture = await setup()
  const selectedAppId = 30
  const selectedPath = join(fixture.root, 'selected-install')
  await mkdir(selectedPath)
  fixture.database.addLibraryEntry(selectedAppId)
  fixture.database.reserveInstallPath(selectedAppId, selectedPath)
  const staging = deferred<void>()
  const finishSelected = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        if (options.appId === APP_ID) {
          options.onEvent?.({ type: 'phase', phase: 'staging' })
          staging.resolve()
          await new Promise<void>((resolve) =>
            options.signal!.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          )
        } else {
          await finishSelected.promise
        }
        return successfulReconciliation(options)
      },
    },
    fixture.database,
  )

  await queue.start({
    appId: APP_ID,
    installPath: fixture.installPath,
    depotIds: [DEPOTS[0].depotId],
  })
  await staging.promise
  const queued = await queue.queueDepotUpdate({
    appId: selectedAppId,
    desiredDepotIds: [],
  })
  await queue.prioritizeQueuedOperation(queued.pending[0]!.id)

  expect(queue.getOperationState()).toMatchObject({
    status: 'active',
    appId: selectedAppId,
  })
  expect(queue.getDownloadQueue().pending).toEqual([])
  finishSelected.resolve()
  await waitForCompletedApp(queue, selectedAppId)
})

test('cancel overrides a pending pause and discards resumable work', async () => {
  const fixture = await setup()
  const staging = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        await writeQueueStagingJournal(options)
        options.onEvent?.({ type: 'phase', phase: 'staging' })
        staging.resolve()
        await new Promise((_, reject) =>
          options.signal!.addEventListener(
            'abort',
            () => {
              void writeQueueStagingJournal(options, true).then(() =>
                reject(options.signal!.reason),
              )
            },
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
  await staging.promise
  expect(await queue.pause()).toEqual({ accepted: true })
  await expect(queue.cancel()).resolves.toEqual({ accepted: true })
  await waitForTerminal(queue)

  expect(queue.getOperationState().status).toBe('cancelled')
  expect(
    await getResumableApplicationTransaction(
      fixture.installPath,
      APP_ID,
      fixture.database.dataRoot,
    ),
  ).toBeNull()
})

test('resume is rejected while paused cancellation is pending', async () => {
  const fixture = await setup()
  const staging = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        await writeQueueStagingJournal(options)
        options.onEvent?.({ type: 'phase', phase: 'staging' })
        staging.resolve()
        await new Promise((_, reject) =>
          options.signal!.addEventListener(
            'abort',
            () => {
              void writeQueueStagingJournal(options, true).then(() =>
                reject(options.signal!.reason),
              )
            },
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
  await staging.promise
  expect(await queue.pause()).toEqual({ accepted: true })
  await waitForTerminal(queue)

  const cancellation = queue.cancel()
  expect(queue.resume()).toEqual({
    accepted: false,
    reason: 'no-resumable-operation',
  })
  await expect(cancellation).resolves.toEqual({ accepted: true })
  expect(queue.getOperationState().status).toBe('cancelled')
})

test('shutdown aborts and awaits precommit work and prevents new work', async () => {
  const fixture = await setup()
  const entered = deferred<void>()
  const aborted = deferred<void>()
  const releaseCleanup = deferred<void>()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: async (options) => {
        await writeQueueStagingJournal(options)
        entered.resolve()
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener(
            'abort',
            () => {
              aborted.resolve()
              resolve()
            },
            { once: true },
          ),
        )
        await releaseCleanup.promise
        options.signal!.throwIfAborted()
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
  let shutdownResolved = false
  const shutdown = queue.shutdown().then(() => {
    shutdownResolved = true
  })
  await aborted.promise
  await Promise.resolve()
  expect(shutdownResolved).toBe(false)

  releaseCleanup.resolve()
  await shutdown
  expect(queue.getOperationState()).toMatchObject({ status: 'resumable' })
  await expect(
    getResumableApplicationTransaction(
      await realpath(fixture.installPath),
      APP_ID,
      fixture.database.dataRoot,
    ),
  ).resolves.not.toBeNull()
  await expect(
    queue.start({
      appId: APP_ID,
      installPath: fixture.installPath,
      depotIds: [DEPOTS[0].depotId],
    }),
  ).rejects.toThrow('shutting down')
})

test('shutdown awaits cancellation of paused work', async () => {
  const fixture = await setup()
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  await writeQueueStagingJournal(
    {
      dataRoot: fixture.database.dataRoot,
      kind: 'download',
      appId: APP_ID,
      outputDirectory: fixture.installPath,
      installedDepots: [],
      desiredDepots: [],
      reconcile: async () => {},
    },
    true,
  )
  fixture.database.reserveInstallPath(APP_ID, fixture.installPath)
  await queue.restoreInterrupted()

  const cancellation = queue.cancel()
  await queue.shutdown()
  await expect(cancellation).resolves.toEqual({ accepted: true })
  expect(fixture.database.getLibraryEntry(APP_ID)?.installPath).toBeNull()
})
