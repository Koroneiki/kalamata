import { z } from 'zod'
import { parseIni, renderIni, replaceIniValue } from './ini.ts'

export const iniOwnershipFile = '.kalamata-ini.json'
const ownershipSchema = z.record(z.string(), z.string())
const generatedKeys = new Map([
  ['app::dlcs', /^\d+$/u],
  ['app::controller', /^(?:steam_input|type)$/u],
  ['app::cloud_save::win', /^dir\d+$/u],
  ['app::cloud_save::linux', /^dir\d+$/u],
])

type IniDocument = ReturnType<typeof parseIni>
type IniSection = IniDocument['sections'][number]
type IniField = IniSection['fields'][number]

interface IniRefresh {
  previous?: ReadonlyMap<string, string>
  owned: Map<string, string>
  updates: Map<number, string | null>
  insertions: Map<number, string[]>
}

export function readIniOwnership(content: string | undefined) {
  if (!content) return new Map<string, string>()
  try {
    return new Map(Object.entries(ownershipSchema.parse(JSON.parse(content))))
  } catch {
    // Older exports and unreadable ownership records cannot identify generated values.
    return new Map<string, string>()
  }
}

export function refreshIni(
  generated: string,
  saved: string | undefined,
  previous: ReadonlyMap<string, string> | undefined,
  owned: Map<string, string>,
) {
  const fresh = parseIni(generated)
  const current = saved === undefined ? undefined : parseIni(saved)
  const savedSections = Map.groupBy(current?.sections ?? [], ({ name }) =>
    name.toLowerCase(),
  )
  const refresh: IniRefresh = {
    previous: current || !previous ? previous : new Map(),
    owned,
    updates: new Map(),
    insertions: new Map(),
  }
  const appended: string[] = []
  for (const section of fresh.sections) {
    const name = section.name.toLowerCase()
    const saved = savedSections.get(name) ?? []
    savedSections.delete(name)
    const additions = refreshSection(
      name,
      saved,
      refresh,
      section.fields,
      section.commentedValues,
    )
    if (!current || !additions.length) continue
    const fields = additions.flatMap(({ comments, line }) => [
      ...comments.map((comment) => `# ${comment}`),
      fresh.lines[line]!.text,
    ])
    const existing = saved.at(-1)
    if (existing) insertSectionFields(existing, fields, refresh.insertions)
    else
      appended.push(
        '',
        ...section.comments.map((comment) => `# ${comment}`),
        `[${section.name}]`,
        ...fields,
      )
  }
  if (!current) return generated
  for (const [name, saved] of savedSections)
    refreshSection(name, saved, refresh, [])
  // Insertions into the last saved section must precede any new section heading.
  const end = current.lines.length
  refresh.insertions.set(end, [
    ...(refresh.insertions.get(end) ?? []),
    ...appended,
  ])
  return applyIniRefresh(current, refresh)
}

function refreshSection(
  name: string,
  saved: IniSection[],
  refresh: IniRefresh,
  fields: IniField[],
  examples?: IniSection['commentedValues'],
) {
  const savedFields = Map.groupBy(
    saved.flatMap((candidate) => candidate.fields),
    ({ key }) => key.toLowerCase(),
  )
  const managedKey = refresh.previous && generatedKeys.get(name)
  const freshFields = new Map(
    fields.map((field) => [field.key.toLowerCase(), field]),
  )
  const additions: IniField[] = []
  for (const [key, fresh] of freshFields) {
    const id = `${name}/${key}`
    const matches = savedFields.get(key)
    const previousValue = refresh.previous?.get(id)
    if (matches) {
      const current = matches[0]!
      // Only replace metadata that still matches what Kalamata last generated.
      if (
        managedKey?.test(key) &&
        matches.length === 1 &&
        previousValue === current.value
      ) {
        refresh.updates.set(current.line, replaceIniValue(current, fresh.value))
        refresh.owned.set(id, fresh.value)
      }
    } else if (!hasCommentedOverride(key, saved, examples)) {
      if (managedKey?.test(key)) refresh.owned.set(id, fresh.value)
      if (previousValue === undefined) additions.push(fresh)
    }
  }
  if (managedKey) {
    for (const [key, matches] of savedFields) {
      const field = matches[0]!
      if (matches.length !== 1 || freshFields.has(key) || !managedKey.test(key))
        continue
      if (refresh.previous?.get(`${name}/${key}`) === field.value)
        refresh.updates.set(field.line, null)
    }
  }
  return additions
}

function hasCommentedOverride(
  key: string,
  saved: IniSection[],
  examples?: IniSection['commentedValues'],
) {
  // The GBE examples include commented sample paths even when no path was generated.
  const sampleValues = examples?.get(key) ?? []
  return saved.some(({ commentedValues }) =>
    commentedValues.get(key)?.some((value) => !sampleValues.includes(value)),
  )
}

function insertSectionFields(
  saved: IniSection,
  additions: string[],
  insertions: IniRefresh['insertions'],
) {
  const last = saved.fields.at(-1)?.line
  const at =
    last === undefined ? saved.start + Number(Boolean(saved.name)) : last + 1
  insertions.set(at, [...(insertions.get(at) ?? []), ...additions])
}

function applyIniRefresh(
  current: IniDocument,
  { insertions, updates }: IniRefresh,
) {
  const ending = current.lines.find((line) => line.ending)?.ending ?? '\n'
  const lines: typeof current.lines = []
  for (let index = 0; index <= current.lines.length; index++) {
    for (const text of insertions.get(index) ?? []) {
      const last = lines.at(-1)
      if (last && !last.ending) last.ending = ending
      lines.push({ text, ending })
    }
    const original = current.lines[index]
    const update = updates.get(index)
    if (original && update !== null)
      lines.push({ ...original, text: update ?? original.text })
  }
  return renderIni(current.bom, lines)
}
