import { z } from 'zod'
import { goldbergDlcIdSchema } from '../../types/goldberg.ts'
import { parseIni } from './ini.ts'
import { readSavedSettingsFile } from './saved-settings.ts'

export const dlcCatalogFile = '.kalamata-dlcs.json'
export const dlcSection = 'app::dlcs'
const catalogSchema = z.record(
  goldbergDlcIdSchema,
  z.string().regex(/^[^\r\n\0]*$/u),
)

export async function readDlcCatalog(directory: string) {
  const contents = await readSavedSettingsFile(directory, dlcCatalogFile)
  return new Map<string, string>(
    contents === undefined
      ? []
      : Object.entries(catalogSchema.parse(JSON.parse(contents))),
  )
}

export function dlcFields({ sections }: ReturnType<typeof parseIni>) {
  return sections.flatMap(({ name, fields }) =>
    name.toLowerCase() === dlcSection
      ? fields.filter(({ key }) => goldbergDlcIdSchema.safeParse(key).success)
      : [],
  )
}
