import { afterEach, expect, test } from 'bun:test'
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  mkdir,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'cheerio/slim'
import {
  parseBuildRss,
  parseHistoryHtml,
} from '../src/backend/apps/build-history/sources'
import { replayHistory } from '../src/backend/apps/build-history/replay'
import { BuildHistoryService } from '../src/backend/apps/build-history/service'
import type {
  HistoryChange,
  HistoryOperation,
} from '../src/backend/apps/build-history/model'
import { readBuildHistorySelection } from '../src/bun/import-build-history'
import {
  createHistoryAnchor,
  getCurrentPublicBuild,
} from '../src/backend/apps/build-history/anchor'
import type { HistoryAnchor } from '../src/backend/apps/build-history/model'
import { historyEventId } from '../src/backend/apps/build-history/model'
import type { ProductInfo } from '../src/backend/steam/types'
import { buildHistoryImportOutcome } from '../src/utils/build-history-import'

const appId = 3493540
const sample = await readFile(
  new URL('./data/build-history.html', import.meta.url),
  'utf8',
)
const { changes } = parseHistoryHtml(appId, sample)
const partialSample = await readFile(
  new URL('./data/build-history-partial.html', import.meta.url),
  'utf8',
)
const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})
async function root() {
  const path = await mkdtemp(join(tmpdir(), 'build-history-'))
  roots.push(path)
  return path
}
function resolve(history: HistoryChange[]) {
  return replayHistory({
    changes: history,
    slices: [history.map(historyEventId)],
  })
}
function op(
  key: HistoryOperation['key'],
  depotId: number | null,
  old: string | null,
  value: string | null,
  branch: string | null = 'public',
): HistoryOperation {
  return {
    branch,
    depotId,
    key,
    old,
    value,
    operation: old === null ? 'add' : value === null ? 'remove' : 'change',
  }
}
function change(
  id: string,
  operations: HistoryOperation[],
  baseline = false,
): HistoryChange {
  return { changeId: id, date: Number(id), operations, baseline }
}
function page(ids: string[]) {
  const $ = load(sample)
  $('.panel-history').each((_, panel) => {
    if (!ids.includes($(panel).attr('data-changeid')!)) $(panel).remove()
  })
  return $.html()
}
function rss(
  buildId = '25962684',
  description = `Public update (SteamDB Build ${buildId})`,
) {
  return `<rss><channel><link>https://steamdb.info/app/${appId}/patchnotes/</link><item><guid>build#${buildId}</guid><title>Game update for 22 October 2026</title><description>${description}</description><link>https://steamdb.info/patchnotes/${buildId}/?utm_source=rss</link><pubDate>Thu, 22 Oct 2026 13:01:59 +0000</pubDate></item></channel></rss>`
}

function currentProduct(
  manifestId: `${number}` = '3512319404653808464',
  changenumber = 40033706,
): ProductInfo {
  const appinfo = {
    appid: '2379780',
    common: { name: 'History fixture', type: 'game', gameid: '2379780' },
    depots: {
      branches: { public: { buildid: '17459173', timeupdated: '1740421315' } },
      '2379781': {
        config: { oslist: 'windows' },
        manifests: {
          public: { gid: manifestId, size: '1', download: '1' },
        },
      },
      '2379782': {
        config: { oslist: 'macos' },
        manifests: {
          public: { gid: '1898957422191678575', size: '1', download: '1' },
        },
      },
      // This unchanged DLC is deliberately absent from the history excerpt.
      '5001': {
        config: { language: 'english' },
        dlcappid: '5000',
        manifests: {
          public: { gid: '9999999999999999999', size: '1', download: '1' },
        },
      },
    },
  } as const
  return {
    appId: 2379780,
    changenumber,
    missingToken: false,
    appinfo,
  }
}

function depotState(
  depotId: number,
  manifestId: string,
): HistoryAnchor['depots'][number] {
  return {
    depotId,
    manifestId,
    platform: null,
    language: null,
    dlcAppId: null,
    sharedAppId: null,
    sharedInstall: false,
  }
}

function withDepotHistory(markup: string) {
  const $ = load(partialSample)
  $(
    '.panel-history[data-changeid="27640990"] > ul.app-history > li > span > ul.app-history',
  ).prepend(markup)
  return $.html()
}

