import { readFile } from 'node:fs/promises'

export async function readBuildHistorySelection(
  pick: () => Promise<string[]>,
): Promise<string | null> {
  const [path] = await pick()
  return path ? readFile(path, 'utf8') : null
}
