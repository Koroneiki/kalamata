import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  goldbergIniPathSchema,
  type GoldbergIniEdit,
  type GoldbergIniFile,
} from '../../types/goldberg.ts'
import { loaderIniFile } from '../cold-client/managed-inventory.ts'
import { decodeIni, encodeIni } from '../filesystem/ini-encoding.ts'
import {
  dlcCatalogFile,
  dlcFields,
  dlcSection,
  readDlcCatalog,
} from './dlc-ini.ts'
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
      const current = await readConfiguration(root, path)
      return describeIni(path, current.revision, current.ini, current.catalog)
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
  const current = await readConfiguration(root, relative)
  if (current.revision !== revision) throw changedFile()
  const { ini, catalog } = current
  const dlcs = catalog ? dlcFields(ini) : []
  applyValueEdits(ini, new Set(dlcs.map(({ line }) => line)), edits)
  const toggles = edits.filter((edit) => 'appId' in edit)
  const updatedCatalog = toggles.length
    ? applyDlcEdits(ini, catalog, dlcs, toggles)
    : catalog
  const contents = renderIni(ini.bom, ini.lines)
  const bytes = encodeIni(contents, current.encoding)
  const updatedCatalogJson = serializeCatalog(updatedCatalog)
  await publishConfigurationFile(filename, bytes, current.mode, async () => {
    if ((await readConfiguration(root, relative)).revision !== revision)
      throw changedFile()
    // Remember disabled names first. Until the INI is published, active entries still win.
    if (
      updatedCatalogJson !== undefined &&
      updatedCatalogJson !== serializeCatalog(catalog)
    ) {
      await publishConfigurationFile(
        join(dirname(filename), dlcCatalogFile),
        Buffer.from(`${updatedCatalogJson}\n`),
        current.mode,
      )
      if ((await readIni(filename)).revision !== current.fileRevision)
        throw changedFile()
    }
  })
  return describeIni(
    relative,
    configurationRevision(hash(bytes), updatedCatalog),
    parseIni(contents),
    updatedCatalog,
  )
}

type IniDocument = ReturnType<typeof parseIni>
type DlcCatalog = Awaited<ReturnType<typeof readDlcCatalog>>

function applyValueEdits(
  ini: IniDocument,
  dlcLines: ReadonlySet<number>,
  edits: GoldbergIniEdit[],
) {
  const fields = new Map(
    ini.sections.flatMap(({ fields }) =>
      fields.map((field) => [field.line, field] as const),
    ),
  )
  for (const edit of edits) {
    if (!('line' in edit)) continue
    const field = fields.get(edit.line)
    if (!field || dlcLines.has(edit.line)) throw changedFile()
    if (/[\r\n\0]/u.test(edit.value))
      throw new Error('INI values must fit on one line')
    ini.lines[field.line]!.text = replaceIniValue(field, edit.value)
    fields.delete(edit.line)
  }
}

function applyDlcEdits(
  ini: IniDocument,
  catalog: DlcCatalog | undefined,
  dlcs: ReturnType<typeof dlcFields>,
  edits: Extract<GoldbergIniEdit, { appId: string }>[],
) {
  if (!catalog) throw changedFile()
  const toggles = new Map(edits.map(({ appId, enabled }) => [appId, enabled]))
  if (toggles.size !== edits.length) throw new Error('Duplicate DLC edits')

  const remembered = new Map(catalog)
  const active = new Map(dlcs.map(({ key, value }) => [key, value]))
  const removed = new Set(
    dlcs
      .filter(({ key }) => toggles.get(key) === false)
      .map(({ line }) => ini.lines[line]!),
  )
  const added: string[] = []
  for (const [appId, enabled] of toggles) {
    const name = active.get(appId) ?? catalog.get(appId)
    if (name === undefined) throw changedFile()
    if (!enabled) remembered.set(appId, name)
    else if (!active.has(appId)) added.push(`${appId}=${name}`)
  }

  if (added.length) insertDlcLines(ini, added)
  ini.lines = ini.lines.filter((line) => !removed.has(line))
  return remembered
}

function insertDlcLines({ lines, sections }: IniDocument, added: string[]) {
  const section = sections.findLast(
    ({ name }) => name.toLowerCase() === dlcSection,
  )
  const at = section ? section.start + 1 : lines.length
  const ending = lines.find((line) => line.ending)?.ending ?? '\n'
  const preceding = lines[at - 1]
  if (preceding?.ending === '') preceding.ending = ending
  const entries = section ? added : [`[${dlcSection}]`, ...added]
  lines.splice(at, 0, ...entries.map((text) => ({ text, ending })))
}

async function publishConfigurationFile(
  filename: string,
  bytes: Buffer,
  mode: number,
  beforePublish?: () => Promise<void>,
) {
  const temporary = `${filename}.${randomUUID()}.tmp`
  // Publish one file at a time so a failed save never leaves a truncated INI.
  const handle = await open(temporary, 'wx', mode)
  try {
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await beforePublish?.()
    await rename(temporary, filename)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function readConfiguration(root: string, path: string) {
  const filename = join(root, path)
  const current = await readIni(filename)
  const catalog =
    path.toLowerCase() === 'steam_settings/configs.app.ini'
      ? await readDlcCatalog(dirname(filename))
      : undefined
  return {
    ini: parseIni(current.contents),
    catalog,
    encoding: current.encoding,
    mode: current.mode,
    fileRevision: current.revision,
    revision: configurationRevision(current.revision, catalog),
  }
}

function serializeCatalog(catalog: DlcCatalog | undefined) {
  return catalog ? JSON.stringify(Object.fromEntries(catalog)) : undefined
}

function configurationRevision(
  revision: string,
  catalog: DlcCatalog | undefined,
) {
  return catalog
    ? hash(Buffer.from(`${revision}:${serializeCatalog(catalog)}`))
    : revision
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
  ini: IniDocument,
  catalog: DlcCatalog | undefined,
): GoldbergIniFile {
  const entries = catalog ? dlcFields(ini) : []
  const active = new Map(entries.map(({ key, value }) => [key, value]))
  const names = new Map([...(catalog ?? []), ...active])
  const dlcs = [...names.keys()].sort().map((appId) => ({
    appId,
    name: names.get(appId)!,
    enabled: active.has(appId),
  }))
  const dlcLines = new Set(entries.map(({ line }) => line))
  return {
    path,
    revision,
    dlcs,
    sections: ini.sections
      .filter(
        ({ name, comments, fields }) =>
          name || comments.length || fields.length,
      )
      .map(({ name, comments, fields }) => ({
        name,
        comments,
        fields: fields
          .filter(({ line }) => !dlcLines.has(line))
          .map(({ line, key, value, comments }) => ({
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