test.each(['added', 'removed'])(
  'size metadata and %s empty depot manifest placeholders do not change resolved configurations',
  (operation) => {
    const tag = operation === 'added' ? 'ins' : 'del'
    const html = withDepotHistory(`
      <li class="diff-modified"><span><i>Depot 2379781 maxsize:</i><del>123</del><ins>456</ins></span></li>
      <li class="diff-${operation}"><span><i>Depot 2379782 gid:</i><${tag}></${tag}><span class="muted">[macOS]</span></span></li>
    `)
    const parsed = parseHistoryHtml(2379780, html)
    const original = parseHistoryHtml(2379780, partialSample)
    const anchor = createHistoryAnchor(
      currentProduct(),
      original.changes,
      original.currentChangeId,
    )!
    const replay = (changes: HistoryChange[]) =>
      replayHistory({
        changes,
        slices: [changes.map(historyEventId)],
        anchors: [anchor],
      })
    expect(replay(parsed.changes)).toEqual(replay(original.changes))
    expect(
      replay(parsed.changes).every((build) => build.configuration !== null),
    ).toBe(true)
  },
)

test.each([
  '<li class="diff-added"><span><i>Depot 2379782 gid:</i><ins>123</ins></span></li>',
  '<li class="diff-removed"><span><i>Depot 2379782 gid:</i><del>123</del></span></li>',
  '<li class="diff-modified"><span><i>Depot 2379782 gid:</i><del></del><ins></ins></span></li>',
  '<li class="diff-added"><span><i>Depot 2379782 gid:</i></span></li>',
  '<li><span>Changed <span class="branch-name">public</span> branch<ul class="app-history"><li class="diff-added"><span><i>Depot 2379782 gid:</i><ins></ins></span></li></ul></span></li>',
])(
  'unknown, malformed and branch-scoped depot evidence is not ignored: %s',
  (markup) => {
    const parsed = parseHistoryHtml(2379780, withDepotHistory(markup))
    const anchor = createHistoryAnchor(
      currentProduct(),
      parsed.changes,
      parsed.currentChangeId,
    )!
    const builds = replayHistory({
      changes: parsed.changes,
      slices: [parsed.changes.map(historyEventId)],
      anchors: [anchor],
    })
    expect(builds).toHaveLength(2)
    expect(builds.every((build) => build.configuration === null)).toBe(true)
  },
)

test('partial history resolves from matching current metadata and carries depots never mentioned in the page', () => {
  const { changes, currentChangeId } = parseHistoryHtml(2379780, partialSample)
  const anchor = createHistoryAnchor(
    currentProduct(),
    changes,
    currentChangeId,
  )!
  const builds = replayHistory({
    changes,
    slices: [changes.map(historyEventId)],
    anchors: [anchor],
  })
  expect(builds.map(({ buildId }) => buildId)).toEqual(['16541019', '17459173'])
  expect(builds.every((build) => build.configuration !== null)).toBe(true)
  expect(
    builds[0]!.configuration?.depots.find((depot) => depot.depotId === 2379781),
  ).toMatchObject({
    manifestId: '1872122861877006892',
    platform: 'windows',
  })
  for (const build of builds)
    expect(
      build.configuration?.depots.find((depot) => depot.depotId === 5001),
    ).toMatchObject({
      manifestId: '9999999999999999999',
      dlcAppId: 5000,
      language: 'english',
    })
})

test('the live manifest change does not replace the imported release with the same build ID', async () => {
  const service = new BuildHistoryService(await root(), undefined, async () =>
    currentProduct(),
  )
  const imported = await service.importHtml(2379780, partialSample)
  const live = getCurrentPublicBuild(currentProduct('789', 40033707))
  const release = (await service.list(2379780)).find(
    (build) => build.buildId === live?.buildId,
  )
  expect(release).toEqual(
    imported.find(({ buildId }) => buildId === '17459173'),
  )
  expect(
    release?.configuration?.depots.find(({ depotId }) => depotId === 2379781)
      ?.manifestId,
  ).toBe('3512319404653808464')
  expect(
    live?.depots.find(({ depotId }) => depotId === 2379781)?.manifestId,
  ).toBe('789')
})

