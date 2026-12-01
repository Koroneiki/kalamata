import { z } from 'zod'
import type { Fetcher } from '../shared/network-diagnostics.ts'
import type { SteamSession } from '../steam/steam-session.ts'
import type { AppMetadata } from './app-metadata.ts'
import { parseControllerVdf } from './controller-vdf.ts'

const xboxTypes = new Map([
  ['controller_xbox360', 'XBOX360'],
  ['controller_xboxone', 'XBOXONE'],
])
const publicBranches = new Set(['default', 'public'])
const publicFile = z
  .object({
    result: z.literal(1),
    visibility: z.literal(0),
    file_url: z
      .url({
        protocol: /^https$/u,
        hostname: /(?:^|\.)(?:steamusercontent\.com|steamstatic\.com)$/u,
      })
      .transform((value) => new URL(value))
      .refine((url) => !url.username && !url.password && !url.port),
  })
  .optional()
  .catch(undefined)
const publishedFiles = z.record(z.string(), publicFile)

function controllerCandidates(app: AppMetadata) {
  const details = app.config.steamcontrollerconfigdetails
  const candidates = Object.entries(details).flatMap(([id, entry]) => {
    const type = entry?.controller_type.toLowerCase() ?? ''
    const enabled =
      entry?.enabled_branches?.some((name) =>
        publicBranches.has(name.toLowerCase()),
      ) ?? true
    return enabled && xboxTypes.has(type) ? [{ id, type }] : []
  })
  const legacyIds = [
    ...new Set([
      ...app.config.steamcontrollerconfigfileids,
      ...app.steamcontrollerconfigfileids,
    ]),
  ]
  for (const id of legacyIds)
    if (!Object.hasOwn(details, id)) candidates.push({ id, type: '' })
  const preferredTypes = [...xboxTypes.keys(), '']
  return candidates
    .filter(
      ({ id }) =>
        /^[1-9]\d{0,19}$/u.test(id) && BigInt(id) <= 0xffffffffffffffffn,
    )
    .sort(
      (left, right) =>
        preferredTypes.indexOf(left.type) - preferredTypes.indexOf(right.type),
    )
}

interface ControllerSettings {
  type: string
  actionSets: ReadonlyMap<string, string>
  warnings: string[]
}

export async function loadControllerSettings(
  app: AppMetadata,
  session: Pick<SteamSession, 'getClient'>,
  fetcher: Fetcher,
): Promise<ControllerSettings> {
  const candidates = controllerCandidates(app)
  const warnings: string[] = []
  const empty = {
    type: 'XBOX360',
    actionSets: new Map<string, string>(),
    warnings,
  }
  if (!candidates.length) {
    warnings.push(
      'No public Xbox 360 or Xbox One controller mapping is listed for this app.',
    )
    return empty
  }

  let files: z.infer<typeof publishedFiles>
  try {
    const client = await session.getClient()
    const response = await client.getPublishedFileDetails(
      candidates.map(({ id }) => id),
    )
    files = publishedFiles.parse(response.files)
  } catch {
    warnings.push('Steam could not provide controller file details.')
    return empty
  }

  // GBE has one set of files for XInput, so use the first usable layout
  // instead of mixing bindings from competing defaults.
  for (const { id, type } of candidates) {
    const mapping = await tryController(id, type, files[id], warnings, fetcher)
    if (mapping) return { ...mapping, warnings }
  }
  return empty
}

async function tryController(
  id: string,
  advertisedType: string,
  file: z.infer<typeof publicFile>,
  warnings: string[],
  fetcher: Fetcher,
) {
  try {
    const vdf = await downloadVdf(file, fetcher)
    const parsed = parseControllerVdf(vdf, advertisedType)
    const type = xboxTypes.get(parsed.type)
    if (!type || !parsed.actionSets.size) {
      warnings.push(
        `Controller mapping ${id} has no supported Xbox action sets.`,
      )
      return
    }

    if (parsed.skipped.size)
      warnings.push(
        `Controller mapping ${id}: omitted ${[...parsed.skipped].join('; ')}.`,
      )
    return { type, actionSets: parsed.actionSets }
  } catch (error) {
    warnings.push(
      `Controller mapping ${id} unavailable: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
}

async function downloadVdf(
  file: z.infer<typeof publicFile>,
  fetcher: Fetcher,
): Promise<string> {
  if (!file) throw new Error('Steam did not expose a public download')
  const response = await fetcher(file.file_url, { redirect: 'error' })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Steam download returned HTTP ${response.status}`)
  }
  return response.text()
}
