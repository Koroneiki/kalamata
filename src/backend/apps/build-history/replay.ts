import type {
  GameBuild,
  HistoricalDepot,
} from '../../../types/build-history.ts'
import type {
  HistoryAnchor,
  HistoryChange,
  HistoryFile,
  HistoryOperation,
} from './model.ts'
import { historyEventId } from './model.ts'
import { orderHistory } from './coverage.ts'

type WorkingDepot = Omit<HistoricalDepot, 'manifestId'> & {
  manifestId: string | null
}

type ConfigurationEvidence = {
  configuration: GameBuild['configuration']
  reason: string | null
  failure: string | null
  contestedAnchor?: string
}

const configurationConflict =
  'Contradictory complete configurations from baseline and Steam snapshot evidence.'

function emptyDepot(depotId: number): WorkingDepot {
  return {
    depotId,
    manifestId: null,
    platform: null,
    language: null,
    dlcAppId: null,
    sharedAppId: null,
    sharedInstall: false,
  }
}

export function replayHistory(
  file: Pick<HistoryFile, 'changes' | 'slices'> &
    Partial<Pick<HistoryFile, 'anchors'>>,
): GameBuild[] {
  const edges = new Set(
    file.slices.flatMap((slice) =>
      slice.slice(1).map((id, index) => `${slice[index]}:${id}`),
    ),
  )
  const changes = orderHistory(file.changes, file.slices)
  const builds = new Map<string, GameBuild>()
  const anchors = new Map(
    (file.anchors ?? []).map((anchor) => [anchor.eventId, anchor]),
  )
  const { configurations: forward, contestedAnchors } = reconstructForwards(
    changes,
    edges,
    anchors,
  )
  const backward = reconstructBackwards(
    changes,
    edges,
    anchors,
    contestedAnchors,
  )
  for (const change of changes) {
    for (const op of change.operations) {
      if (
        op.key !== 'buildid' ||
        op.branch !== 'public' ||
        !op.value ||
        builds.has(op.value)
      )
        continue
      const before = forward.get(historyEventId(change))!
      const after = backward.get(historyEventId(change))
      builds.set(op.value, {
        branch: 'public',
        buildId: op.value,
        title: null,
        date: change.date,
        ...reconcileEvidence(before, after),
      })
    }
  }
  return [...builds.values()]
}

function reconcileEvidence(
  before: ConfigurationEvidence,
  after: ConfigurationEvidence = {
    configuration: null,
    reason: null,
    failure: null,
  },
) {
  // Independent starting evidence must not conceal a failure observed while
  // validating this event from the other direction. Inherited blockers alone
  // do not invalidate configurations independently proven before/after them.
  const failure =
    before.failure ??
    after.failure ??
    configurationDisagreement(before.configuration, after.configuration)
  if (failure) return { configuration: null, unresolvedReason: failure }
  const trustedAfter = after.contestedAnchor
    ? { configuration: null, reason: after.contestedAnchor }
    : after
  const configuration = before.configuration ?? trustedAfter.configuration
  return {
    configuration,
    unresolvedReason: configuration
      ? null
      : (trustedAfter.reason ??
        before.reason ??
        'The public configuration has no depot manifests.'),
  }
}

function configurationDisagreement(
  before: GameBuild['configuration'],
  after: GameBuild['configuration'],
) {
  return before && after && JSON.stringify(before) !== JSON.stringify(after)
    ? configurationConflict
    : null
}

function reconstructForwards(
  changes: HistoryChange[],
  edges: ReadonlySet<string>,
  anchors: ReadonlyMap<string, HistoryAnchor>,
) {
  const configurations = new Map<string, ConfigurationEvidence>()
  const contestedAnchors = new Map<string, string>()
  let state = new PublicConfiguration(false)
  let previous: string | null = null
  for (const change of changes) {
    const id = historyEventId(change)
    const gap = previous !== null && !edges.has(`${previous}:${id}`)
    if (change.baseline || previous === null || gap)
      state = new PublicConfiguration(change.baseline, gap)
    previous = id
    const failure = state.applyChange(change.operations)
    // A changelist is atomic, even when its buildid precedes depot changes.
    const evidence: ConfigurationEvidence = {
      configuration: state.snapshot(change.changeId),
      reason: state.reason,
      failure,
    }
    configurations.set(id, evidence)
    const anchor = anchors.get(id)
    if (!anchor) continue
    const checked = assessAnchor(change, anchor, state)
    if ('failure' in checked) {
      evidence.failure = checked.failure
      state.reason = checked.failure
      contestedAnchors.set(id, checked.failure)
    } else {
      state = checked.state
    }
  }
  return { configurations, contestedAnchors }
}

