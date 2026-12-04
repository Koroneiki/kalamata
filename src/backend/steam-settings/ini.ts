interface IniLine {
  text: string
  ending: string
}

interface IniField {
  line: number
  key: string
  value: string
  prefix: string
  suffix: string
  comments: string[]
}

interface IniSection {
  name: string
  start: number
  comments: string[]
  fields: IniField[]
  commentedValues: Map<string, string[]>
}

export function parseIni(contents: string) {
  const bom = contents.startsWith('\uFEFF') ? '\uFEFF' : ''
  const lines: IniLine[] = []
  const sections: IniSection[] = []
  let section = startSection('', 0)
  let comments: string[] = []
  for (const [raw, text = '', ending = ''] of contents
    .slice(bom.length)
    .matchAll(/([^\r\n]*)(\r\n|[\r\n]|$)/gu)) {
    if (!raw) continue
    const line = lines.push({ text, ending }) - 1
    const trimmed = text.trim()
    const heading = /^\[([^\]]+)\][ \t]*(?:[;#].*)?$/u.exec(trimmed)
    if (heading?.[1]) {
      section = startSection(heading[1].trim(), line)
      section.comments.push(...comments)
    } else if (trimmed.startsWith('#') || trimmed.startsWith(';')) {
      const comment = trimmed.replace(/^[;#]+[ \t]?/u, '')
      comments.push(comment)
      const disabled = readAssignment(comment)
      if (disabled) {
        const key = disabled.key.toLowerCase()
        const values = section.commentedValues.get(key) ?? []
        values.push(disabled.value)
        section.commentedValues.set(key, values)
      }
      continue
    } else {
      const field = readAssignment(text)
      if (field) section.fields.push({ ...field, line, comments })
      else section.comments.push(...comments)
    }
    comments = []
  }
  section.comments.push(...comments)
  return { bom, lines, sections }

  function startSection(name: string, start: number): IniSection {
    const next = {
      name,
      start,
      comments: [],
      fields: [],
      commentedValues: new Map<string, string[]>(),
    }
    sections.push(next)
    return next
  }
}

function readAssignment(text: string) {
  const match = /^([ \t]*([^#;=\s][^=]*?)\s*=[ \t]*)(.*?)([ \t]*)$/u.exec(text)
  if (!match) return
  const [, prefix = '', key = '', value = '', suffix = ''] = match
  return { prefix, key, value, suffix }
}

export function renderIni(bom: string, lines: readonly IniLine[]) {
  return bom + lines.map(({ text, ending }) => text + ending).join('')
}

export function replaceIniValue(field: IniField, value: string) {
  return `${field.prefix}${value}${field.suffix}`
}
