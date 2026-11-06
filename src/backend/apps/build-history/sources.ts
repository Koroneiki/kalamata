import { load, type CheerioAPI } from 'cheerio/slim'
import type { GameBuild } from '../../../types/build-history.ts'
import {
  manifestIdSchema,
  steamIdStringSchema,
} from '../../../types/schemas.ts'
import type { HistoryChange, HistoryOperation } from './model.ts'

type RawHistoryOperation = Omit<HistoryOperation, 'key'> & { key: string }

const supportedKeys = [
  'gid',
  'config/oslist',
  'config/language',
  'dlcappid',
  'depotfromapp',
  'sharedinstall',
  'buildid',
] as const
const ignoredKeys = new Set([
  'size',
  'maxsize',
  'download',
  'name',
  'timeupdated',
  'timebuildupdated',
  'description',
  'privatebranches',
  'baselanguages',
])

export function parseHistoryHtml(appId: number, html: string) {
  // htmlparser2 builds an inert tree: no browser, scripts, assets or URL requests.
  const $ = load(html, { xml: { xmlMode: false, withEndIndices: true } })
  const identity = $('link[rel="canonical"]')
    .attr('href')
    ?.match(/^https:\/\/steamdb\.info\/app\/([1-9]\d*)\//u)
  if (!identity || steamIdStringSchema.parse(identity[1]) !== appId)
    throw new Error('Select a saved SteamDB history page for this app.')
  const panels = $('.history-container > .panel-history[data-changeid]')
  if (!panels.length) throw new Error('No supported SteamDB history was found.')
  const changes: HistoryChange[] = []
  panels.each((_, panel) => {
    const node = $(panel)
    const changeId = manifestIdSchema.parse(node.attr('data-changeid'))
    const date = Date.parse(
      node.find('.panel-heading relative-time[datetime]').attr('datetime') ??
        '',
    )
    // Refuse a truncated outer panel instead of trusting HTML error recovery.
    if (
      !Number.isFinite(date) ||
      panel.endIndex == null ||
      html.slice(panel.endIndex - 5, panel.endIndex + 1) !== '</div>' ||
      !node.children('ul.app-history').length
    )
      throw new Error(
        'Incomplete history page. Save the fully loaded page again.',
      )
    const operations: HistoryOperation[] = []
    let addedDepots = false
    const visit = (
      items: ReturnType<typeof node.children>,
      branch: string | null,
      depotId: number | null,
      inDepots: boolean,
    ) => {
      items.each((_, item) => {
        const original = $(item)
        const own = original.clone()
        own.find('ul, svg').remove()
        const label = own.text().replace(/\s+/gu, ' ').trim()
        const heading = own
          .find('i')
          .not('.history-icon, .muted')
          .first()
          .text()
          .trim()
          .replace(/:$/u, '')
        const nextInDepots = inDepots || heading === 'Depots'
        if (!nextInDepots) return
        if (heading === 'Depots' && /^Added\b/u.test(label)) addedDepots = true
        const branchName = own.find('.branch-name').text().trim()
        const nextBranch = branchName || branch
        const depotMatch = heading.match(/^Depot (\d+)(?:\s+(.+))?$/u)
        const nextDepotId = depotMatch
          ? steamIdStringSchema.parse(depotMatch[1])
          : depotId
        const operation =
          original.hasClass('diff-added') || /^Added\b/u.test(label)
            ? 'add'
            : original.hasClass('diff-removed') || /^Removed\b/u.test(label)
              ? 'remove'
              : 'change'
        let key = depotMatch?.[2] ?? heading
        if (branchName) key = 'branch'
        else if (depotMatch && !depotMatch[2]) key = 'membership'
        if (key === 'Depots' && operation === 'remove') key = 'unsupported'
        if (key && key !== 'Depots' && !ignoredKeys.has(key)) {
          operations.push(
            ...parseOperation({
              branch: nextBranch,
              depotId: nextDepotId,
              key,
              operation,
              old: readHistoryValue(own, 'del, .del'),
              value: readHistoryValue(own, 'ins, .ins'),
            }),
          )
        } else if (!key) {
          operations.push({
            branch: nextBranch,
            depotId: nextDepotId,
            key: 'unsupported',
            operation,
            old: null,
            value: null,
          })
        }
        const lists = original
          .children('ul.app-history')
          .add(original.children('span').children('ul.app-history'))
        visit(lists.children('li'), nextBranch, nextDepotId, nextInDepots)
      })
    }
    visit(node.children('ul.app-history').children('li'), null, null, false)
    changes.push({
      changeId,
      date,
      baseline:
        addedDepots &&
        operations.some(
          (op) =>
            op.key === 'branch' &&
            op.branch === 'public' &&
            op.operation === 'add',
        ),
      operations,
    })
  })
  changes.reverse()
  if (
    new Set(changes.map(({ changeId }) => changeId)).size !== changes.length ||
    changes.some(
      (change, index) =>
        index > 0 &&
        BigInt(change.changeId) <= BigInt(changes[index - 1]!.changeId),
    )
  )
    throw new Error('Unsupported history ordering.')
  // Only the latest unfiltered/depot-filtered page covers the interval from its
  // newest panel to the header's app revision. A permalink or narrower filter does not.
  const source = $('#js-skip-main').attr('href')
  const currentPage = source?.match(
    new RegExp(
      `^https://steamdb\\.info/app/${appId}/history/(?:\\?filterkey=2)?#main$`,
      'u',
    ),
  )
  const revision = $('a[href="https://steamdb.info/faq/#changenumber"]')
    .closest('tr')
    .children('td')
    .last()
    .text()
    .trim()
  const parsedRevision = manifestIdSchema.safeParse(revision)
  const currentChangeId =
    currentPage &&
    parsedRevision.success &&
    BigInt(parsedRevision.data) >= BigInt(changes.at(-1)!.changeId)
      ? parsedRevision.data
      : null
  return { changes, currentChangeId }
}

function readHistoryValue(own: ReturnType<CheerioAPI>, selector: string) {
  const node = own.find(selector).first()
  return node.length ? node.text().trim() : null
}

function parseOperation(raw: RawHistoryOperation): HistoryOperation[] {
  if (isEmptyManifestPlaceholder(raw)) return []
  return [
    normalizeOperation({
      ...raw,
      old: raw.old || null,
      value: raw.value || null,
    }),
  ]
}

function isEmptyManifestPlaceholder(op: RawHistoryOperation) {
  // SteamDB can show an empty depot-level gid before a branch manifest exists.
  // An explicit empty value is different from a missing value in malformed HTML.
  const emptyValue =
    op.operation === 'add'
      ? op.old === null && op.value === ''
      : op.operation === 'remove' && op.old === '' && op.value === null
  return (
    op.key === 'gid' && op.branch === null && op.depotId !== null && emptyValue
  )
}

function normalizeOperation(op: RawHistoryOperation): HistoryOperation {
  if (op.key === 'branch' || op.key === 'membership')
    return { ...op, key: op.key, old: null, value: null }
  const key = supportedKeys.find((key) => key === op.key)
  // A recognized field in the wrong scope is still unknown evidence.
  const validScope =
    key === 'buildid'
      ? op.branch !== null
      : op.depotId !== null && (key !== 'gid' || op.branch !== null)
  if (!key || !validScope)
    return { ...op, key: 'unsupported', old: null, value: null }
  const values = [op.old, op.value].filter((value) => value !== null)
  if (key === 'gid' || key === 'buildid')
    values.forEach((value) => manifestIdSchema.parse(value))
  if (key === 'dlcappid' || key === 'depotfromapp')
    values.forEach((value) => steamIdStringSchema.parse(value))
  return { ...op, key }
}

export function parseBuildRss(appId: number, xml: string): GameBuild[] {
  // No DTD/entity expansion or requests to links embedded in the feed.
  if (/<!DOCTYPE|<!ENTITY/iu.test(xml))
    throw new Error('Unsupported RSS document.')
  const $ = load(xml, { xml: true })
  if (
    $('rss > channel > link').first().text() !==
    `https://steamdb.info/app/${appId}/patchnotes/`
  )
    throw new Error('Unexpected SteamDB RSS feed.')
  return $('rss > channel > item')
    .toArray()
    .map((item) => {
      const buildId = $(item)
        .children('guid')
        .text()
        .match(/^build#(\d+)$/u)?.[1]
      const linkId = $(item)
        .children('link')
        .text()
        .match(/^https:\/\/steamdb\.info\/patchnotes\/(\d+)\//u)?.[1]
      if (!buildId || buildId !== linkId)
        throw new Error('Unsupported RSS build identity.')
      manifestIdSchema.parse(buildId)
      const date = Date.parse($(item).children('pubDate').text())
      return {
        branch: 'public',
        buildId,
        // RSS titles are generic; descriptions carry the patch title plus build metadata.
        title:
          $(item)
            .children('description')
            .text()
            .replace(/\s*\(SteamDB Build \d+\)$|^SteamDB Build \d+$/u, '')
            .trim() || null,
        date: Number.isFinite(date) ? date : null,
        configuration: null,
        unresolvedReason:
          'Import connected history with a complete public configuration, or a current saved page that matches Steam metadata.',
      }
    })
}
