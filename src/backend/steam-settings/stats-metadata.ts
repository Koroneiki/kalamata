import { parse } from 'binarykvparser'
import { z } from 'zod'
import type { Fetcher } from '../shared/network-diagnostics.ts'
import { achievementTranslations } from './achievement-metadata.ts'
import { fetchSteamFile } from './steam-fetch.ts'

export type StatsSchemaSource = (
  appId: number,
) => Promise<SteamStats | undefined>

type StatType = 'int' | 'float' | 'avgrate'

interface StatDefinition {
  name: string
  type: StatType
  default: string
}

interface SteamStats {
  definitions: StatDefinition[]
  aggregated: StatDefinition[]
  achievements: SchemaAchievements
}

const statTypes = new Map<string, StatType | 'achievement'>([
  ['1', 'int'],
  ['INT', 'int'],
  ['2', 'float'],
  ['FLOAT', 'float'],
  ['3', 'avgrate'],
  ['AVGRATE', 'avgrate'],
  ['4', 'achievement'],
  ['ACHIEVEMENTS', 'achievement'],
])
const wireNumber = z.union([
  z.string(),
  z
    .number()
    .transform((value) => (Object.is(value, -0) ? '-0' : String(value))),
])
const decimal = wireNumber
  .pipe(z.string().regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u))
  .refine((value) => Number.isFinite(Number(value)))
const integerText = /^[+-]?\d+$/u
const int32 = z.int32()
const intDefault = decimal
  .refine((value) => int32.safeParse(Number(value)).success)
  .transform((value) =>
    integerText.test(value) ? value : String(Number(value)),
  )