test('stale snapshots, incomplete Steam metadata and narrowly filtered pages do not establish a configuration', () => {
  const parsed = parseHistoryHtml(2379780, partialSample)
  expect(
    createHistoryAnchor(
      { ...currentProduct(), changenumber: 40033707 },
      parsed.changes,
      parsed.currentChangeId,
    ),
  ).toBeNull()
  expect(
    createHistoryAnchor(
      { ...currentProduct(), missingToken: true },
      parsed.changes,
      parsed.currentChangeId,
    ),
  ).toBeNull()
  expect(
    createHistoryAnchor(
      { ...currentProduct(), appinfo: { appid: '2379780', public_only: '1' } },
      parsed.changes,
      parsed.currentChangeId,
    ),
  ).toBeNull()
  for (const query of ['filterkey=3', 'filterkey=2&changeid=27640990']) {
    const narrow = parseHistoryHtml(
      2379780,
      partialSample.replace('?filterkey=2#main', `?${query}#main`),
    )
    expect(
      createHistoryAnchor(
        currentProduct(),
        narrow.changes,
        narrow.currentChangeId,
      ),
    ).toBeNull()
  }
  expect(
    resolve(parsed.changes).every((build) => build.configuration === null),
  ).toBe(true)
})

test('snapshot replay stops at disconnected, contradictory and unsupported evidence', () => {
  const history = [
    change('1', [op('buildid', null, '90', '100'), op('gid', 1, '9', '10')]),
    change('2', [op('buildid', null, '100', '200'), op('gid', 1, '10', '20')]),
    change('3', [op('buildid', null, '200', '300'), op('gid', 1, '20', '30')]),
  ]
  const anchor = {
    changeId: '3',
    eventId: historyEventId(history[2]!),
    buildId: '300',
    depots: [depotState(1, '30')],
  }
  const disconnected = replayHistory({
    changes: history,
    slices: [
      [historyEventId(history[0]!)],
      history.slice(1).map(historyEventId),
    ],
    anchors: [anchor],
  })
  expect(disconnected.map((build) => !!build.configuration)).toEqual([
    false,
    true,
    true,
  ])
  const unsupported = structuredClone(history)
  unsupported[1]!.operations.push(op('unsupported', 1, null, null, null))
  const conflict = structuredClone(history)
  conflict[1]!.operations[1]!.value = '21'
  for (const changes of [unsupported, conflict])
    expect(
      replayHistory({
        changes,
        slices: [changes.map(historyEventId)],
        anchors: [anchor],
      }).map((build) => !!build.configuration),
    ).toEqual([false, false, true])
})

test('backward reconstruction freezes releases and reverses metadata, depot additions and removals', () => {
  const removed = op('membership', 2, null, null, null)
  removed.operation = 'remove'
  const history = [
    change('1', [op('buildid', null, '90', '100'), op('gid', 1, '9', '10')]),
    change('2', [
      op('gid', 1, '10', '11'),
      op('config/language', 1, null, 'english', null),
    ]),
    change('3', [
      op('buildid', null, '100', '200'),
      op('gid', 1, '11', '20'),
      op('membership', 3, null, null, null),
      op('gid', 3, null, '30'),
      op('dlcappid', 3, null, '3000', null),
      removed,
      op('gid', 2, '40', null),
    ]),
    change('4', [op('buildid', null, '200', '300'), op('gid', 1, '20', '25')]),
  ]
  const anchor = {
    changeId: '3',
    eventId: historyEventId(history[2]!),
    buildId: '200',
    depots: [
      { ...depotState(1, '20'), language: 'english' },
      { ...depotState(3, '30'), dlcAppId: 3000 },
    ],
  }
  const builds = replayHistory({
    changes: history,
    slices: [history.map(historyEventId)],
    anchors: [anchor],
  })
  expect(builds.map((build) => !!build.configuration)).toEqual([
    true,
    true,
    true,
  ])
  expect(
    builds[0]!.configuration?.depots.find((depot) => depot.depotId === 1),
  ).toMatchObject({ manifestId: '10', language: null })
  expect(
    builds[0]!.configuration?.depots.find((depot) => depot.depotId === 2)
      ?.manifestId,
  ).toBe('40')
  expect(
    builds[0]!.configuration?.depots.some((depot) => depot.depotId === 3),
  ).toBe(false)
  expect(
    builds[1]!.configuration?.depots.find((depot) => depot.depotId === 1)
      ?.manifestId,
  ).toBe('20')
  expect(
    builds[2]!.configuration?.depots.find((depot) => depot.depotId === 1)
      ?.manifestId,
  ).toBe('25')
})

