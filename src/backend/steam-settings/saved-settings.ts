import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function readSavedSettingsFile(
  directory: string,
  filename: string,
) {
  const path = join(directory, filename)
  if ((await lstat(path, { throwIfNoEntry: false }))?.isFile())
    return readFile(path, 'utf8')
}

export function savedIniSection(ini: string, name: string) {
  const heading = `[${name}]`
  return ini
    .split(/(?=^[ \t]*\[)/mu)
    .map((section) => section.trim().split(/\r?\n/u))
    .find(([firstLine]) => firstLine?.trim().toLowerCase() === heading)
}
