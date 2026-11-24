import { load, type CheerioAPI } from 'cheerio/slim'
import type { GameBuild } from '../../../types/build-history.ts'
import {
  manifestIdSchema,
  steamIdStringSchema,
} from '../../../types/schemas.ts'
import {
  historyEventId,
  type HistoryChange,
  type HistoryOperation,
  type HistoryOperationValues,
} from './model.ts'
import { orderHistory } from './coverage.ts'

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
type HistoryScope = {
  branch: string | null
  depotId: number | null
  inDepots: boolean
}
type HistoryMarkup = {
  hasChildren: boolean
  incompleteTextDiff: boolean
  ambiguousValues: boolean
}

export function parseHistoryHtml(
  appId: number,
  html: string,
  legacyInlineValues?: Map<HistoryOperation, HistoryOperationValues>,
) {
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
      scope: HistoryScope,
    ) => {
      items.each((_, item) => {
        const parsed = parseHistoryItem($(item), scope, legacyInlineValues)
        if (!parsed) return
        if (parsed.baseline) addedDepots = true
        operations.push(...parsed.operations)
        visit(parsed.children, parsed.scope)
      })
    }
    visit(node.children('ul.app-history').children('li'), {
      branch: null,
      depotId: null,
      inDepots: false,
    })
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
  const unique = new Map<string, HistoryChange>()
  for (const change of changes) {
    const id = historyEventId(change)
    const previous = unique.get(id)
    if (previous && JSON.stringify(previous) !== JSON.stringify(change))
      throw new Error(`Conflicting history for event ${id}.`)
    unique.set(id, change)
  }
  const events = [...unique.values()]
  orderHistory(events, [events.map(historyEventId)])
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
  return { changes: events, currentChangeId }
}

function parseHistoryItem(
  original: ReturnType<CheerioAPI>,
  parent: HistoryScope,
  legacyInlineValues?: Map<HistoryOperation, HistoryOperationValues>,
) {
  const own = original.clone()
  own.find('ul, svg').remove()
  const label = own.text().replace(/\s+/gu, ' ').trim()
  const context = historyItemContext(own, parent)
  if (!context.scope.inDepots) return null
  const children = original
    .children('ul.app-history')
    .add(original.children('span').children('ul.app-history'))
    .children('li')
  const { values, legacy, markup } = historyValueMarkup(own, original)
  const raw = {
    branch: context.scope.branch,
    depotId: context.scope.depotId,
    key: context.key,
    operation: historyOperationKind(original, label),
    ...values,
  }
  const container =
    raw.key === 'Depots' &&
    raw.operation !== 'remove' &&
    children.length > 0 &&
    raw.old === null &&
    raw.value === null
  const operations = container ? [] : parseOperation(raw, markup)
  if (legacy) rememberLegacyFragments(legacyInlineValues, operations, legacy)
  return {
    scope: context.scope,
    children,
    operations,
    baseline: container && raw.operation === 'add',
  }
}

function historyValueMarkup(
  own: ReturnType<CheerioAPI>,
  original: ReturnType<CheerioAPI>,
) {
  const textDiff = readTextDiff(own)
  const fragments = {
    old: readHistoryValue(own, 'del, .del'),
    value: readHistoryValue(own, 'ins, .ins'),
  }
  return {
    values: textDiff ?? fragments,
    legacy: textDiff ? fragments : null,
    markup: {
      hasChildren: original.find('ul').length > 0,
      incompleteTextDiff: textDiff === null && own.find('.diff').length > 0,
      ambiguousValues:
        textDiff === null &&
        (own.find('del, .del').length > 1 || own.find('ins, .ins').length > 1),
    },
  }
}

function rememberLegacyFragments(
  saved: Map<HistoryOperation, HistoryOperationValues> | undefined,
  operations: HistoryOperation[],
  { old, value }: HistoryOperationValues,
) {
  if (!saved) return
  // Older parsers read just the fragments. Use that projection solely when
  // matching already-saved evidence, never when replaying a configuration.
  for (const op of operations)
    if (op.key !== 'unsupported' && op.key !== 'invalid')
      saved.set(op, { old: old || null, value: value || null })
}

function historyItemContext(own: ReturnType<CheerioAPI>, parent: HistoryScope) {
  const heading = own
    .find('i')
    .not('.history-icon, .muted')
    .first()
    .text()
    .trim()
    .replace(/:$/u, '')
  const branchName = own.find('.branch-name').text().trim()
  const depot = heading.match(/^(?:Depot )?(\d+)(?:\s+(.+))?$/u)
  let key = heading
  if (depot) key = depot[2] ?? 'membership'
  if (branchName) key = 'branch'
  return {
    key,
    scope: {
      branch: branchName || parent.branch,
      depotId: depot ? steamIdStringSchema.parse(depot[1]) : parent.depotId,
      inDepots: parent.inDepots || heading === 'Depots',
    },
  }
}

function readTextDiff(own: ReturnType<CheerioAPI>) {
  // Inline text diffs contain only changed fragments in ins/del, not full values.
  // Trust the full tooltip values only when both rendered sides corroborate them.
  const diff = own.find('.diff')
  if (diff.length !== 1) return null
  const edits = 'del, .del, ins, .ins'
  if (own.find(edits).length !== diff.find(edits).length) return null
  const values = diff
    .attr('title')
    ?.split('→')
    .map((value) => value.trim())
  if (!values || values.length !== 2) return null
  const before = diff.clone()
  before.find('ins, .ins').remove()
  const after = diff.clone()
  after.find('del, .del').remove()
  if (before.text().trim() !== values[0] || after.text().trim() !== values[1])
    return null
  return { old: values[0]!, value: values[1]! }
}