test('re-import refines previously unsupported records, persists anchors and remains usable offline', async () => {
  const directory = await root()
  const appId = 2379780
  const html = withDepotHistory(`
    <li class="diff-removed"><span><i>Depot 2379781 maxsize:</i><del>123</del></span></li>
    <li class="diff-added"><span><i>Depot 2379782 gid:</i><ins></ins></span></li>
    <li class="diff-removed"><span><i>Depot 2379782 gid:</i><del></del></span></li>
  `)
  const parsed = parseHistoryHtml(appId, html)
  const oldChanges = structuredClone(parsed.changes)
  // Older imports persisted these harmless fields as unknown operations.
  oldChanges
    .find(({ changeId }) => changeId === '27640990')!
    .operations.unshift(
      op('unsupported', 2379781, null, null, null),
      op('unsupported', 2379782, null, null, null),
      { ...op('unsupported', 2379782, null, null, null), operation: 'remove' },
    )
  const path = join(directory, 'history/builds', `${appId}.json`)
  await mkdir(join(directory, 'history/builds'), { recursive: true })
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      appId,
      changes: oldChanges,
      slices: [oldChanges.map(({ changeId }) => changeId)],
      builds: resolve(oldChanges),
    }),
  )
  const service = new BuildHistoryService(directory, undefined, async () =>
    currentProduct(),
  )
  const builds = await service.importHtml(appId, html)
  expect(builds).toHaveLength(2)
  expect(builds.every((build) => build.configuration !== null)).toBe(true)
  const offline = new BuildHistoryService(directory, undefined, async () => {
    throw new Error('offline')
  })
  expect(await offline.list(appId)).toEqual(builds)
  expect(await offline.importHtml(appId, html)).toEqual(builds)
  await expect(
    offline.importHtml(
      appId,
      html.replace('1872122861877006892', '1872122861877006893'),
    ),
  ).rejects.toThrow('Conflicting')
  const fresh = new BuildHistoryService(await root(), undefined, async () => {
    throw new Error('offline')
  })
  expect(
    (await fresh.importHtml(appId, html)).every(
      (build) => build.configuration === null,
    ),
  ).toBe(true)
})

test('saved history isolates public builds, carries unchanged DLC, and preserves exact manifest IDs', () => {
  const builds = resolve(changes)
  expect(builds.map(({ buildId }) => buildId)).toEqual([
    '25533170',
    '25754343',
    '25962684',
  ])
  for (const build of builds) {
    expect(build.configuration?.depots).toHaveLength(6)
    expect(
      build.configuration?.depots.find(({ depotId }) => depotId === 3979620)
        ?.manifestId,
    ).toBe('1657141639276536190')
    expect(
      build.configuration?.depots.find(({ depotId }) => depotId === 3979630)
        ?.manifestId,
    ).toBe('2906427112187058072')
  }
  expect(
    builds[2]!.configuration?.depots.find(({ depotId }) => depotId === 3493541)
      ?.manifestId,
  ).toBe('8259401903096086869')
})

test('import feedback distinguishes fully, partly and unsuccessfully resolved public histories', () => {
  const resolved = resolve(changes)
  const unresolved = resolved.map((build) => ({
    ...build,
    configuration: null,
  }))
  expect(buildHistoryImportOutcome(resolved).variant).toBe('success')
  expect(buildHistoryImportOutcome(unresolved).variant).toBe('warning')
  expect(buildHistoryImportOutcome([]).variant).toBe('warning')
  const mixed = buildHistoryImportOutcome([resolved[0]!, ...unresolved])
  expect(mixed.variant).toBe('warning')
  expect(mixed.message).toContain('1 public builds resolved, 3 not resolved')
})

test('atomic snapshots freeze first occurrences; later manifests, metadata, additions and removals feed future builds', () => {
  const history = [
    change(
      '1',
      [
        op('buildid', null, null, '100'),
        op('gid', 1, null, '9007199254740993'),
        op('gid', 2, null, '10'),
      ],
      true,
    ),
    change('2', [
      op('gid', 1, '9007199254740993', '9007199254740994'),
      op('config/language', 1, null, 'english', null),
    ]),
    change('3', [
      op('buildid', null, '100', '200'),
      op('gid', 2, '10', '20'),
      op('gid', 3, null, '30'),
    ]),
    change('4', [
      op('gid', 2, '20', null),
      op('membership', 3, null, null, null),
      op('gid', 3, '30', null),
    ]),
    change('5', [op('buildid', null, '200', '100')]),
    change('6', [op('buildid', null, '100', '300')]),
  ]
  // Explicit membership removal has no scalar old/new values.
  history[3]!.operations[1]!.operation = 'remove'
  const builds = resolve(history)
  expect(
    builds[0]!.configuration?.depots.map(({ manifestId }) => manifestId),
  ).toEqual(['9007199254740993', '10'])
  expect(
    builds[1]!.configuration?.depots.map(({ manifestId }) => manifestId),
  ).toEqual(['9007199254740994', '20', '30'])
  expect(builds[1]!.configuration?.depots[0]!.language).toBe('english')
  expect(
    builds[2]!.configuration?.depots.map(({ depotId }) => depotId),
  ).toEqual([1])
})

