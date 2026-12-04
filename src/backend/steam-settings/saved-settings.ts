import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeIni } from '../filesystem/ini-encoding.ts'

export async function readSavedSettingsFile(
  directory: string,
  filename: string,
) {
  const path = join(directory, filename)
  if ((await lstat(path, { throwIfNoEntry: false }))?.isFile())
    return readFile(path, 'utf8')
}

export async function readSavedIni(directory: string, filename: string) {
  const path = join(directory, filename)
  if ((await lstat(path, { throwIfNoEntry: false }))?.isFile())
    return decodeIni(await readFile(path))
}

export function savedIniSection(ini: string, name: string) {
  const heading = `[${name}]`
  return ini
    .split(/(?=^[ \t]*\[)/mu)
    .map((section) => section.trim().split(/\r?\n/u))
    .find(([firstLine]) => firstLine?.trim().toLowerCase() === heading)
}
