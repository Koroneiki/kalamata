import { readFile, writeFile } from 'node:fs/promises'
import { decodeIni, encodeIni } from '../filesystem/ini-encoding.ts'

interface ColdClientLoaderValues {
  executableRelativePath: string
  appId: number
  launchArguments: string
}

export interface ColdClientLoaderIniValues {
  Exe: string
  ExeCommandLine: string
  AppId: string
  DllsToInjectFolder: string
}

const keys = ['Exe', 'ExeCommandLine', 'AppId', 'DllsToInjectFolder'] as const
type IniKey = (typeof keys)[number]

export async function updateColdClientLoaderIni(
  path: string,
  values: ColdClientLoaderValues,
): Promise<void> {
  for (const value of [values.executableRelativePath, values.launchArguments]) {
    if (/[\0\r\n]/u.test(value)) {
      throw new Error('ColdClient loader values must fit on one line')
    }
  }

  const source = await readFile(path)
  const decoded = decodeIni(source)
  const newline = decoded.text.includes('\r\n') ? '\r\n' : '\n'
  const trailingNewline = decoded.text.endsWith('\n')
  const replacements = {
    Exe: `..\\${values.executableRelativePath.replaceAll('/', '\\')}`,
    ExeCommandLine: values.launchArguments,
    AppId: String(values.appId),
    DllsToInjectFolder: 'extra_dlls',
  } satisfies Record<IniKey, string>
  const seen = new Set<string>()
  const lines = decoded.text.split(/\r?\n/u)
  if (trailingNewline) lines.pop()
  const updated = lines.map((line) => {
    const match = /^([A-Za-z][A-Za-z0-9]*)=/u.exec(line)
    if (!match || !isIniKey(match[1])) return line
    const key = match[1]
    if (seen.has(key)) throw new Error(`ColdClient loader INI repeats ${key}`)
    seen.add(key)
    return `${key}=${replacements[key]}`
  })
  for (const key of keys) {
    if (!seen.has(key))
      throw new Error(`ColdClient loader INI is missing ${key}`)
  }
  const text = `${updated.join(newline)}${trailingNewline ? newline : ''}`
  await writeFile(path, encodeIni(text, decoded.encoding))
}

export async function readColdClientLoaderIniValues(
  path: string,
): Promise<ColdClientLoaderIniValues> {
  const { text } = decodeIni(await readFile(path))
  const values = new Map<IniKey, string>()
  for (const line of text.split(/\r?\n/u)) {
    const separator = line.indexOf('=')
    if (separator < 0) continue
    const key = line.slice(0, separator)
    if (!isIniKey(key)) continue
    if (values.has(key)) throw new Error(`ColdClient loader INI repeats ${key}`)
    values.set(key, line.slice(separator + 1))
  }
  for (const key of keys) {
    if (!values.has(key))
      throw new Error(`ColdClient loader INI is missing ${key}`)
  }
  return {
    Exe: values.get('Exe')!,
    ExeCommandLine: values.get('ExeCommandLine')!,
    AppId: values.get('AppId')!,
    DllsToInjectFolder: values.get('DllsToInjectFolder')!,
  }
}

function isIniKey(value: string): value is IniKey {
  return keys.some((key) => key === value)
}