const statName = z.string().min(1)
export const achievementProgress = z.object({
  min_val: decimal,
  max_val: decimal,
  value: z.object({ operation: z.literal('statvalue'), operand1: statName }),
})
const achievementBit = z.object({
  name: statName,
  progress: achievementProgress.optional().catch(undefined),
  display: z
    .object({
      name: achievementTranslations.optional().catch(undefined),
      desc: achievementTranslations.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
})
export interface SchemaAchievements {
  byName: ReadonlyMap<string, z.infer<typeof achievementBit>>
  statNames: ReadonlySet<string>
}
const statEntry = z.object({
  type: wireNumber
    .transform((value) => statTypes.get(value))
    .pipe(z.enum(['int', 'float', 'avgrate', 'achievement'])),
  name: statName.optional(),
  Default: wireNumber.optional(),
  default: wireNumber.optional(),
  aggregated: wireNumber.optional(),
  bits: z
    .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
    .optional(),
})
const gameSchema = z.object({
  // The Binary KeyValues reader converts zero-based sequences into arrays.
  stats: z.union([z.record(z.string(), statEntry), z.array(statEntry)]),
})
const schemaRoot = z.record(z.string(), z.unknown())
const globalStats = z.object({
  response: z.object({
    result: z.literal(1),
    globalstats: z.record(z.string(), z.unknown()),
  }),
})
const globalTotal = z.object({ total: decimal })
const int64 = z.int64()
const globalIntTotal = z.object({
  total: z
    .union([z.string(), z.int().transform(String)])
    .pipe(z.string().regex(integerText))
    .pipe(z.string().refine((value) => int64.safeParse(BigInt(value)).success)),
})

export async function loadStatsSettings(
  appId: number,
  readSchema: StatsSchemaSource | undefined,
  fetcher: Fetcher,
) {
  const warnings: string[] = []
  if (!readSchema) return { warnings }

  let stats: SteamStats
  try {
    const schema = await readSchema(appId)
    if (!schema) return { warnings }
    stats = schema
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    warnings.push(`Steam stats schema unavailable: ${reason}`)
    return { warnings }
  }
  if (!stats.definitions.length)
    return { warnings, achievements: stats.achievements }

  const totals = await loadGlobalTotals(
    appId,
    stats.aggregated,
    fetcher,
    warnings,
  )
  const entries = stats.definitions.map((stat) => ({
    default: stat.default,
    global: totals.get(stat.name) ?? '0',
    name: stat.name,
    type: stat.type,
  }))
  return {
    // Match the Windows GSE writer's property order and line endings.
    json: JSON.stringify(entries, null, 2).replaceAll('\n', '\r\n'),
    achievements: stats.achievements,
    warnings,
  }
}

export function parseStatsSchema(appId: number, binary: Buffer): SteamStats {
  const definitions: StatDefinition[] = []
  const aggregated: StatDefinition[] = []
  const names = new Set<string>()
  const entries = readStatEntries(appId, binary)
  for (const entry of entries) {
    const { type } = entry
    if (type === 'achievement') continue
    const name = statName.parse(entry.name)
    // VS26 looks up stats case-insensitively but the JSON keeps the exact API name.
    const key = name.toLowerCase()
    if (names.has(key)) throw new Error(`Duplicate Steam stat name: ${name}`)
    names.add(key)
    const value = (type === 'int' ? intDefault : decimal).parse(
      entry.Default ?? entry.default ?? '0',
    )
    const definition = { name, type, default: value }
    definitions.push(definition)
    if (entry.aggregated === '1') aggregated.push(definition)
  }
  const exactNames = new Set(definitions.map(({ name }) => name))
  return {
    definitions,
    aggregated,
    achievements: {
      byName: parseAchievementBits(entries, exactNames),
      statNames: exactNames,
    },
  }
}

function parseAchievementBits(
  entries: z.infer<typeof statEntry>[],
  stats: ReadonlySet<string>,
) {
  const achievements = new Map<string, z.infer<typeof achievementBit>>()
  for (const entry of entries) {
    if (entry.type !== 'achievement' || !entry.bits) continue
    for (const bit of Object.values(entry.bits)) {
      const achievement = achievementBit.safeParse(bit).data
      if (!achievement) continue
      if (
        achievement.progress &&
        !stats.has(achievement.progress.value.operand1)
      )
        achievement.progress = undefined
      achievements.set(achievement.name, achievement)
    }
  }
  return achievements
}

function readStatEntries(appId: number, input: Buffer) {
  // binarykvparser restarts at offset 0 if a C string has no terminator.
  const buffer = input.subarray()
  const indexOf = buffer.indexOf.bind(buffer)
  Object.assign(buffer, {
    indexOf(value: number, offset: number) {
      const end = indexOf(value, offset)
      if (end === -1)
        throw new Error('Unterminated string in Steam stats schema')
      return end
    },
  })
  // The parser advances the same offset through nested objects.
  const offset = [0]
  const parsed = parse(buffer, offset)
  if (offset[0] !== buffer.length)
    throw new Error('Invalid binary Steam stats schema length')
  const root = schemaRoot.parse(parsed)
  if (Object.keys(root).length !== 1 || !Object.hasOwn(root, appId))
    throw new Error(`Steam stats schema does not match AppID ${appId}`)

  return Object.values(gameSchema.parse(root[appId]).stats)
}

async function loadGlobalTotals(
  appId: number,
  stats: StatDefinition[],
  fetcher: Fetcher,
  warnings: string[],
) {
  const totals = new Map<string, string>()
  if (!stats.length) return totals

  try {
    const url = new URL(
      'https://api.steampowered.com/ISteamUserStats/GetGlobalStatsForGame/v1/',
    )
    url.searchParams.set('appid', String(appId))
    url.searchParams.set('count', String(stats.length))
    for (const [index, { name }] of stats.entries())
      url.searchParams.set(`name[${index}]`, name)
    const response = await fetchSteamFile(fetcher, url.href)
    const data = globalStats.parse(await response.json()).response.globalstats
    for (const { name, type } of stats) {
      if (!Object.hasOwn(data, name)) continue
      const schema = type === 'int' ? globalIntTotal : globalTotal
      const result = schema.safeParse(data[name])
      if (result.success) totals.set(name, result.data.total)
    }
  } catch {
    warnings.push('Steam global stat totals unavailable.')
  }
  return totals
}
