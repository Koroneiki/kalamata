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

type WorkingDepot = Omit<HistoricalDepot, 'manifestId'> & {
  manifestId: string | null
}

type ConfigurationEvidence = {
  configuration: GameBuild['configuration']
  reason: string | null
}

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
  const changes = [...file.changes].sort((a, b) =>
    BigInt(a.changeId) < BigInt(b.changeId) ? -1 : 1,
  )
  const builds = new Map<string, GameBuild>()
  const anchors = new Map(
    (file.anchors ?? []).map((anchor) => [anchor.changeId, anchor]),
  )
  const reconstructed = reconstructBackwards(changes, edges, anchors)
  const forward = reconstructForwards(changes, edges, anchors)
  for (const change of changes) {
    for (const op of change.operations) {
      if (
        op.key !== 'buildid' ||
        op.branch !== 'public' ||
        !op.value ||
        builds.has(op.value)
      )
        continue
      const before = forward.get(change.changeId)!
      const after = reconstructed.get(change.changeId)
      const configuration = before.configuration ?? after?.configuration ?? null
      builds.set(op.value, {
        branch: 'public',
        buildId: op.value,
        title: null,
        date: change.date,
        configuration,
        unresolvedReason: configuration
          ? null
          : (after?.reason ??
            before.reason ??
            'The public configuration has no depot manifests.'),
      })
    }
  }
  return [...builds.values()]
}

function reconstructForwards(
  changes: HistoryChange[],
  edges: ReadonlySet<string>,
  anchors: ReadonlyMap<string, HistoryAnchor>,
) {
  const configurations = new Map<string, ConfigurationEvidence>()
  let state = new PublicConfiguration(false)
  let previous: string | null = null
  for (const change of changes) {
    if (
      change.baseline ||
      previous === null ||
      !edges.has(`${previous}:${change.changeId}`)
    )
      state = new PublicConfiguration(change.baseline)
    previous = change.changeId
    const relevant = change.operations.filter(
      ({ branch }) => branch === null || branch === 'public',
    )
    for (const op of relevant) state.apply(op)
    // A changelist is atomic, even when its buildid precedes depot changes.
    configurations.set(change.changeId, {
      configuration: state.snapshot(change.changeId),
      reason: state.reason,
    })
    // An established configuration can also seed subsequent connected imports.
    const anchor = anchors.get(change.changeId)
    if (anchor) state = PublicConfiguration.fromAnchor(anchor)
  }
  return configurations
}

function reconstructBackwards(
  changes: HistoryChange[],
  edges: ReadonlySet<string>,
  anchors: ReadonlyMap<string, HistoryAnchor>,
) {
  const configurations = new Map<string, ConfigurationEvidence>()
  let backward: PublicConfiguration | null = null
  let next: string | null = null
  for (const change of changes.toReversed()) {
    if (next !== null && !edges.has(`${change.changeId}:${next}`))
      backward = null
    next = change.changeId
    const anchor = anchors.get(change.changeId)
    if (anchor) backward = PublicConfiguration.fromAnchor(anchor)
    if (!backward) continue
    configurations.set(change.changeId, {
      configuration: backward.rewind(change),
      reason: backward.reason,
    })
  }
  return configurations
}

// Working state is separate from frozen snapshots: manifest-only changes must
// feed the next release without altering the first configuration of an old one.
class PublicConfiguration {
  private readonly depots = new Map<number, WorkingDepot>()
  private buildId: string | null = null
  reason: string | null

  constructor(baseline: boolean) {
    this.reason = baseline
      ? null
      : 'More connected history or a current saved page matching Steam metadata is needed to establish the public depot configuration.'
  }

  static fromAnchor(anchor: HistoryAnchor) {
    const state = new PublicConfiguration(true)
    state.buildId = anchor.buildId
    for (const depot of anchor.depots)
      state.depots.set(depot.depotId, { ...depot })
    return state
  }

  rewind(change: HistoryChange): GameBuild['configuration'] {
    const configuration = this.snapshot(change.changeId)
    const relevant = change.operations.filter(
      ({ branch }) => branch === null || branch === 'public',
    )
    // Validate the after-values while undoing the entire atomic changelist.
    // Never borrow manifests from another branch.
    for (const op of relevant.toReversed())
      this.apply({
        ...op,
        old: op.value,
        value: op.old,
        operation:
          op.operation === 'add'
            ? 'remove'
            : op.operation === 'remove'
              ? 'add'
              : 'change',
      })
    return this.reason === null ? configuration : null
  }

  apply(op: HistoryOperation) {
    if (op.key === 'unsupported') {
      this.reason =
        'An unsupported depot change prevents reliable reconstruction.'
      return
    }
    if (op.key === 'buildid') {
      if (this.reason === null && op.old !== this.buildId)
        this.reason =
          'History values do not connect. Import more complete history.'
      this.buildId = op.value
      return
    }
    if (op.key === 'branch') {
      if (op.operation === 'remove')
        this.reason = 'The public branch was removed.'
      return
    }
    if (op.depotId === null) return
    const depot = this.depots.get(op.depotId) ?? emptyDepot(op.depotId)
    if (!applyDepotChange(depot, op))
      this.reason =
        'Depot history values do not connect or contain unsupported metadata.'
    if (op.key === 'membership' && op.operation === 'remove')
      this.depots.delete(op.depotId)
    else this.depots.set(op.depotId, depot)
  }

  snapshot(changeId: string): GameBuild['configuration'] {
    if (this.reason !== null) return null
    const depots = [...this.depots.values()].flatMap((depot) =>
      depot.manifestId === null
        ? []
        : [{ ...depot, manifestId: depot.manifestId }],
    )
    return depots.length ? { changeId, depots } : null
  }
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