test('missing baseline, disconnected intervals and unknown relevant changes remain unresolved', () => {
  expect(resolve(changes.slice(1)).every((build) => !build.configuration)).toBe(
    true,
  )
  const disconnected = replayHistory({
    changes,
    slices: [
      [historyEventId(changes[0]!)],
      changes.slice(1).map(historyEventId),
    ],
  })
  expect(disconnected[0]!.configuration).not.toBeNull()
  expect(disconnected[1]!.configuration).toBeNull()
  const unknown = structuredClone(changes)
  unknown[1]!.operations.push(op('unsupported', 3493541, null, null, null))
  expect(resolve(unknown)[1]!.configuration).toBeNull()
  const modified = sample.replace(
    'Depot 3493541 download:',
    'Depot 3493541 config/mystery:',
  )
  expect(resolve(parseHistoryHtml(appId, modified).changes)).toEqual(
    resolve(changes),
  )
})

test('importing an earlier public occurrence corrects a previously resolved later snapshot', async () => {
  const directory = await root()
  const service = new BuildHistoryService(directory, async () =>
    rss('25533170'),
  )
  const later = page(['39313188'])
    .replace('39313188', '49313188')
    .replace('2026-09-29T15:59:12Z', '2026-09-30T15:59:12Z')
    .replaceAll('3423371049532759875', '9999999999999999999')
  await service.importHtml(appId, later)
  expect(
    (await service.list(appId))[0]!.configuration?.depots.find(
      ({ depotId }) => depotId === 3493541,
    )?.manifestId,
  ).toBe('9999999999999999999')
  await service.importHtml(appId, page(['39313188']))
  const corrected = (await service.list(appId))[0]!
  expect(corrected.configuration?.changeId).toBe('39313188')
  expect(
    corrected.configuration?.depots.find(({ depotId }) => depotId === 3493541)
      ?.manifestId,
  ).toBe('3423371049532759875')
  await service.refresh(appId)
  expect((await service.list(appId))[0]!.configuration).toEqual(
    corrected.configuration,
  )
})

test('imports merge overlapping coverage, deduplicate, survive restart and reject conflicts without changing the file', async () => {
  const directory = await root()
  const service = new BuildHistoryService(directory)
  const partial = await service.importHtml(
    appId,
    page(['40128530', '40128351', '39617070']),
  )
  expect(partial.every((build) => !build.configuration)).toBe(true)
  await service.importHtml(appId, page(['39617070', '39313188']))
  const path = join(directory, 'history/builds', `${appId}.json`)
  const stored = await readFile(path, 'utf8')
  expect(
    (await new BuildHistoryService(directory).list(appId)).every(
      (build) => build.configuration !== null,
    ),
  ).toBe(true)
  await service.importHtml(appId, page(['39617070', '39313188']))
  expect(await readFile(path, 'utf8')).toBe(stored)
  await expect(
    service.importHtml(
      appId,
      sample.replace('8259401903096086869', '8259401903096086868'),
    ),
  ).rejects.toThrow('Conflicting')
  await expect(service.importHtml(1, sample)).rejects.toThrow('this app')
  await expect(
    service.importHtml(appId, '<html>not history</html>'),
  ).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe(stored)
  expect(stored).not.toContain('<html')
})

test.each([
  [
    'Hotfix &amp; improvements (SteamDB Build 25962684)',
    'Hotfix & improvements',
  ],
  ['<![CDATA[Version 2 (beta) (SteamDB Build 25962684)]]>', 'Version 2 (beta)'],
  ['SteamDB Build 25962684', null],
  ['', null],
])('RSS extracts patch titles from descriptions: %s', (description, title) => {
  expect(parseBuildRss(appId, rss('25962684', description))[0]?.title).toBe(
    title,
  )
})

