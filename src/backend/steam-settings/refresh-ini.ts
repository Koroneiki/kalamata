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
    previous,
    owned,
    updates: new Map(),
    insertions: new Map(),
  }
  for (const section of fresh.sections) {
    const saved = savedSections.get(section.name.toLowerCase()) ?? []
    const additions = refreshSection(section, saved, refresh)
    if (current && additions.length)
      insertSectionFields(
        current,
        section,
        saved.at(-1),
        additions.flatMap(({ comments, line }) => [
          ...comments.map((comment) => `# ${comment}`),
          fresh.lines[line]!.text,
        ]),
        refresh.insertions,
      )
  }
  return current ? applyIniRefresh(current, refresh) : generated
}

function refreshSection(
  section: IniSection,
  saved: IniSection[],
  refresh: IniRefresh,
) {
  const name = section.name.toLowerCase()
  const savedFields = Map.groupBy(
    saved.flatMap((candidate) => candidate.fields),
    ({ key }) => key.toLowerCase(),
  )
  const managedKey = refresh.previous && generatedKeys.get(name)
  const freshFields = new Map(
    section.fields.map((field) => [field.key.toLowerCase(), field]),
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
    } else if (!saved.some((candidate) => candidate.commentedKeys.has(key))) {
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

function insertSectionFields(
  current: IniDocument,
  section: IniSection,
  saved: IniSection | undefined,
  additions: string[],
  insertions: IniRefresh['insertions'],
) {
  if (saved) {
    const last = saved.fields.at(-1)?.line
    const at =
      last === undefined ? saved.start + Number(Boolean(saved.name)) : last + 1
    insertions.set(at, [...(insertions.get(at) ?? []), ...additions])
  } else {
    const at = current.lines.length
    insertions.set(at, [
      ...(insertions.get(at) ?? []),
      '',
      ...section.comments.map((comment) => `# ${comment}`),
      `[${section.name}]`,
      ...additions,
    ])
  }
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
