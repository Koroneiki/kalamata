import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'cheerio/slim'
import { parseHistoryHtml } from '../src/backend/apps/build-history/sources'
import { replayHistory } from '../src/backend/apps/build-history/replay'
import {
  historyEventId,
  type HistoryChange,
} from '../src/backend/apps/build-history/model'
import { BuildHistoryService } from '../src/backend/apps/build-history/service'
import { createHistoryAnchor } from '../src/backend/apps/build-history/anchor'
import type { ProductInfo } from '../src/backend/steam/types'

const depot = {
  depotId: 621,
  manifestId: '10',
  platform: null,
  language: null,
  dlcAppId: null,
  sharedAppId: null,
  sharedInstall: false,
}

function productSnapshot(
  changenumber: number,
  buildId: `${number}`,
  manifestId: `${number}`,
): ProductInfo {
  const appinfo = {
    appid: '620',
    common: { name: 'History fixture', type: 'game', gameid: '620' },
    depots: {
      branches: { public: { buildid: buildId, timeupdated: '1' } },
      '621': {
        manifests: { public: { gid: manifestId, size: '1', download: '1' } },
      },
    },
  } as const
  return { appId: 620, changenumber, missingToken: false, appinfo }
}

const fixture = await readFile(
  new URL('./data/build-history-events.html', import.meta.url),
  'utf8',
)
const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})
async function root() {
  const directory = await mkdtemp(join(tmpdir(), 'history-evidence-'))
  roots.push(directory)
  return directory
}
function document(panels: string[]) {
  return `<html><head><link rel="canonical" href="https://steamdb.info/app/620/history/"></head><body><div class="history-container">${panels.toReversed().join('')}</div></body></html>`
}
function panel(id: number, content: string, baseline = false) {
  return `<div class="panel-history" data-changeid="${id}"><div class="panel-heading"><relative-time datetime="2023-01-0${id}T00:00:00Z"></relative-time></div><ul class="app-history"><li><span>${baseline ? 'Added' : 'Changed'} <i>Depots</i><ul class="app-history">${content}</ul></span></li></ul></div>`
}
function leaf(key: string, value = 'value') {
  return `<li class="diff-added"><span><i>${key}:</i><ins>${value}</ins></span></li>`
}
function branch(content: string, added = false, name = 'public') {
  return `<li><span>${added ? 'Added' : 'Changed'} <span class="branch-name">${name}</span> branch<ul class="app-history">${content}</ul></span></li>`
}
const baseline = panel(
  1,
  branch(leaf('buildid', '100') + leaf('Depot 621 gid', '10'), true),
  true,
)
const release = panel(
  3,
  branch('<li><span><i>buildid:</i><del>100</del><ins>200</ins></span></li>'),
)
const inlineLanguageDiff =
  '<li><span><i>Depot 621 config/language:</i><span class="diff" title="tchinese → schinese"><del>t</del><ins>s</ins><span>chinese</span></span></span></li>'
function replay(changes: HistoryChange[]) {
  return replayHistory({ changes, slices: [changes.map(historyEventId)] })
}
function parsed(panels: string[]) {
  return parseHistoryHtml(620, document(panels)).changes
}

test('projection ignores unrelated well-formed leaves, retaining metadata-only events as coverage', () => {
  const keys = [
    'workshopdepot',
    'overridescddb',
    'systemdefined',
    'Depot 621 config/osarch',
    'Depot 621 config/future',
  ]
  const history = parsed([
    baseline,
    panel(
      2,
      keys.map((key) => leaf(key)).join('') +
        '<li><span><i>baselanguages:</i><span class="diff" title="english → english,german"><span>english</span><ins>,german</ins></span></span></li>',
    ),
    release,
  ])
  expect(history[1]!.operations).toEqual([])
  expect(replay(history)).toEqual(replay(parsed([baseline, release])))
  expect(replay(history).every((build) => build.configuration !== null)).toBe(
    true,
  )
})

