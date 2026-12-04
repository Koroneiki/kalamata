import { afterEach, expect, test } from 'bun:test'
import { AvailableUpdateService } from '../../../src/backend/apps/available-update-service'
import { normalizeAppDetails } from '../../../src/backend/apps/product-normalizer'
import { previewApplicationOperation } from '../../../src/backend/operations/application-preview'
import { DownloadQueueCoordinator } from '../../../src/backend/operations/download-queue'
import {
  addQueueManifest,
  APP_ID,
  DEPOTS,
  install,
  products,
  setupDownloadQueue,
  successfulReconciliation,
  waitForTerminal,
} from './download-queue-fixtures'

let fixture: Awaited<ReturnType<typeof setupDownloadQueue>> | undefined
afterEach(async () => {
  await fixture?.cleanup()
  fixture = undefined
})

test('the live snapshot and update preview follow manifests even when the build ID does not change', async () => {
  fixture = await setupDownloadQueue()
  const { database } = fixture
  const [base, dlc] = DEPOTS
  const second = '456'
  const third = '789'
  await addQueueManifest(database, base.depotId, second)
  await addQueueManifest(database, base.depotId, third)
  // An installation created before build provenance was tracked.
  await install(fixture, base)
  const request = { appId: APP_ID, desiredDepotIds: [base.depotId] }
  let feed = products(undefined, 'windows', {
    buildId: '123',
    manifestId: second,
    changeId: 2,
  })
  const steam = {
    getProductInfoWithDlc: async () => feed,
    getProductInfoWithDlcBatch: async () => new Map([[APP_ID, feed]]),
  }
  const updates = new AvailableUpdateService(steam, database)
  const queue = new DownloadQueueCoordinator(
    {
      ...steam,
      reconcileApplication: successfulReconciliation,
      previewApplicationOperation,
    },
    database,
  )

  expect(
    (await normalizeAppDetails(feed, database)).currentPublicBuild,
  ).toMatchObject({
    buildId: '123',
    changeId: '2',
    depots: [{ depotId: base.depotId, manifestId: second }],
  })
  expect((await queue.previewApplicationOperation(request)).build).toEqual({
    currentId: null,
    targetId: '123',
  })
  expect(database.getInstalls(APP_ID)[0]?.buildId).toBeUndefined()
  await queue.queueDepotUpdate(request)
  await waitForTerminal(queue)

  feed = products(undefined, 'windows', {
    buildId: '123',
    manifestId: third,
    changeId: 3,
  })
  expect(
    (await normalizeAppDetails(feed, database)).currentPublicBuild,
  ).toMatchObject({
    buildId: '123',
    changeId: '3',
    depots: [{ depotId: base.depotId, manifestId: third }],
  })
  expect(await updates.check(APP_ID)).toMatchObject({
    status: 'available',
    candidate: {
      outdatedDepots: [
        { installedManifestId: second, targetManifestId: third },
      ],
    },
  })
  expect(await queue.previewApplicationOperation(request)).toMatchObject({
    build: { currentId: '123', targetId: '123' },
    depots: [
      { action: 'update', currentManifestId: second, targetManifestId: third },
    ],
  })
  await queue.queueDepotUpdate(request)
  await waitForTerminal(queue)
  expect(database.getInstalls(APP_ID)).toMatchObject([
    { installedManifestId: third, buildId: '123', pinned: false },
  ])

  feed = products(undefined, 'windows', {
    buildId: '124',
    manifestId: third,
    changeId: 4,
  })
  expect((await updates.check(APP_ID)).status).toBe('current')
  expect((await queue.previewApplicationOperation(request)).depots).toEqual([])
  expect(
    await queue.previewApplicationOperation({
      ...request,
      desiredDepotIds: [...request.desiredDepotIds, dlc.depotId],
    }),
  ).toMatchObject({
    build: { currentId: '123', targetId: '123' },
    depots: [{ depotId: dlc.depotId, action: 'install' }],
  })

  feed = products(undefined, 'windows', {
    buildId: '125',
    manifestId: second,
    changeId: 5,
  })
  expect((await queue.previewApplicationOperation(request)).build).toEqual({
    currentId: '123',
    targetId: '125',
  })
  const custom = {
    ...request,
    manifestTargets: [{ depotId: base.depotId, manifestId: base.manifestId }],
  }
  expect((await queue.previewApplicationOperation(custom)).build).toEqual({
    currentId: '123',
    targetId: null,
  })
  await queue.queueDepotUpdate(custom)
  await waitForTerminal(queue)
  expect(database.getInstalls(APP_ID)[0]?.buildId).toBeUndefined()
})

test('a public update retains an installed depot that disappeared from Steam metadata', async () => {
  fixture = await setupDownloadQueue()
  const [base, retired] = DEPOTS
  await install(fixture, base)
  await install(fixture, retired)
  const targetManifestId = '456'
  await addQueueManifest(fixture.database, base.depotId, targetManifestId)
  const feed = products(undefined, 'windows', {
    buildId: '123',
    manifestId: targetManifestId,
    changeId: 2,
  })
  feed.dlcProducts = []
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => feed,
      reconcileApplication: successfulReconciliation,
      previewApplicationOperation,
    },
    fixture.database,
  )
  const request = {
    appId: APP_ID,
    desiredDepotIds: [base.depotId, retired.depotId],
  }
  expect(
    (await queue.previewApplicationOperation(request)).depots,
  ).toMatchObject([
    { depotId: base.depotId, action: 'update', targetManifestId },
  ])
  await queue.queueDepotUpdate(request)
  await waitForTerminal(queue)
  expect(queue.getOperationState().status).toBe('completed')
  expect(fixture.database.getInstalls(APP_ID)).toMatchObject([
    {
      depotId: base.depotId,
      installedManifestId: targetManifestId,
      pinned: false,
    },
    {
      depotId: retired.depotId,
      installedManifestId: retired.manifestId,
      pinned: false,
    },
  ])
})
