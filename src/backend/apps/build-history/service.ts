import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GameBuild } from '../../../types/build-history.ts'
import { steamIdSchema } from '../../../types/schemas.ts'
import { writeDurableJson } from '../../filesystem/durable-json.ts'
import {
  historyFileSchema,
  historyEventId,
  type HistoryChange,
  type HistoryFile,
  type HistoryOperation,
  type HistoryOperationValues,
} from './model.ts'
import { parseBuildRss, parseHistoryHtml } from './sources.ts'
import { replayHistory } from './replay.ts'
import { createHistoryAnchor } from './anchor.ts'
import type { ProductInfo } from '../../steam/types.ts'
import { orderHistory } from './coverage.ts'

export class BuildHistoryService {
  private readonly pending = new Map<number, Promise<unknown>>()
  private readonly refreshing = new Map<number, Promise<GameBuild[]>>()

  constructor(
    private readonly dataRoot: string,
    private readonly fetchRss = async (appId: number) => {
      const response = await fetch(
        `https://steamdb.info/api/PatchnotesRSS/?appid=${appId}`,
      )
      if (!response.ok)
        throw new Error(`SteamDB RSS refresh failed (${response.status}).`)
      return response.text()
    },
    private readonly getProductInfo?: (appId: number) => Promise<ProductInfo>,
  ) {}

  async list(appId: number) {
    return (await this.read(appId)).file.builds
  }

  refresh(appId: number) {
    const existing = this.refreshing.get(appId)
    if (existing) return existing
    // Only merge and write under the lock; optional network work never blocks imports.
    const refresh = this.fetchRss(appId).then((xml) => {
      const builds = parseBuildRss(appId, xml)
      return this.update(appId, (file) => {
        file.builds = mergeRssBuilds(file.builds, builds)
      })
    })
    const complete = refresh.finally(() => this.refreshing.delete(appId))
    this.refreshing.set(appId, complete)
    return complete
  }

  async importHtml(appId: number, html: string) {
    const legacyInlineValues = new Map<
      HistoryOperation,
      HistoryOperationValues
    >()
    const { changes: incoming, currentChangeId } = parseHistoryHtml(
      appId,
      html,
      legacyInlineValues,
    )
    // Snapshot assistance is optional; offline imports still replay HTML evidence.
    const product = await this.getProductInfo?.(appId).catch(() => null)
    const anchor =
      product?.appId === appId
        ? createHistoryAnchor(product, incoming, currentChangeId)
        : null
    return this.update(appId, (file) => {
      mergeChanges(file, incoming, legacyInlineValues)
      if (anchor) mergeAnchor(file, anchor)
      replayBuilds(file)
    })
  }

  private path(appId: number) {
    return join(
      this.dataRoot,
      'history',
      'builds',
      `${steamIdSchema.parse(appId)}.json`,
    )
  }