test.each([
  branch('<li class="diff-added"><span><i>Depot 621 gid:</i></span></li>'),
  branch(leaf('Depot 621 gid', '')),
  branch(leaf('Depot 621 gid', 'not-a-manifest')),
  '<li class="diff-added"><span><i>Depot 621 config/oslist:</i></span></li>',
  '<li><span><i>Depot 621 config/language:</i><span class="diff" title="english → english,german"><span>different</span><ins>,german</ins></span></span></li>',
  leaf('Depot 621 dlcappid', 'bad'),
  leaf('Depot 621 sharedinstall', 'sometimes'),
])(
  'malformed/missing required values block with field context: %s',
  (markup) => {
    const history = parsed([baseline, panel(2, markup), release])
    expect(
      history[1]!.operations.some((op) => op.key === 'invalid' && op.sourceKey),
    ).toBe(true)
    expect(replay(history)[1]).toMatchObject({
      configuration: null,
      unresolvedReason: expect.stringContaining(
        'Malformed or missing required values',
      ),
    })
  },
)

test.each([
  leaf('buildid', '123'),
  leaf('Depot 621 gid', '123'),
  branch(leaf('Depot 621 config/language', 'english')),
  leaf('Depot 621 config', '{"oslist":"windows"}'),
  leaf('Depot 621 manifests/public/gid', '123'),
  '<li><span>Changed <i>mystery</i><ul class="app-history"><li>unreadable required state</li></ul></span></li>',
  '<li><span>unreadable depot operation</span></li>',
  '<li><span><i>mystery:</i><ins>value</ins><div><ul class="app-history"><li>hidden required state</li></ul></div></span></li>',
  '<li class="diff-removed"><span>Removed <i>Depots:</i><del></del></span></li>',
  '<li><span>Changed <i>Depots</i> – <i class="muted">no visible changes</i></span></li>',
])('wrong scope and unreadable structures remain unsupported: %s', (markup) => {
  const history = parsed([baseline, panel(2, markup), release])
  expect(replay(history)[1]).toMatchObject({
    configuration: null,
    unresolvedReason: expect.stringContaining('Unsupported relevant structure'),
  })
  expect(history[1]!.operations.some((op) => op.sourceKey !== undefined)).toBe(
    true,
  )
})

test.each(['add', 'remove'] as const)(
  'explicit empty numeric depot %s never erases populated state',
  (operation) => {
    const marker = `<li class="diff-${operation === 'add' ? 'added' : 'removed'}"><span>${operation === 'add' ? 'Added' : 'Removed'} <i>621:</i><${operation === 'add' ? 'ins' : 'del'}></${operation === 'add' ? 'ins' : 'del'}></span></li>`
    const history = parsed([baseline, panel(2, marker), release])
    expect(history[1]!.operations[0]).toMatchObject({
      key: 'empty-record',
      depotId: 621,
      operation,
    })
    expect(replay(history)[1]).toMatchObject({
      configuration: null,
      unresolvedReason: expect.stringContaining(
        'Contradictory empty depot record',
      ),
    })
    const evidence = {
      changes: history,
      slices: [history.map(historyEventId)],
      anchors: [
        {
          changeId: '3',
          eventId: historyEventId(history[2]!),
          buildId: '200',
          depots: [depot],
        },
      ],
    }
    const backwards = replayHistory(evidence)
    expect(backwards[0]!.configuration).not.toBeNull() // independently proven baseline
    // Without that baseline the conflict also prevents backward reconstruction.
    history[0]!.baseline = false
    expect(replayHistory(evidence)[0]!.configuration).toBeNull()
  },
)

test('empty numeric additions/removals connect without inventing manifests; missing/nonempty markup is not an empty record', () => {
  const markers =
    '<li class="diff-added"><span>Added <i>999:</i><ins></ins></span></li><li class="diff-removed"><span>Removed <i>999:</i><del></del></span></li>'
  expect(replay(parsed([baseline, panel(2, markers), release]))).toEqual(
    replay(parsed([baseline, release])),
  )
  for (const value of ['', '<del>populated</del>']) {
    const history = parsed([
      baseline,
      panel(
        2,
        `<li class="diff-removed"><span>Removed <i>999:</i>${value}</span></li>`,
      ),
      release,
    ])
    expect(history[1]!.operations[0]!.key).toBe('unsupported')
    expect(replay(history)[1]!.configuration).toBeNull()
  }
})

