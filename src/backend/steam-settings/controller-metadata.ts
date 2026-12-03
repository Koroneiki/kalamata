import { z } from 'zod'
import type { Fetcher } from '../shared/network-diagnostics.ts'
import type { SteamSession } from '../steam/steam-session.ts'
import type { AppMetadata } from './app-metadata.ts'
import { parseControllerVdf } from './controller-vdf.ts'
import { fetchSteamFile } from './steam-fetch.ts'

const xboxTypes = new Map([
  ['controller_xbox360', 'XBOX360'],
  ['controller_xboxone', 'XBOXONE'],
])
const preferredTypes = [...xboxTypes.keys(), '']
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
      .refine((value) => {
        const url = new URL(value)
        return !url.username && !url.password && !url.port
      }),
  })
  .optional()
  .catch(undefined)
const publishedFiles = z.record(z.string(), publicFile)

function controllerCandidates(app: AppMetadata) {
  const details = app.config.steamcontrollerconfigdetails
  const legacyLists = [
    app.config.steamcontrollerconfigfileids,
    app.steamcontrollerconfigfileids,
  ]
  const legacyIds = new Set(legacyLists.flatMap((ids) => ids ?? []))
  const ids = new Set([...Object.keys(details ?? {}), ...legacyIds])
  let incomplete = details === null || legacyLists.includes(null)
  const candidates: Array<{ id: string; type: string }> = []
  for (const id of ids) {
    if (!validPublishedFileId(id)) {
      incomplete = true
      continue
    }
    const entry = details?.[id]
    if (entry === null) incomplete = true
    const type = candidateType(entry, legacyIds.has(id))
    if (type !== undefined) candidates.push({ id, type })
  }
  return {
    incomplete,
    candidates: candidates.sort(
      (left, right) =>
        preferredTypes.indexOf(left.type) - preferredTypes.indexOf(right.type),
    ),
  }
}

function candidateType(
  detail:
    | NonNullable<AppMetadata['config']['steamcontrollerconfigdetails']>[string]
    | undefined,
  legacy: boolean,
) {
  if (!detail) return legacy ? '' : undefined
  const type = detail.controller_type.toLowerCase()
  if (!xboxTypes.has(type)) return
  const branches = detail.enabled_branches
  if (
    !branches ||
    branches.some((name) => publicBranches.has(name.toLowerCase()))
  )
    return type
}

function validPublishedFileId(id: string) {
  return /^[1-9]\d{0,19}$/u.test(id) && BigInt(id) <= 0xffffffffffffffffn
}

export interface ControllerMapping {
  type: string
  actionSets: ReadonlyMap<string, string>
}

interface ControllerSettings {
  mapping?: ControllerMapping
  warnings: string[]
}

export async function loadControllerSettings(
  app: AppMetadata,
  session: Pick<SteamSession, 'getClient'>,
  fetcher: Fetcher,
): Promise<ControllerSettings> {
  const { candidates, incomplete } = controllerCandidates(app)
  const warnings: string[] = []
  if (!candidates.length) {
    if (incomplete)
      return { warnings: ['Steam returned incomplete controller metadata.'] }
    warnings.push(
      'No public Xbox 360 or Xbox One controller mapping is listed for this app.',
    )
    return { mapping: { type: 'XBOX360', actionSets: new Map() }, warnings }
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
    return { warnings }
  }

  // GBE has one set of files for XInput, so use the first usable layout
  // instead of mixing bindings from competing defaults.
  for (const { id, type } of candidates) {
    const mapping = await tryController(id, type, files[id], warnings, fetcher)
    if (mapping) return { mapping, warnings }
  }
  return { warnings }
}

async function tryController(
  id: string,
  advertisedType: string,
  file: z.infer<typeof publicFile>,
  warnings: string[],
  fetcher: Fetcher,
) {
  try {
    if (!file) throw new Error('Steam did not expose a public download')
    const response = await fetchSteamFile(fetcher, file.file_url)
    const parsed = parseControllerVdf(await response.text(), advertisedType)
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