  private async read(
    appId: number,
  ): Promise<{ file: HistoryFile; migrated: boolean }> {
    const path = this.path(appId)
    let contents: string
    try {
      contents = await readFile(path, 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return {
          file: {
            version: 3,
            appId,
            changes: [],
            slices: [],
            builds: [],
            anchors: [],
          },
          migrated: false,
        }
      throw error
    }
    const stored = JSON.parse(contents)
    const file = historyFileSchema.parse(stored)
    validateStoredCoverage(file, appId)
    const migrated = stored.version !== file.version
    // An older cached result can still claim a now-rejected anchor. Revalidate
    // those cached configurations before making them available to the installer.
    if (migrated) replayBuilds(file, true)
    return { file, migrated }
  }

  private update(
    appId: number,
    edit: (file: HistoryFile) => void,
  ): Promise<GameBuild[]> {
    const previous = this.pending.get(appId) ?? Promise.resolve()
    const operation = previous
      .catch(() => {})
      .then(async () => {
        const { file, migrated } = await this.read(appId)
        const before = JSON.stringify(file)
        edit(file)
        file.builds.sort((a, b) => (b.date ?? 0) - (a.date ?? 0))
        if (migrated || JSON.stringify(file) !== before)
          await writeDurableJson(
            this.path(appId),
            historyFileSchema.parse(file),
          )
        return file.builds
      })
    this.pending.set(appId, operation)
    void operation
      .finally(() => {
        if (this.pending.get(appId) === operation) this.pending.delete(appId)
      })
      .catch(() => {})
    return operation
  }
}

function validateStoredCoverage(file: HistoryFile, appId: number) {
  if (file.appId !== appId)
    throw new Error('Stored build history belongs to another app.')
  const ids = new Map(
    file.changes.map((change) => [historyEventId(change), change.changeId]),
  )
  if (
    ids.size !== file.changes.length ||
    new Set(file.anchors.map((anchor) => anchor.eventId)).size !==
      file.anchors.length ||
    file.anchors.some(
      (anchor) =>
        ids.get(anchor.eventId) !== anchor.changeId ||
        new Set(anchor.depots.map(({ depotId }) => depotId)).size !==
          anchor.depots.length,
    )
  )
    throw new Error('Stored build history has invalid coverage.')
  orderHistory(file.changes, file.slices)
}

function mergeAnchor(
  file: HistoryFile,
  anchor: HistoryFile['anchors'][number],
) {
  const existing = file.anchors.find((item) => item.eventId === anchor.eventId)
  if (existing && JSON.stringify(existing) !== JSON.stringify(anchor))
    throw new Error(
      `Conflicting Steam snapshot for changelist ${anchor.changeId}.`,
    )
  if (!existing) file.anchors.push(anchor)
}

function replayBuilds(file: HistoryFile, existingOnly = false) {
  const builds = new Map(file.builds.map((build) => [build.buildId, build]))
  for (const build of replayHistory(file)) {
    const existing = builds.get(build.buildId)
    if (existing || !existingOnly)
      builds.set(build.buildId, {
        ...build,
        title: existing?.title ?? build.title,
      })
  }
  file.builds = [...builds.values()]
}

function mergeChanges(
  file: HistoryFile,
  incoming: HistoryChange[],
  legacyInlineValues: ReadonlyMap<HistoryOperation, HistoryOperationValues>,
) {
  const changes = new Map(
    file.changes.map((change) => [historyEventId(change), change]),
  )
  for (const change of incoming) {
    const existing = changes.get(historyEventId(change))
    if (
      existing &&
      JSON.stringify(existing) !== JSON.stringify(change) &&
      !refinesHistory(existing, change, legacyInlineValues)
    )
      throw new Error(`Conflicting history for changelist ${change.changeId}.`)
    changes.set(historyEventId(change), change)
  }
  const slice = incoming.map(historyEventId)
  if (
    !file.slices.some(
      (existing) => JSON.stringify(existing) === JSON.stringify(slice),
    )
  )
    file.slices.push(slice)
  file.changes = orderHistory([...changes.values()], file.slices)
}

function refinesHistory(
  existing: HistoryFile['changes'][number],
  incoming: HistoryFile['changes'][number],
  legacyInlineValues: ReadonlyMap<HistoryOperation, HistoryOperationValues>,
) {
  if (
    existing.date !== incoming.date ||
    existing.baseline !== incoming.baseline
  )
    return false
  // An unknown leaf may disappear or become one understood operation. Other
  // slots must match, allowing for exactly how the old parser read inline diffs.
  const fragments = existing.legacyParser ? legacyInlineValues : undefined
  let positions = new Set([0])
  for (const old of existing.operations) {
    const next = new Set<number>(old.key === 'unsupported' ? positions : [])
    for (const index of positions) {
      const replacement = incoming.operations[index]
      if (
        replacement &&
        refinesOperation(old, replacement, fragments?.get(replacement))
      )
        next.add(index + 1)
    }
    positions = next
  }
  return positions.has(incoming.operations.length)
}

function refinesOperation(
  old: HistoryChange['operations'][number],
  replacement: HistoryChange['operations'][number],
  legacyFragments?: HistoryOperationValues,
) {
  if (old.key !== 'unsupported')
    return keepsKnownFact(old, replacement, legacyFragments)
  if (
    old.branch !== replacement.branch ||
    old.operation !== replacement.operation
  )
    return false
  if (old.depotId !== null && old.depotId !== replacement.depotId) return false
  // Legacy unknowns have no recoverable label/values. New unknowns retain them.
  if (old.sourceKey === undefined) return true
  return (
    JSON.stringify([old.sourceKey, old.old, old.value]) ===
    JSON.stringify([
      replacement.sourceKey ?? replacement.key,
      replacement.old,
      replacement.value,
    ])
  )
}

function keepsKnownFact(
  old: HistoryOperation,
  replacement: HistoryOperation,
  legacyFragments?: HistoryOperationValues,
) {
  const known = JSON.stringify(old)
  return (
    known === JSON.stringify(replacement) ||
    (legacyFragments !== undefined &&
      known === JSON.stringify({ ...replacement, ...legacyFragments }))
  )
}

function mergeRssBuilds(existing: GameBuild[], incoming: GameBuild[]) {
  const builds = new Map(existing.map((build) => [build.buildId, build]))
  for (const build of incoming) {
    const previous = builds.get(build.buildId)
    builds.set(
      build.buildId,
      previous
        ? {
            ...previous,
            // A titleless feed entry must also clear titles cached by older parsers.
            title: build.title,
            date: previous.date ?? build.date,
          }
        : build,
    )
  }
  return [...builds.values()]
}