test('nonpublic malformed/encrypted evidence stays isolated and manifest remove/re-add is atomic', () => {
  const atomic = branch(
    '<li class="diff-removed"><span><i>Depot 621 gid:</i><a class="del">10</a></span></li><li class="diff-added"><span><i>Depot 621 gid:</i><a class="ins">10</a></span></li>',
  )
  const privateChanges = branch(
    leaf('Depot 621 gid', 'invalid') + '<li>unreadable</li>',
    false,
    'private_beta',
  )
  expect(
    replay(parsed([baseline, panel(2, atomic + privateChanges), release])),
  ).toEqual(replay(parsed([baseline, release])))
})

test('inline required text diffs reconstruct full values in both directions, not just changed fragments', () => {
  const first = panel(
    1,
    leaf('Depot 621 config/language', 'tchinese') +
      branch(leaf('buildid', '100') + leaf('Depot 621 gid', '10'), true),
    true,
  )
  const history = parsed([first, panel(2, inlineLanguageDiff), release])
  expect(
    replay(history).map((build) => build.configuration?.depots[0]?.language),
  ).toEqual(['tchinese', 'schinese'])
  history[0]!.baseline = false
  expect(
    replayHistory({
      changes: history,
      slices: [history.map(historyEventId)],
      anchors: [
        {
          changeId: '3',
          eventId: historyEventId(history[2]!),
          buildId: '200',
          depots: [{ ...depot, language: 'schinese' }],
        },
      ],
    }).map((build) => build.configuration?.depots[0]?.language),
  ).toEqual(['tchinese', 'schinese'])
})

test('contradictions against a matching snapshot are not hidden by a forward baseline', () => {
  const history = parsed([baseline, release])
  const builds = replayHistory({
    changes: history,
    slices: [history.map(historyEventId)],
    anchors: [
      {
        changeId: '3',
        eventId: historyEventId(history[1]!),
        buildId: '999',
        depots: [depot],
      },
    ],
  })
  expect(builds[0]!.configuration).not.toBeNull()
  expect(builds[1]).toMatchObject({
    configuration: null,
    unresolvedReason: expect.stringContaining('Contradictory public build'),
  })
  const inconsistentCompleteState = replayHistory({
    changes: history,
    slices: [history.map(historyEventId)],
    anchors: [
      {
        changeId: '3',
        eventId: historyEventId(history[1]!),
        buildId: '200',
        depots: [depot, { ...depot, depotId: 622, manifestId: '20' }],
      },
    ],
  })
  expect(
    inconsistentCompleteState.every((build) => build.configuration === null),
  ).toBe(true)
  expect(inconsistentCompleteState[1]!.unresolvedReason).toContain(
    'Contradictory complete configurations',
  )
})

test('a snapshot contradicted at its own event cannot resolve later builds, including cached results', async () => {
  const changes = parsed([baseline, release])
  const builds = replay(changes)
  changes[0]!.baseline = false
  const slices = [changes.map(historyEventId)]
  const anchors = [
    {
      changeId: '1',
      eventId: historyEventId(changes[0]!),
      buildId: '100',
      depots: [{ ...depot, manifestId: '11' }],
    },
  ]
  const directory = await root()
  await mkdir(join(directory, 'history/builds'), { recursive: true })
  const path = join(directory, 'history/builds/620.json')
  builds[1]!.configuration!.depots[0]!.manifestId = '11'
  const stored = JSON.stringify({
    version: 2,
    appId: 620,
    changes,
    slices,
    anchors,
    builds,
  })
  await writeFile(path, stored)
  const service = new BuildHistoryService(directory)
  const unresolved = await service.list(620)
  expect(unresolved.map((build) => build.configuration)).toEqual([null, null])
  expect(unresolved[1]!.unresolvedReason).toContain('Contradictory')
  expect(await readFile(path, 'utf8')).toBe(stored)

  const later = replayHistory({
    changes,
    slices,
    anchors: [
      ...anchors,
      {
        changeId: '3',
        eventId: historyEventId(changes[1]!),
        buildId: '200',
        depots: [depot],
      },
    ],
  })
  expect(later[0]!.configuration).toBeNull()
  expect(later[1]!.configuration?.depots[0]?.manifestId).toBe('10')
})