test('RSS uses validated build identity/date, preserves RSS-only builds and merges concurrently with imports', async () => {
  const directory = await root()
  let feed = rss('12345678')
  const service = new BuildHistoryService(directory, async () => feed)
  const [entry] = await service.refresh(appId)
  expect(entry?.configuration).toBeNull()
  expect(entry?.date).toBe(Date.parse('2026-10-22T13:01:59Z'))
  feed = rss()
  await Promise.all([service.refresh(appId), service.importHtml(appId, sample)])
  const builds = await new BuildHistoryService(directory).list(appId)
  expect(builds).toHaveLength(4)
  expect(builds.find(({ buildId }) => buildId === '25962684')?.title).toBe(
    'Public update',
  )
  expect(
    builds.find(({ buildId }) => buildId === '25962684')?.configuration,
  ).not.toBeNull()
  feed = '<bad/>'
  await expect(service.refresh(appId)).rejects.toThrow()
  expect(await service.list(appId)).toEqual(builds)
  expect(() =>
    parseBuildRss(appId, rss().replace('build#25962684', 'build#1')),
  ).toThrow()
  expect(() =>
    parseBuildRss(
      appId,
      '<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + rss(),
    ),
  ).toThrow()
})

test('refresh clears cached titles when the feed has no patch title', async () => {
  const directory = await root()
  let feed = rss()
  const service = new BuildHistoryService(directory, async () => feed)
  await service.refresh(appId)
  feed = rss('25962684', 'SteamDB Build 25962684')
  expect((await service.refresh(appId))[0]?.title).toBeNull()
  expect(
    (await new BuildHistoryService(directory).list(appId))[0]?.title,
  ).toBeNull()
})

test('a pending RSS request does not block reading and importing known saved HTML', async () => {
  const feed = Promise.withResolvers<string>()
  const started = Promise.withResolvers<void>()
  const service = new BuildHistoryService(await root(), () => {
    started.resolve()
    return feed.promise
  })
  const saved = await service.importHtml(appId, sample)
  const refreshing = service.refresh(appId)
  try {
    await started.promise
    expect(await service.list(appId)).toEqual(saved)
    const imported = await service.importHtml(appId, sample)
    expect(imported.every(({ configuration }) => configuration !== null)).toBe(
      true,
    )
  } finally {
    feed.resolve(rss('12345678'))
    await refreshing
  }
  expect(await service.list(appId)).toHaveLength(saved.length + 1)
})

test('invalid storage is never treated as empty or overwritten; failed writes do not publish success', async () => {
  const directory = await root()
  const path = join(directory, 'history/builds', `${appId}.json`)
  await mkdir(join(directory, 'history/builds'), { recursive: true })
  const service = new BuildHistoryService(directory, async () => rss())
  for (const contents of [
    '{',
    JSON.stringify({ version: 2, appId }),
    JSON.stringify({
      version: 1,
      appId: 1,
      changes: [],
      slices: [],
      builds: [],
    }),
  ]) {
    await writeFile(path, contents)
    await expect(service.refresh(appId)).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(contents)
  }
  const blocked = await root()
  await writeFile(join(blocked, 'history'), 'not a directory')
  await expect(
    new BuildHistoryService(blocked).importHtml(appId, sample),
  ).rejects.toThrow()
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a failed atomic write preserves existing history and can be retried',
  async () => {
    const directory = await root()
    const service = new BuildHistoryService(directory, async () =>
      rss('12345678'),
    )
    await service.importHtml(appId, sample)
    const folder = join(directory, 'history/builds')
    const path = join(folder, `${appId}.json`)
    const before = await readFile(path, 'utf8')
    await chmod(folder, 0o555)
    try {
      await expect(service.refresh(appId)).rejects.toThrow()
    } finally {
      await chmod(folder, 0o755)
    }
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await service.refresh(appId)).toHaveLength(4)
  },
)

test('native selection cancellation and local reading are independent of parsing; scripts/assets are inert', async () => {
  expect(await readBuildHistorySelection(async () => [])).toBeNull()
  const directory = await root()
  const path = join(directory, 'saved.html')
  const html = sample.replace(
    '</body>',
    '<script>throw new Error("executed")</script><img src="https://invalid.example/asset"></body>',
  )
  await writeFile(path, html)
  expect(
    parseHistoryHtml(
      appId,
      (await readBuildHistorySelection(async () => [path]))!,
    ).changes,
  ).toEqual(changes)
  await expect(
    readBuildHistorySelection(async () => [join(directory, 'missing.html')]),
  ).rejects.toThrow()
  expect(() =>
    parseHistoryHtml(appId, sample.slice(0, sample.indexOf('</ul>'))),
  ).toThrow('Incomplete')
})
