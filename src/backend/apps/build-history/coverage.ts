import { historyEventId, type HistoryChange } from './model.ts'

export function orderHistory(changes: HistoryChange[], slices: string[][]) {
  const events = new Map(
    changes.map((change) => [historyEventId(change), change]),
  )
  if (events.size !== changes.length)
    throw new Error('History contains duplicate event identities.')
  const successors = new Map<string, Set<string>>()
  for (const slice of slices) addCoverageSlice(events, successors, slice)
  const incoming = new Map([...events.keys()].map((id) => [id, 0]))
  for (const next of successors.values()) {
    for (const id of next) incoming.set(id, incoming.get(id)! + 1)
  }
  const ready = changes.filter(
    (change) => incoming.get(historyEventId(change)) === 0,
  )
  const ordered: HistoryChange[] = []
  while (ready.length) {
    // Dates order disconnected slices; imported edges disambiguate equal timestamps.
    ready.sort((a, b) => a.date - b.date)
    const change = ready.shift()!
    ordered.push(change)
    for (const id of successors.get(historyEventId(change)) ?? []) {
      incoming.set(id, incoming.get(id)! - 1)
      if (incoming.get(id) === 0) ready.push(events.get(id)!)
    }
  }
  if (ordered.length !== changes.length)
    throw new Error('Conflicting history event ordering.')
  return ordered
}

function addCoverageSlice(
  events: ReadonlyMap<string, HistoryChange>,
  successors: Map<string, Set<string>>,
  slice: string[],
) {
  if (
    new Set(slice).size !== slice.length ||
    slice.some((id) => !events.has(id))
  )
    throw new Error('History has invalid coverage references.')
  for (let i = 1; i < slice.length; i++) {
    const before = slice[i - 1]!
    const after = slice[i]!
    if (events.get(before)!.date > events.get(after)!.date)
      throw new Error('Conflicting history event ordering.')
    const next = successors.get(before) ?? new Set<string>()
    next.add(after)
    successors.set(before, next)
  }
}
