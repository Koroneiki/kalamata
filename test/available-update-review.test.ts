import { expect, test } from 'bun:test'
import {
  matchesAvailableUpdate,
  matchesAvailableUpdatePreview,
} from '../src/utils/available-updates.ts'
import type {
  AppDetails,
  AvailableUpdateCandidate,
  EligibleAppDepot,
} from '../src/types/rpc.ts'

test('accepts only the unchanged installed, eligible, unpinned public target', () => {
  const candidate = makeCandidate()
  const details = makeDetails()

  expect(matchesAvailableUpdate(details, candidate)).toBe(true)

  for (const change of [
    { installedDepotIds: [] },
    { installedDepotIds: [10, 11] },
    { depot: { pinned: true } },
    { depot: { installStatus: 'current' as const } },
    { depot: { installedManifestId: '3' } },
    { depot: { ownerAppId: 20 } },
    { depot: { manifestId: '3' } },
  ]) {
    const changed = makeDetails()
    if (change.installedDepotIds)
      changed.installedDepotIds = change.installedDepotIds
    if (change.depot) Object.assign(changed.depots[0]!, change.depot)
    expect(matchesAvailableUpdate(changed, candidate)).toBe(false)
  }

  const newlyOutdated = makeDetails()
  candidate.installedDepotIds.push(11)
  newlyOutdated.installedDepotIds.unshift(11)
  newlyOutdated.depots.push(
    depot({
      depotId: 11,
      installedManifestId: '4',
      manifestId: '4',
      installStatus: 'current',
    }),
  )
  expect(matchesAvailableUpdate(newlyOutdated, candidate)).toBe(true)
  Object.assign(newlyOutdated.depots[1]!, {
    manifestId: '5',
    installStatus: 'outdated',
  })
  expect(matchesAvailableUpdate(newlyOutdated, candidate)).toBe(false)
})

test('a later preview must still be the discovered update with no depot removals', () => {
  const candidate = makeCandidate()
  const change = {
    depotId: 10,
    action: 'update' as const,
    currentManifestId: '1',
    targetManifestId: '2',
    currentSizeBytes: '8',
    targetSizeBytes: '10',
    targetDownloadBytes: '5',
  }
  const preview = {
    depots: [change],
    counts: { install: 0, update: 1, remove: 0 },
    fileCounts: { added: 0, removed: 0, changed: 1 },
    overlaps: [],
    logicalSizeDeltaBytes: '2',
    networkPayloadUpperBoundBytes: '5',
    estimatedDownloadBytes: '5',
    estimatedStagingBytes: '10',
    stagingLogicalUpperBoundBytes: '10',
  }
  expect(matchesAvailableUpdatePreview(preview, candidate)).toBe(true)
  expect(
    matchesAvailableUpdatePreview(
      { ...preview, depots: [{ ...change, targetManifestId: '3' }] },
      candidate,
    ),
  ).toBe(false)
  expect(
    matchesAvailableUpdatePreview(
      {
        ...preview,
        depots: [change, { ...change, depotId: 11, action: 'remove' }],
      },
      candidate,
    ),
  ).toBe(false)
})

function makeCandidate(): AvailableUpdateCandidate {
  return {
    app: summary(),
    installedDepotIds: [10],
    outdatedDepots: [
      {
        depotId: 10,
        ownerAppId: 1,
        installedManifestId: '1',
        targetManifestId: '2',
        sizeBytes: '10',
        downloadBytes: '5',
      },
    ],
    totalDownloadBytes: '5',
  }
}

function makeDetails(): AppDetails {
  return {
    ...summary(),
    inLibrary: true,
    installPath: '/game',
    installedDepotIds: [10],
    depots: [depot()],
  }
}

function depot(overrides: Partial<EligibleAppDepot> = {}): EligibleAppDepot {
  return {
    depotId: 10,
    mountIndex: 0,
    ownerAppId: 1,
    ownerAppName: null,
    group: 'Base Game',
    platform: null,
    language: null,
    manifestId: '2',
    installedManifestId: '1',
    pinned: false,
    sizeBytes: '10',
    downloadBytes: '5',
    eligible: true,
    manifestStatus: 'ready',
    keyStatus: 'present',
    installStatus: 'outdated',
    selectable: true,
    ...overrides,
  }
}

function summary() {
  return {
    appId: 1,
    name: 'Example',
    developers: [],
    publishers: [],
    releaseDate: null,
    iconUrls: [],
    artworkUrl: null,
  }
}