function assessAnchor(
  change: HistoryChange,
  anchor: HistoryAnchor,
  replayed: PublicConfiguration,
): { state: PublicConfiguration } | { failure: string } {
  const unreadable = ({ key, branch }: HistoryOperation) =>
    (branch === null || branch === 'public') &&
    (key === 'unsupported' || key === 'invalid')
  // Unknown changes can obstruct a rewind without disputing the snapshot.
  // Check known leaves, but don't infer record emptiness without all fields.
  const operations = change.operations.some(unreadable)
    ? change.operations.filter(
        (op) =>
          !unreadable(op) &&
          op.key !== 'membership' &&
          op.key !== 'empty-record',
      )
    : change.operations
  const { failure } = PublicConfiguration.fromAnchor(anchor).rewind({
    ...change,
    operations,
  })
  if (failure) return { failure }
  const state = PublicConfiguration.fromAnchor(anchor)
  return replayed.conflictsWith(state)
    ? { failure: configurationConflict }
    : { state }
}

function reconstructBackwards(
  changes: HistoryChange[],
  edges: ReadonlySet<string>,
  anchors: ReadonlyMap<string, HistoryAnchor>,
  contestedAnchors: ReadonlyMap<string, string>,
) {
  const configurations = new Map<string, ConfigurationEvidence>()
  let backward: PublicConfiguration | null = null
  let contestedAnchor: string | undefined
  let next: string | null = null
  for (const change of changes.toReversed()) {
    const id = historyEventId(change)
    if (next !== null && !edges.has(`${id}:${next}`)) backward = null
    next = id
    const anchor = anchors.get(id)
    if (anchor) {
      backward = PublicConfiguration.fromAnchor(anchor)
      contestedAnchor = contestedAnchors.get(id)
    }
    if (!backward) continue
    // A disputed snapshot can expose a disagreement but cannot settle a build.
    configurations.set(id, { ...backward.rewind(change), contestedAnchor })
  }
  return configurations
}

// Working state is separate from frozen snapshots: manifest-only changes must
// feed the next release without altering the first configuration of an old one.
class PublicConfiguration {
  private readonly depots = new Map<number, WorkingDepot>()
  private buildId: string | null = null
  reason: string | null

  constructor(baseline: boolean, gap = false) {
    this.reason = baseline
      ? null
      : gap
        ? 'A coverage gap prevents reconstruction. Import connected history or a matching Steam snapshot.'
        : 'Missing starting evidence: import a complete baseline or a current saved page matching Steam metadata.'
  }

  static fromAnchor(anchor: HistoryAnchor) {
    const state = new PublicConfiguration(true)
    state.buildId = anchor.buildId
    for (const depot of anchor.depots)
      state.depots.set(depot.depotId, { ...depot })
    return state
  }

  conflictsWith(anchor: PublicConfiguration) {
    return (
      this.reason === null &&
      (this.buildId !== anchor.buildId ||
        JSON.stringify(this.publicDepots()) !==
          JSON.stringify(anchor.publicDepots()))
    )
  }

  rewind(change: HistoryChange): ConfigurationEvidence {
    const configuration = this.snapshot(change.changeId)
    const branchAdded = change.operations.some(
      (op) =>
        op.key === 'branch' && op.branch === 'public' && op.operation === 'add',
    )
    // Validate the after-values while undoing the entire atomic changelist.
    // Never borrow manifests from another branch.
    const failure = this.applyChange(
      change.operations
        .filter((op) => !(op.key === 'branch' && op.operation === 'add'))
        .toReversed()
        .map((op) => ({
          ...op,
          old: op.value,
          value: op.old,
          operation:
            op.operation === 'add'
              ? 'remove'
              : op.operation === 'remove'
                ? 'add'
                : 'change',
        })),
    )
    const reason = this.reason
    // Crossing branch creation ends older public evidence, but is not a
    // contradiction in the configuration just validated after that creation.
    if (branchAdded)
      this.reason = 'The public branch did not exist before this event.'
    return {
      configuration: reason === null ? configuration : null,
      reason,
      failure,
    }
  }

