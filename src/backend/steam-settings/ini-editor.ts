import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  goldbergIniPathSchema,
  type GoldbergIniEdit,
  type GoldbergIniFile,
} from '../../types/goldberg.ts'
import { loaderIniFile } from '../cold-client/managed-inventory.ts'
import { decodeIni, encodeIni } from '../filesystem/ini-encoding.ts'
import { parseIni, renderIni, replaceIniValue } from './ini.ts'

export async function listGoldbergIni(
  root: string,
): Promise<GoldbergIniFile[]> {
  if (!(await directoryExists(root))) return []
  const paths: string[] = []
  if (
    (
      await lstat(join(root, loaderIniFile), { throwIfNoEntry: false })
    )?.isFile()
  )
    paths.push(loaderIniFile)

  const settings = join(root, 'steam_settings')
  if (await directoryExists(settings)) {
    const entries = await readdir(settings, { withFileTypes: true })
    for (const entry of entries) {
      const path = `steam_settings/${entry.name}`
      if (entry.isFile() && goldbergIniPathSchema.safeParse(path).success)
        paths.push(path)
    }
  }
  return Promise.all(
    paths.sort().map(async (path) => {
      const { contents, revision } = await readIni(join(root, path))
      return describeIni(path, revision, parseIni(contents))
    }),
  )
}

export async function saveGoldbergIni(
  root: string,
  path: string,
  revision: string,
  edits: GoldbergIniEdit[],
): Promise<GoldbergIniFile> {
  const relative = goldbergIniPathSchema.parse(path)
  await directoryExists(root)
  if (relative.startsWith('steam_settings/'))
    await directoryExists(join(root, 'steam_settings'))
  const filename = join(root, relative)
  const current = await readIni(filename)
  if (current.revision !== revision) throw changedFile()
  const ini = parseIni(current.contents)
  const pending = new Map(edits.map(({ line, value }) => [line, value]))
  if (pending.size !== edits.length) throw new Error('Duplicate INI edits')
  for (const { fields } of ini.sections) {
    for (const field of fields) {
      const value = pending.get(field.line)
      if (value === undefined) continue
      if (/[\r\n\0]/u.test(value))
        throw new Error('INI values must fit on one line')
      ini.lines[field.line]!.text = replaceIniValue(field, value)
      pending.delete(field.line)
    }
  }
  if (pending.size) throw changedFile()

  const contents = renderIni(ini.bom, ini.lines)
  const bytes = encodeIni(contents, current.encoding)
  const temporary = `${filename}.${randomUUID()}.tmp`
  // Publish one file at a time so a failed save never leaves a truncated INI.
  const handle = await open(temporary, 'wx', current.mode)
  try {
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if ((await readIni(filename)).revision !== revision) throw changedFile()
    await rename(temporary, filename)
  } finally {
    await rm(temporary, { force: true })
  }
  return describeIni(relative, hash(bytes), parseIni(contents))
}

async function directoryExists(path: string) {
  const entry = await lstat(path, { throwIfNoEntry: false })
  if (entry && !entry.isDirectory())
    throw new Error(`Unsafe configuration directory: ${path}`)
  return Boolean(entry)
}

async function readIni(path: string) {
  const entry = await lstat(path, { throwIfNoEntry: false })
  if (!entry?.isFile())
    throw new Error(`INI file is missing or unsafe: ${path}`)
  const bytes = await readFile(path)
  try {
    const { text: contents, encoding } = decodeIni(bytes)
    return { contents, encoding, revision: hash(bytes), mode: entry.mode }
  } catch (cause) {
    throw new Error(`Unsupported INI encoding: ${path}`, { cause })
  }
}

function describeIni(
  path: string,
  revision: string,
  { sections }: ReturnType<typeof parseIni>,
): GoldbergIniFile {
  return {
    path,
    revision,
    sections: sections
      .filter(
        ({ name, comments, fields }) =>
          name || comments.length || fields.length,
      )
      .map(({ name, comments, fields }) => ({
        name,
        comments,
        fields: fields.map(({ line, key, value, comments }) => ({
          line,
          key,
          value,
          comments,
        })),
      })),
  }
}

function hash(contents: Buffer) {
  return createHash('sha256').update(contents).digest('hex')
}

function changedFile() {
  return new Error(
    'This INI file changed on disk. Reload it before saving again.',
  )
}
