import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GameBuild } from '../../../types/build-history.ts'
import { steamIdSchema } from '../../../types/schemas.ts'
import { writeDurableJson } from '../../filesystem/durable-json.ts'
import { historyFileSchema, type HistoryFile } from './model.ts'
import { parseBuildRss, parseHistoryHtml } from './sources.ts'
import { replayHistory } from './replay.ts'

export class BuildHistoryService {
  private readonly pending = new Map<number, Promise<unknown>>()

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
  ) {}

  async list(appId: number) {
    await this.pending.get(appId)?.catch(() => {})
    return (await this.read(appId)).builds
  }

  refresh(appId: number) {
    return this.update(appId, async (file) => {
      file.builds = mergeRssBuilds(
        file.builds,
        parseBuildRss(appId, await this.fetchRss(appId)),
      )
    })
  }

  importHtml(appId: number, html: string) {
    return this.update(appId, (file) => {
      const incoming = parseHistoryHtml(appId, html)
      const changes = new Map(
        file.changes.map((change) => [change.changeId, change]),
      )
      for (const change of incoming) {
        const existing = changes.get(change.changeId)
        if (existing && JSON.stringify(existing) !== JSON.stringify(change))
          throw new Error(
            `Conflicting history for changelist ${change.changeId}.`,
          )
        changes.set(change.changeId, change)
      }
      const slice = incoming.map(({ changeId }) => changeId)
      if (
        !file.slices.some(
          (existing) => JSON.stringify(existing) === JSON.stringify(slice),
        )
      )
        file.slices.push(slice)
      file.changes = [...changes.values()]
      // Replay all evidence: an older import can establish an earlier first release.
      const builds = new Map(file.builds.map((build) => [build.buildId, build]))
      for (const build of replayHistory(file))
        builds.set(build.buildId, {
          ...build,
          title: builds.get(build.buildId)?.title ?? build.title,
        })
      file.builds = [...builds.values()]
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

  private async read(appId: number): Promise<HistoryFile> {
    const path = this.path(appId)
    let contents: string
    try {
      contents = await readFile(path, 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return { version: 1, appId, changes: [], slices: [], builds: [] }
      throw error
    }
    const file = historyFileSchema.parse(JSON.parse(contents))
    if (file.appId !== appId)
      throw new Error('Stored build history belongs to another app.')
    const ids = new Set(file.changes.map(({ changeId }) => changeId))
    if (
      ids.size !== file.changes.length ||
      file.slices.some((slice) =>
        slice.some(
          (id, index) =>
            !ids.has(id) ||
            (index > 0 && BigInt(id) <= BigInt(slice[index - 1]!)),
        ),
      )
    )
      throw new Error('Stored build history has invalid coverage.')
    return file
  }

  private update(
    appId: number,
    edit: (file: HistoryFile) => void | Promise<void>,
  ): Promise<GameBuild[]> {
    const previous = this.pending.get(appId) ?? Promise.resolve()
    const operation = previous
      .catch(() => {})
      .then(async () => {
        const file = await this.read(appId)
        const before = JSON.stringify(file)
        await edit(file)
        file.builds.sort((a, b) => (b.date ?? 0) - (a.date ?? 0))
        if (JSON.stringify(file) !== before)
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

function mergeRssBuilds(existing: GameBuild[], incoming: GameBuild[]) {
  const builds = new Map(existing.map((build) => [build.buildId, build]))
  for (const build of incoming) {
    const previous = builds.get(build.buildId)
    builds.set(
      build.buildId,
      previous
        ? {
            ...previous,
            title: build.title ?? previous.title,
            date: previous.date ?? build.date,
          }
        : build,
    )
  }
  return [...builds.values()]
}
