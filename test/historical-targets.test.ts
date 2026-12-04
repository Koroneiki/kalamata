import { afterEach, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { join } from 'node:path'
import { normalizeAppDetails } from '../src/backend/apps/product-normalizer'
import { previewApplicationOperation } from '../src/backend/operations/application-preview'
import {
  historicalTargets,
  isBuildInstalled,
  prepareHistoricalTargets,
  validateHistoricalDraft,
} from '../src/utils/historical-targets'
import { useDepotOperationDraftStore } from '../src/stores/depot-operation-drafts'
import { KalamataDatabase } from '../src/db/database'
import { DownloadQueueCoordinator } from '../src/backend/operations/download-queue'
import type { AppDetails, EligibleAppDepot } from '../src/types/rpc'
import type { GameBuild } from '../src/types/build-history'
import {
  APP_ID,
  DEPOTS,
  DLC_APP_ID,
  setupDownloadQueue,
  products,
  successfulReconciliation,
  waitForTerminal,
  install,
  type DownloadQueueFixture,
} from './backend/operations/download-queue-fixtures'

let fixture: DownloadQueueFixture | undefined
let restarted: KalamataDatabase | undefined
afterEach(async () => {
  restarted?.close()
  restarted = undefined
  await fixture?.cleanup()
  fixture = undefined
})

function app(): AppDetails {
  return {
    appId: APP_ID,
    name: 'History test',
    developers: [],
    publishers: [],
    releaseDate: null,
    iconUrls: [],
    artworkUrl: null,
    inLibrary: true,
    installPath: null,
    installedDepotIds: [],
    depots: DEPOTS.map(({ depotId }, index): EligibleAppDepot => ({
      depotId,
      mountIndex: index,
      ownerAppId: index ? DLC_APP_ID : APP_ID,
      ownerAppName: null,
      group: index ? 'DLC' : 'Base Game',
      platform: 'windows',
      language: null,
      manifestId: index ? '42' : DEPOTS[0].manifestId,
      installedManifestId: null,
      pinned: false,
      sizeBytes: '1',
      downloadBytes: '1',
      eligible: true,
      manifestStatus: 'missing',
      keyStatus: 'present',
      installStatus: 'not-installed',
      selectable: true,
    })),
  }
}
function build(): GameBuild {
  return {
    branch: 'public',
    buildId: '123',
    title: null,
    date: null,
    unresolvedReason: null,
    configuration: {
      changeId: '1',
      depots: DEPOTS.map(({ depotId, manifestId }, index) => ({
        depotId,
        manifestId,
        platform: 'windows',
        language: null,
        dlcAppId: index ? DLC_APP_ID : null,
        sharedAppId: null,
        sharedInstall: false,
      })),
    },
  }
}
const selected = DEPOTS.map(({ depotId }) => depotId)

test('historical targets use selected depots present in the build and reject unsupported metadata', () => {
  expect(historicalTargets(app(), selected, build())).toEqual(
    DEPOTS.map(({ depotId, manifestId }) => ({ depotId, manifestId })),
  )
  expect(() => historicalTargets(app(), [], build())).toThrow('Select depots')
  expect(historicalTargets(app(), [...selected, 999], build())).toEqual(
    historicalTargets(app(), selected, build()),
  )
  expect(() => historicalTargets(app(), [999], build())).toThrow(
    'No selected depots',
  )
  const unresolved = build()
  unresolved.configuration = null
  expect(() => historicalTargets(app(), selected, unresolved)).toThrow(
    'unresolved',
  )
  for (const metadata of [
    { sharedInstall: true },
    { sharedAppId: 99 },
    { dlcAppId: 99 },
    { platform: 'linux' },
    { language: 'german' },
  ]) {
    const changed = build()
    Object.assign(changed.configuration!.depots[0]!, metadata)
    expect(() => historicalTargets(app(), selected, changed)).toThrow(
      'unsupported',
    )
  }
  const changed = app()
  changed.depots[0]!.metadataSource = 'installed'
  expect(() => historicalTargets(changed, selected, build())).toThrow(
    'unsupported',
  )
  changed.depots = changed.depots.slice(1)
  expect(() => historicalTargets(changed, selected, build())).toThrow(
    'unsupported',
  )
  changed.installedDepotIds = [999]
  expect(() => historicalTargets(changed, [selected[1]!], build())).toThrow(
    'silently remove',
  )
})

test('depots added after a build are excluded from acquisition and the complete install draft', async () => {
  setActivePinia(createPinia())
  const drafts = useDepotOperationDraftStore()
  const older = build()
  older.configuration!.depots = older.configuration!.depots.slice(0, 1)
  const targets = await prepareHistoricalTargets(
    app(),
    selected,
    older,
    async (_appId, depots) => {
      expect(depots.map(({ depotId }) => depotId)).toEqual([selected[0]!])
    },
  )
  drafts.setHistoricalTargets(
    APP_ID,
    targets.map(({ depotId }) => depotId),
    targets,
    older,
  )
  expect(drafts.get(APP_ID)?.depotIds).toEqual([selected[0]!])
  expect(drafts.get(APP_ID)?.manifestTargets).toEqual([
    { depotId: DEPOTS[0]!.depotId, manifestId: DEPOTS[0]!.manifestId },
  ])
})

test('a historical rollback prepares the installed manifest for a removed base depot', async () => {
  const current = app()
  const removed = current.depots[1]!
  Object.assign(removed, {
    ownerAppId: APP_ID,
    group: 'Base Game',
    installedManifestId: '30',
    manifestId: '42',
    installStatus: 'outdated',
  })
  current.installedDepotIds = [removed.depotId]
  const older = build()
  older.configuration!.depots = older.configuration!.depots.slice(0, 1)

  await prepareHistoricalTargets(
    current,
    selected,
    older,
    async (_id, depots) => {
      expect(
        depots.map(({ depotId, manifestId }) => ({ depotId, manifestId })),
      ).toEqual([
        { depotId: selected[0]!, manifestId: DEPOTS[0].manifestId },
        { depotId: removed.depotId, manifestId: '30' },
      ])
    },
  )
})

test('equivalent platform and language lists do not reject historical targets', () => {
  const current = app()
  current.depots[0]!.platform = 'windows, linux'
  current.depots[0]!.language = 'english, german'
  const historical = build()
  historical.configuration!.depots[0]!.platform = 'linux,windows'
  historical.configuration!.depots[0]!.language = 'german,english'
  expect(historicalTargets(current, selected, historical)).toEqual(
    DEPOTS.map(({ depotId, manifestId }) => ({ depotId, manifestId })),
  )
})

test('installed builds are derived from every committed manifest, including subsets and pinned or custom content', () => {
  const installed = app()
  const known = build()
  expect(isBuildInstalled(installed, known)).toBe(false)
  installed.installedDepotIds = [selected[0]!]
  installed.depots[0]!.installedManifestId = DEPOTS[0]!.manifestId
  expect(isBuildInstalled(installed, known)).toBe(true)
  installed.depots[0]!.manifestId = '999'
  installed.depots[0]!.pinned = true
  expect(isBuildInstalled(installed, known)).toBe(true)
  installed.installedDepotIds = [...selected]
  expect(isBuildInstalled(installed, known)).toBe(false)
  installed.depots[1]!.installedManifestId = DEPOTS[1]!.manifestId
  expect(isBuildInstalled(installed, known)).toBe(true)
  installed.depots[1]!.installedManifestId = '999'
  expect(isBuildInstalled(installed, known)).toBe(false)
  installed.depots[1]!.installedManifestId = DEPOTS[1]!.manifestId
  installed.installedDepotIds.push(999)
  expect(isBuildInstalled(installed, known)).toBe(false)
  known.configuration = null
  expect(isBuildInstalled(installed, known)).toBe(false)
})

test('reclassified installed depots retain committed manifest identity for build matching', async () => {
  fixture = await setupDownloadQueue()
  await install(fixture, DEPOTS[0])
  const metadata = products()
  // Steam can stop publishing content for a depot without removing our install.
  Object.assign(metadata.baseProduct.appinfo, {
    depots: { [DEPOTS[0].depotId]: {} },
  })
  const details = await normalizeAppDetails(metadata, fixture.database)
  const depot = details.depots.find(
    ({ depotId }) => depotId === DEPOTS[0].depotId,
  )
  expect(depot?.eligible).toBe(false)
  expect(depot?.installedManifestId).toBe(DEPOTS[0].manifestId)
  expect(isBuildInstalled(details, build())).toBe(true)
})

test('resource failure cannot publish a partial draft or change installed pins; successful edits are atomic and survive details pruning', async () => {
  setActivePinia(createPinia())
  const drafts = useDepotOperationDraftStore()
  drafts.editDepotIds(APP_ID, selected)
  const before = structuredClone(JSON.parse(JSON.stringify(drafts.get(APP_ID))))
  await expect(
    prepareHistoricalTargets(app(), selected, build(), async (_id, depots) => {
      expect(depots.map(({ manifestId }) => manifestId)).toEqual(
        DEPOTS.map(({ manifestId }) => manifestId),
      )
      throw new Error('Historical manifest unavailable')
    }),
  ).rejects.toThrow('unavailable')
  expect(drafts.get(APP_ID)).toEqual(before)
  const targets = await prepareHistoricalTargets(
    app(),
    selected,
    build(),
    async () => {},
  )
  drafts.setHistoricalTargets(APP_ID, selected, targets, build())
  drafts.prune(APP_ID, new Set([selected[0]!]))
  expect(drafts.get(APP_ID)?.manifestTargets).toEqual(targets)
  expect(() =>
    drafts.setHistoricalTargets(APP_ID, selected, targets.slice(1), build()),
  ).toThrow('complete')
  expect(drafts.get(APP_ID)?.manifestTargets).toEqual(targets)
  expect(app().depots.every((depot) => !depot.pinned)).toBe(true)
})

test('saved historical drafts reject changed or missing depot metadata without dropping targets', () => {
  setActivePinia(createPinia())
  const drafts = useDepotOperationDraftStore()
  const known = build()
  const targets = historicalTargets(app(), selected, known)
  drafts.setHistoricalTargets(APP_ID, selected, targets, known)
  // A refreshed history query must not rewrite the evidence of a chosen draft.
  known.configuration!.depots[0]!.platform = 'linux'
  drafts.prune(APP_ID, new Set([selected[1]!]))
  const saved = drafts.get(APP_ID)!
  const validate = (current: AppDetails) =>
    validateHistoricalDraft(
      current,
      saved.depotIds,
      saved.manifestTargets,
      saved.historicalBuild!,
    )
  expect(() => validate(app())).not.toThrow()
  for (const metadata of [
    { ownerAppId: 999 },
    { platform: 'linux' },
    { language: 'german' },
    { metadataSource: 'installed' as const },
  ]) {
    const current = app()
    Object.assign(current.depots[0]!, metadata)
    expect(() => validate(current)).toThrow('unsupported historical')
  }
  const missing = app()
  missing.depots = missing.depots.slice(1)
  expect(() => validate(missing)).toThrow('unsupported historical')
  const reclassified = app()
  reclassified.depots[0] = {
    ...reclassified.depots[0]!,
    eligible: false,
    group: 'Unused',
    manifestStatus: null,
    keyStatus: null,
    installStatus: null,
    selectable: false,
  }
  expect(() => validate(reclassified)).toThrow('unsupported historical')
  expect(saved.depotIds).toEqual(selected)
  expect(saved.manifestTargets).toEqual(targets)
  expect(() => validate(app())).not.toThrow()
})

test('manual edits cannot leave historical overrides in a normal draft', () => {
  setActivePinia(createPinia())
  const drafts = useDepotOperationDraftStore()
  const known = build()
  const targets = historicalTargets(app(), selected, known)
  drafts.setHistoricalTargets(APP_ID, selected, targets, known)
  drafts.editDepotIds(APP_ID, [...selected])
  expect(drafts.get(APP_ID)?.historicalBuild?.buildId).toBe(known.buildId)

  drafts.editDepotIds(APP_ID, [selected[0]!])
  expect(drafts.get(APP_ID)).toEqual({
    depotIds: [selected[0]!],
    manifestTargets: [],
  })

  const manual = { depotId: selected[0]!, manifestId: '900' }
  drafts.setHistoricalTargets(APP_ID, selected, targets, known)
  drafts.setManifestTarget(APP_ID, selected, manual)
  expect(drafts.get(APP_ID)).toEqual({
    depotIds: selected,
    manifestTargets: [manual],
  })

  drafts.setHistoricalTargets(APP_ID, selected, targets, known)
  drafts.removeManifestTarget(APP_ID, selected[0]!)
  expect(drafts.get(APP_ID)).toEqual({
    depotIds: selected,
    manifestTargets: [],
  })
})

test('historical draft validation rejects incomplete or altered targets and newly hidden installed removals', () => {
  const known = build()
  const current = app()
  const targets = historicalTargets(current, selected, known)
  for (const changed of [
    targets.slice(1),
    targets.map((target) => ({ ...target, manifestId: '999' })),
  ])
    expect(() =>
      validateHistoricalDraft(current, selected, changed, known),
    ).toThrow('targets changed')
  expect(() =>
    validateHistoricalDraft(
      current,
      [...selected, 999],
      [...targets, { depotId: 999, manifestId: '999' }],
      known,
    ),
  ).toThrow('targets changed')
  current.installedDepotIds = [999]
  expect(() =>
    validateHistoricalDraft(current, selected, targets, known),
  ).toThrow('silently remove')
  expect(() =>
    validateHistoricalDraft(current, selected, targets, undefined),
  ).not.toThrow()
})

test('historical target strings reach preview, durable queue restart and committed pinned depot records without current-manifest fallback', async () => {
  fixture = await setupDownloadQueue()
  const known = build()
  const targets = historicalTargets(app(), selected, known)
  const historicalDepots = known.configuration!.depots
  const steam = {
    getProductInfoWithDlc: async () => products('42'),
    reconcileApplication: successfulReconciliation,
    previewApplicationOperation,
  }
  const queue = new DownloadQueueCoordinator(steam, fixture.database)
  const preview = await queue.previewApplicationOperation({
    appId: APP_ID,
    desiredDepotIds: selected,
    manifestTargets: targets,
    historicalDepots,
    historicalBuildId: known.buildId,
  })
  expect(preview.build).toEqual({ currentId: null, targetId: known.buildId })
  expect(
    preview.depots
      .map(({ depotId, targetManifestId }) => ({
        depotId,
        manifestId: targetManifestId,
      }))
      .sort((a, b) => a.depotId - b.depotId),
  ).toEqual([...targets].sort((a, b) => a.depotId - b.depotId))
  // Preview/cancellation have no installed records or pins to mutate.
  expect(fixture.database.getInstalls(APP_ID)).toEqual([])
  fixture.database.appendApplicationQueueItem(
    {
      id: 'historical',
      appId: APP_ID,
      kind: 'download',
      installPath: fixture.installPath,
      depotIds: selected,
      manifestTargets: targets,
      historicalDepots,
      historicalBuildId: known.buildId,
      createdAt: 1,
    },
    true,
  )
  fixture.database.close()
  restarted = await KalamataDatabase.open(
    fixture.root,
    join(import.meta.dir, '../src/db/migrations'),
  )
  expect(restarted.getApplicationQueueItems()[0]?.manifestTargets).toEqual(
    targets,
  )
  expect(restarted.getApplicationQueueItems()[0]?.historicalDepots).toEqual(
    historicalDepots,
  )
  expect(restarted.getApplicationQueueItems()[0]?.historicalBuildId).toBe(
    known.buildId,
  )
  const restored = new DownloadQueueCoordinator(steam, restarted)
  await restored.startPending()
  await waitForTerminal(restored)
  expect(restored.getOperationState().status).toBe('completed')
  expect(
    restarted
      .getInstalls(APP_ID)
      .find(({ ownerAppId }) => ownerAppId === APP_ID)?.buildId,
  ).toBe(known.buildId)
  expect(
    restarted
      .getInstalls(APP_ID)
      .map(({ depotId, installedManifestId, pinned }) => ({
        depotId,
        manifestId: installedManifestId,
        pinned,
      }))
      .sort((a, b) => a.depotId - b.depotId),
  ).toEqual(
    targets
      .map((target) => ({ ...target, pinned: true }))
      .sort((a, b) => a.depotId - b.depotId),
  )
})

test('compatibility changes while a historical install is queued prevent staging after restart', async () => {
  fixture = await setupDownloadQueue()
  const known = build()
  fixture.database.appendApplicationQueueItem(
    {
      id: 'historical-drift',
      appId: APP_ID,
      kind: 'download',
      installPath: fixture.installPath,
      depotIds: selected,
      manifestTargets: historicalTargets(app(), selected, known),
      historicalDepots: known.configuration!.depots,
      createdAt: 1,
    },
    true,
  )
  fixture.database.close()
  restarted = await KalamataDatabase.open(
    fixture.root,
    join(import.meta.dir, '../src/db/migrations'),
  )
  const fresh = products(DEPOTS[1].manifestId, 'linux')
  let staged = false
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => fresh,
      reconcileApplication(options) {
        staged = true
        return successfulReconciliation(options)
      },
    },
    restarted,
  )
  await queue.startPending()
  await waitForTerminal(queue)
  expect(queue.getOperationState()).toMatchObject({
    status: 'failed',
    error: { kind: 'historical-target' },
  })
  expect(staged).toBe(false)
  expect(restarted.getInstalls(APP_ID)).toEqual([])
})

test('base history cannot remove installed DLC published by a separate Steam product', async () => {
  fixture = await setupDownloadQueue()
  for (const depot of DEPOTS) await install(fixture, depot)
  const known = build()
  const historicalDepots = known.configuration!.depots.slice(0, 1)
  known.configuration!.depots = historicalDepots
  const current = await normalizeAppDetails(products(), fixture.database)
  expect(() => historicalTargets(current, selected, known)).toThrow(
    'outside the base app history',
  )
  const [baseDepot] = historicalDepots
  const queue = new DownloadQueueCoordinator(
    {
      getProductInfoWithDlc: async () => products(),
      reconcileApplication: successfulReconciliation,
    },
    fixture.database,
  )
  await expect(
    queue.previewApplicationOperation({
      appId: APP_ID,
      desiredDepotIds: [baseDepot!.depotId],
      manifestTargets: [
        { depotId: baseDepot!.depotId, manifestId: baseDepot!.manifestId },
      ],
      historicalDepots,
    }),
  ).rejects.toThrow("cannot be removed using the base app's build history")
  expect(fixture.database.getInstalls(APP_ID)).toHaveLength(2)
})