function historyOperationKind(
  node: ReturnType<CheerioAPI>,
  label: string,
): HistoryOperation['operation'] {
  if (node.hasClass('diff-added') || /^Added\b/u.test(label)) return 'add'
  if (node.hasClass('diff-removed') || /^Removed\b/u.test(label))
    return 'remove'
  return 'change'
}

function readHistoryValue(own: ReturnType<CheerioAPI>, selector: string) {
  const node = own.find(selector).first()
  return node.length ? node.text().trim() : null
}

function parseOperation(
  raw: RawHistoryOperation,
  markup: HistoryMarkup,
): HistoryOperation[] {
  if (
    !markup.hasChildren &&
    !markup.ambiguousValues &&
    !markup.incompleteTextDiff &&
    isEmptyManifestPlaceholder(raw)
  )
    return []
  if (raw.key === 'Depots') return [unreadable(raw, 'unsupported')]
  if (raw.key === 'branch') return [parseBranch(raw, markup.hasChildren)]
  if (raw.key === 'membership') return [parseMembership(raw, markup)]
  const key = supportedKeys.find((key) => key === raw.key)
  if (key) return [normalizeOperation(raw, key, markup)]
  // This is a projection onto explicit manifests and installation checks, not
  // every Steam client selection rule (notably config/osarch is outside it).
  // Unknown containers/unreadable values could hide required state; leaves cannot.
  if (unrelatedLeaf(raw, markup)) return []
  return [unreadable(raw, 'unsupported')]
}

function unrelatedLeaf(raw: RawHistoryOperation, markup: HistoryMarkup) {
  if (!raw.key || markup.hasChildren) return false
  if (
    markup.incompleteTextDiff ||
    markup.ambiguousValues ||
    !validValueMarkup(raw)
  )
    return false
  // A serialized/flattened required container is not unrelated leaf metadata.
  const path = raw.key.split('/')
  if (['branches', 'manifests'].includes(path[0]!)) return false
  return !supportedKeys.some(
    (key) => key.startsWith(`${raw.key}/`) || raw.key.startsWith(`${key}/`),
  )
}

function parseBranch(
  raw: RawHistoryOperation,
  hasChildren: boolean,
): HistoryOperation {
  const scoped = raw.branch !== null && raw.depotId === null
  const structural =
    raw.old === null &&
    raw.value === null &&
    (hasChildren || raw.operation === 'remove')
  return scoped && structural
    ? { ...raw, key: 'branch' }
    : unreadable(raw, 'unsupported')
}

function validValueMarkup(op: RawHistoryOperation) {
  if (op.operation === 'add') return op.old === null && op.value !== null
  if (op.operation === 'remove') return op.old !== null && op.value === null
  return op.old !== null && op.value !== null
}

function parseMembership(
  raw: RawHistoryOperation,
  markup: HistoryMarkup,
): HistoryOperation {
  if (raw.branch !== null || raw.depotId === null)
    return unreadable(raw, 'unsupported')
  if (markup.ambiguousValues || markup.incompleteTextDiff)
    return unreadable(raw, 'invalid')
  if (markup.hasChildren)
    return raw.old === null && raw.value === null
      ? { ...raw, key: 'membership' }
      : unreadable(raw, 'unsupported')
  if (explicitEmptyValue(raw)) return { ...raw, key: 'empty-record' }
  return unreadable(raw, 'unsupported')
}

function unreadable(
  op: RawHistoryOperation,
  key: 'unsupported' | 'invalid',
): HistoryOperation {
  return { ...op, key, sourceKey: op.key || '(unreadable heading)' }
}

function isEmptyManifestPlaceholder(op: RawHistoryOperation) {
  // SteamDB can show an empty depot-level gid before a branch manifest exists.
  // An explicit empty value is different from a missing value in malformed HTML.
  return (
    op.key === 'gid' &&
    op.branch === null &&
    op.depotId !== null &&
    explicitEmptyValue(op)
  )
}

function explicitEmptyValue(op: RawHistoryOperation) {
  return op.operation === 'add'
    ? op.old === null && op.value === ''
    : op.operation === 'remove' && op.old === '' && op.value === null
}

function normalizeOperation(
  op: RawHistoryOperation,
  key: (typeof supportedKeys)[number],
  markup: HistoryMarkup,
): HistoryOperation {
  // A recognized field in the wrong scope is still unknown evidence.
  if (!validFieldScope(op) || markup.hasChildren)
    return unreadable(op, 'unsupported')
  if (
    markup.incompleteTextDiff ||
    markup.ambiguousValues ||
    !validValueMarkup(op)
  )
    return unreadable(op, 'invalid')
  const values = [op.old, op.value].filter((value) => value !== null)
  if (!values.every((value) => validRequiredValue(key, value)))
    return unreadable(op, 'invalid')
  return { ...op, key, old: op.old || null, value: op.value || null }
}

function validFieldScope(op: RawHistoryOperation) {
  if (op.key === 'buildid') return op.branch !== null && op.depotId === null
  if (op.depotId === null) return false
  return op.key === 'gid' ? op.branch !== null : op.branch === null
}

function validRequiredValue(
  key: (typeof supportedKeys)[number],
  value: string,
) {
  if (key === 'gid' || key === 'buildid')
    return manifestIdSchema.safeParse(value).success
  if (key === 'dlcappid' || key === 'depotfromapp')
    return steamIdStringSchema.safeParse(value).success
  if (key === 'sharedinstall') return value === '0' || value === '1'
  return true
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