test('source coverage orders equal-timestamp events independently of changelist numbers or storage order', () => {
  const html = document([
    baseline.replace('data-changeid="1"', 'data-changeid="3"'),
    panel(2, leaf('workshopdepot')).replace(
      'data-changeid="2"',
      'data-changeid="1"',
    ),
    release.replace('data-changeid="3"', 'data-changeid="2"'),
  ]).replaceAll(/2023-01-0[123]/gu, '2023-01-01')
  const { changes } = parseHistoryHtml(620, html)
  expect(changes.map((change) => change.changeId)).toEqual(['3', '1', '2'])
  expect(
    replayHistory({
      changes: changes.toReversed(),
      slices: [changes.map(historyEventId)],
    }).map((build) => build.configuration?.depots[0]?.manifestId),
  ).toEqual(['10', '10'])
})

test('missing starting evidence, trusted contradictions and coverage gaps are distinct', () => {
  const history = parsed([baseline, release])
  expect(replay(history.slice(1))[0]!.unresolvedReason).toContain(
    'Missing starting evidence',
  )
  const incomplete = parsed([panel(2, '<li>unreadable</li>'), release])
  expect(replay(incomplete)[0]!.unresolvedReason).toContain(
    'Missing starting evidence',
  )
  const conflict = parsed([
    baseline,
    release.replace('<del>100</del>', '<del>99</del>'),
  ])
  expect(replay(conflict)[1]!.unresolvedReason).toContain(
    'Contradictory public build',
  )
  expect(
    replayHistory({
      changes: history,
      slices: history.map((change) => [historyEventId(change)]),
    })[1]!.unresolvedReason,
  ).toContain('coverage gap')
})

test('dated Portal-style events preserve distinct atomic panels and first releases across overlapping imports/restart', async () => {
  const directory = await root()
  const service = new BuildHistoryService(directory)
  const $ = load(fixture)
  $('.panel-history').last().remove()
  expect(
    (await service.importHtml(620, $.html())).every(
      (build) => !build.configuration,
    ),
  ).toBe(true)
  const builds = await service.importHtml(620, fixture)
  expect(
    builds.find((build) => build.buildId === '10293430')!.configuration
      ?.depots[0]!.manifestId,
  ).toBe('10')
  expect(
    builds.find((build) => build.buildId === '10100389')!.configuration
      ?.depots[0]!.manifestId,
  ).toBe('20')
  const path = join(directory, 'history/builds/620.json')
  const contents = await readFile(path, 'utf8')
  const saved = JSON.parse(contents)
  expect(saved.version).toBe(3)
  expect(
    saved.changes.filter(
      (change: HistoryChange) => change.changeId === '17412842',
    ),
  ).toHaveLength(2)
  const restarted = new BuildHistoryService(directory)
  expect(await restarted.list(620)).toEqual(builds)
  expect(await restarted.importHtml(620, fixture)).toEqual(builds)
  expect(await readFile(path, 'utf8')).toBe(contents)
  await expect(
    restarted.importHtml(
      620,
      fixture.replace('<ins>20</ins>', '<ins>21</ins>'),
    ),
  ).rejects.toThrow('Conflicting history')
  expect(await readFile(path, 'utf8')).toBe(contents)
})

test('exact repeated observations deduplicate but conflicting same-event observations fail', () => {
  const $ = load(fixture)
  const event = $('.panel-history').first()
  event.after(event.clone())
  expect(parseHistoryHtml(620, $.html()).changes).toHaveLength(4)
  $('.panel-history').eq(1).find('ins').last().text('31')
  expect(() => parseHistoryHtml(620, $.html())).toThrow('Conflicting history')
})

test('snapshots refuse ambiguous changelist identity without page-end provenance and persist the exact event', async () => {
  const { changes } = parseHistoryHtml(620, fixture)
  const product = productSnapshot(17412842, '10100389', '20')
  expect(createHistoryAnchor(product, changes, null)).toBeNull()
  const duplicateEnd = changes.filter(
    (change) => change.changeId === '17412842',
  )
  expect(createHistoryAnchor(product, duplicateEnd, '17412842')?.eventId).toBe(
    historyEventId(duplicateEnd.at(-1)!),
  )
  const $ = load(fixture)
  $('.panel-history[data-changeid!="17412842"]').remove()
  $('body').prepend(
    '<a id="js-skip-main" href="https://steamdb.info/app/620/history/?filterkey=2#main"></a><table><tr><td><a href="https://steamdb.info/faq/#changenumber">revision</a></td><td>17412842</td></tr></table>',
  )
  const directory = await root()
  const service = new BuildHistoryService(
    directory,
    undefined,
    async () => product,
  )
  const builds = await service.importHtml(620, $.html())
  expect(builds[0]?.configuration?.depots[0]?.manifestId).toBe('20')
  expect(
    await new BuildHistoryService(directory).importHtml(620, $.html()),
  ).toEqual(builds)
})

