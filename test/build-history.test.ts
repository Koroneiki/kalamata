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

const appId = 3493540
const sample = await readFile(
  new URL('./data/build-history.html', import.meta.url),
  'utf8',
)
const changes = parseHistoryHtml(appId, sample)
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
    slices: [history.map(({ changeId }) => changeId)],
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
function rss(buildId = '25962684') {
  return `<rss><channel><link>https://steamdb.info/app/${appId}/patchnotes/</link><item><guid>build#${buildId}</guid><title>Public update</title><link>https://steamdb.info/patchnotes/${buildId}/?utm_source=rss</link><pubDate>Thu, 22 Oct 2026 13:01:59 +0000</pubDate></item></channel></rss>`
}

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
      [changes[0]!.changeId],
      changes.slice(1).map(({ changeId }) => changeId),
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
  expect(
    resolve(parseHistoryHtml(appId, modified)).every(
      (build) => !build.configuration,
    ),
  ).toBe(true)
})

test('importing an earlier public occurrence corrects a previously resolved later snapshot', async () => {
  const directory = await root()
  const service = new BuildHistoryService(directory, async () =>
    rss('25533170'),
  )
  const later = page(['39313188'])
    .replace('39313188', '49313188')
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
    ),
  ).toEqual(changes)
  await expect(
    readBuildHistorySelection(async () => [join(directory, 'missing.html')]),
  ).rejects.toThrow()
  expect(() =>
    parseHistoryHtml(appId, sample.slice(0, sample.indexOf('</ul>'))),
  ).toThrow('Incomplete')
})