  applyChange(operations: HistoryOperation[]) {
    const before = this.reason
    const relevant = operations.filter(
      ({ branch }) => branch === null || branch === 'public',
    )
    // Structural removals wrap their field removals. Validate the fields before
    // dropping membership, in either replay direction, within one atomic event.
    const removals = relevant.filter(
      (op) => op.key === 'membership' && op.operation === 'remove',
    )
    for (const op of relevant) {
      if (!removals.includes(op)) this.apply(op)
    }
    for (const op of removals) this.apply(op)
    return before === null ? this.reason : null
  }

  private apply(op: HistoryOperation) {
    // An unestablished/default-null state is not a trusted old value. Preserve
    // missing-evidence diagnostics instead of inventing an old/new contradiction.
    if (this.reason !== null) return
    if (op.key === 'unsupported' || op.key === 'invalid') {
      this.reason = unsupportedReason(op)
      return
    }
    if (op.key === 'buildid') {
      if (op.old !== this.buildId)
        this.reason =
          'Contradictory public build old/new values in connected history.'
      this.buildId = op.value
      return
    }
    if (op.key === 'branch') {
      if (op.operation === 'remove')
        this.reason = 'The public branch was removed.'
      return
    }
    if (op.depotId === null) return
    this.applyDepot(op, op.depotId)
  }

  private applyDepot(op: HistoryOperation, depotId: number) {
    const depot = this.depots.get(depotId) ?? emptyDepot(depotId)
    if (
      op.key === 'empty-record' ||
      (op.key === 'membership' && op.operation === 'remove')
    ) {
      if (!isEmptyDepot(depot)) {
        this.reason = `Contradictory empty depot record for depot ${op.depotId}: known manifests or metadata are populated.`
        return
      }
      if (op.operation === 'remove') this.depots.delete(depotId)
      else this.depots.set(depotId, depot)
      return
    }
    if (!applyDepotChange(depot, op))
      this.reason = `Contradictory depot old/new values for depot ${op.depotId}, field ${op.key}.`
    this.depots.set(depotId, depot)
  }

  snapshot(changeId: string): GameBuild['configuration'] {
    if (this.reason !== null) return null
    const depots = this.publicDepots()
    return depots.length ? { changeId, depots } : null
  }

  private publicDepots() {
    return [...this.depots.values()]
      .flatMap((depot) =>
        depot.manifestId === null
          ? []
          : [{ ...depot, manifestId: depot.manifestId }],
      )
      .sort((a, b) => a.depotId - b.depotId)
  }
}

function unsupportedReason(op: HistoryOperation) {
  const problem =
    op.key === 'invalid'
      ? 'Malformed or missing required values'
      : 'Unsupported relevant structure'
  const field = op.sourceKey ?? 'legacy unknown field (re-import source HTML)'
  return `${problem}: ${field} (branch ${op.branch ?? 'none'}, depot ${op.depotId ?? 'none'}).`
}

function isEmptyDepot(depot: WorkingDepot) {
  return (
    depot.manifestId === null &&
    depot.platform === null &&
    depot.language === null &&
    depot.dlcAppId === null &&
    depot.sharedAppId === null &&
    !depot.sharedInstall
  )
}

function applyDepotChange(depot: WorkingDepot, op: HistoryOperation): boolean {
  const fields = {
    gid: 'manifestId',
    'config/oslist': 'platform',
    'config/language': 'language',
  } as const
  if (op.key in fields) {
    // SAFETY: only the three string-valued fields above are admitted by the guard.
    const field = fields[op.key as keyof typeof fields]
    const matches = depot[field] === op.old
    depot[field] = op.value
    return matches
  }
  if (op.key === 'dlcappid' || op.key === 'depotfromapp') {
    const field = op.key === 'dlcappid' ? 'dlcAppId' : 'sharedAppId'
    const matches = depot[field] === (op.old === null ? null : Number(op.old))
    depot[field] = op.value === null ? null : Number(op.value)
    return matches
  }
  if (op.key === 'sharedinstall') {
    if (
      ![null, '0', '1'].includes(op.value) ||
      ![null, '0', '1'].includes(op.old)
    )
      return false
    const matches = depot.sharedInstall === (op.old === '1')
    depot.sharedInstall = op.value === '1'
    return matches
  }
  return op.key === 'membership'
}