test('legacy unknown-to-understood refinement migrates safely and preserves all trusted facts', async () => {
  const directory = await root()
  const html = document([
    baseline,
    panel(
      2,
      '<li class="diff-added"><span>Added <i>999:</i><ins></ins></span></li>',
    ),
    release,
  ])
  const history = parseHistoryHtml(620, html).changes
  const legacy = structuredClone(history)
  legacy[1]!.operations[0] = {
    branch: null,
    depotId: null,
    key: 'unsupported',
    operation: 'add',
    old: null,
    value: null,
  }
  const path = join(directory, 'history/builds/620.json')
  await mkdir(join(directory, 'history/builds'), { recursive: true })
  const contents = JSON.stringify({
    version: 1,
    appId: 620,
    changes: legacy,
    slices: [legacy.map((change) => change.changeId)],
    builds: [],
    anchors: [{ changeId: '3', buildId: '200', depots: [depot] }],
  })
  await writeFile(path, contents)
  const service = new BuildHistoryService(directory, undefined, async () =>
    productSnapshot(3, '200', '10'),
  )
  expect(await service.list(620)).toEqual([])
  expect(await readFile(path, 'utf8')).toBe(contents) // reads never rewrite user data
  const builds = await service.importHtml(620, html)
  expect(builds.every((build) => build.configuration !== null)).toBe(true)
  expect(
    await new BuildHistoryService(directory).importHtml(620, html),
  ).toEqual(builds)
  await expect(
    service.importHtml(620, html.replace('<ins>10</ins>', '<ins>11</ins>')),
  ).rejects.toThrow('Conflicting history')
})

test('re-import corrects exactly the recorded legacy inline diff fragments', async () => {
  const first = panel(
    1,
    leaf('Depot 621 config/language', 'tchinese') +
      branch(leaf('buildid', '100') + leaf('Depot 621 gid', '10'), true),
    true,
  )
  const html = document([first, panel(2, inlineLanguageDiff), release])
  const legacy = parseHistoryHtml(620, html).changes
  Object.assign(legacy[1]!.operations[0]!, { old: 't', value: 's' })
  const directory = await root()
  await mkdir(join(directory, 'history/builds'), { recursive: true })
  await writeFile(
    join(directory, 'history/builds/620.json'),
    JSON.stringify({
      version: 1,
      appId: 620,
      changes: legacy,
      slices: [legacy.map(({ changeId }) => changeId)],
      builds: replay(legacy),
    }),
  )
  const service = new BuildHistoryService(directory)
  expect(
    (await service.list(620)).find(({ buildId }) => buildId === '200')
      ?.configuration,
  ).toBeNull()
  expect(
    (await service.importHtml(620, html))[0]!.configuration?.depots[0]
      ?.language,
  ).toBe('schinese')
  await expect(
    service.importHtml(
      620,
      html.replace(
        inlineLanguageDiff,
        inlineLanguageDiff.replaceAll('chinese', 'other'),
      ),
    ),
  ).rejects.toThrow('Conflicting history')
})

test('contradictory source ordering and ambiguous legacy references are rejected without overwriting evidence', async () => {
  const directory = await root()
  const service = new BuildHistoryService(directory)
  await service.importHtml(620, fixture)
  const path = join(directory, 'history/builds/620.json')
  const saved = JSON.parse(await readFile(path, 'utf8'))
  saved.slices.push(saved.slices[0].toReversed())
  await writeFile(path, JSON.stringify(saved))
  await expect(service.list(620)).rejects.toThrow('ordering')
  saved.version = 1
  saved.slices = [saved.changes.map((change: HistoryChange) => change.changeId)]
  const legacy = JSON.stringify(saved)
  await writeFile(path, legacy)
  await expect(service.importHtml(620, fixture)).rejects.toThrow(
    'legacy coverage',
  )
  expect(await readFile(path, 'utf8')).toBe(legacy)
})
