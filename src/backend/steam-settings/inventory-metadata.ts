import { EResult } from 'steam-session'
import {
  CInventory_GetItemDefMeta_Request,
  CInventory_GetItemDefMeta_Response,
} from 'steam-user/protobufs/generated/_load.js'
import { z } from 'zod'
import type { Fetcher } from '../shared/network-diagnostics.ts'
import type { SteamSession } from '../steam/steam-session.ts'
import { fetchSteamFile } from './steam-fetch.ts'

const serviceMethodResponse = 147
const serviceMethodCallFromClient = 151
const inventoryMetaTimeoutMs = 30_000 // Same network budget as public metadata.
const itemId = z
  .union([
    z.string().regex(/^[1-9]\d*$/u),
    z.int().positive().transform(String),
  ])
  .refine((id) => Number(id) <= 0x7fff_ffff)
const definition = z
  .object({
    appid: z.union([z.string(), z.int().transform(String)]).optional(),
    itemdefid: itemId,
  })
  // VS26 reads definition properties as strings, including numbers and booleans.
  .catchall(
    z.union([z.string(), z.json().transform((value) => JSON.stringify(value))]),
  )
const archive = z.array(definition)

export async function loadInventorySettings(
  appId: number,
  session: Pick<SteamSession, 'getClient'>,
  fetcher: Fetcher,
) {
  const warnings: string[] = []
  try {
    const digest = await inventoryDigest(appId, await session.getClient())
    if (!digest) return { warnings }

    const url = new URL(
      'https://api.steampowered.com/IGameInventory/GetItemDefArchive/v1/',
    )
    url.searchParams.set('appid', String(appId))
    url.searchParams.set('digest', digest)
    const response = await fetchSteamFile(fetcher, url.href)
    // Steam's archive JSON can end with a NUL byte.
    const items = archive.safeParse(
      JSON.parse((await response.text()).replace(/\0+$/u, '')),
    )
    if (!items.success) throw new Error('Invalid inventory definition archive')
    const definitions = inventoryDefinitions(appId, items.data)
    const defaults = Object.fromEntries(
      [...definitions.keys()].map((id) => [id, { quantity: 1 }]),
    )
    return {
      json: definitions.size
        ? `${JSON.stringify(Object.fromEntries(definitions), null, 2)}\n`
        : undefined,
      defaultItemsJson: `${JSON.stringify(defaults, null, 2)}\n`,
      warnings,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    warnings.push(`Steam inventory definitions unavailable: ${message}`)
  }
  return { warnings }
}

function inventoryDefinitions(appId: number, items: z.infer<typeof archive>) {
  const definitions = new Map<string, z.infer<typeof definition>>()
  for (const item of items) {
    const id = item.itemdefid
    if (item.appid !== undefined && item.appid !== String(appId))
      throw new Error(
        `Inventory definition ${id} does not match AppID ${appId}`,
      )
    if (definitions.has(id))
      throw new Error(`Duplicate inventory definition ${id}`)
    definitions.set(id, item)
  }
  return definitions
}

async function inventoryDigest(
  appId: number,
  client: Awaited<ReturnType<SteamSession['getClient']>>,
) {
  // steam-user 5.3 includes the messages but does not register this unified method.
  if (!('_send' in client) || !(client._send instanceof Function))
    throw new Error('Steam client does not support inventory requests')

  const payload = CInventory_GetItemDefMeta_Request.encode({
    appid: appId,
  }).finish()
  const response = Promise.withResolvers<string | undefined>()
  const deadline = setTimeout(
    () => response.reject(new Error('Inventory metadata request timed out')),
    inventoryMetaTimeoutMs,
  )
  try {
    client._send(
      {
        msg: serviceMethodCallFromClient,
        proto: { target_job_name: 'Inventory.GetItemDefMeta#1' },
      },
      Buffer.from(payload),
      (
        body: { toBuffer(): Buffer },
        header: { msg: number; proto?: { eresult?: number } },
      ) => {
        try {
          if (header.msg !== serviceMethodResponse)
            throw new Error('Unexpected inventory metadata response')
          const result = header.proto?.eresult
          // Steam also uses AccessDenied for apps without a public catalog.
          if (result === EResult.AccessDenied)
            return response.resolve(undefined)
          if (result !== EResult.OK)
            throw new Error(
              `Inventory metadata request failed (result ${result ?? 'unknown'})`,
            )
          response.resolve(
            CInventory_GetItemDefMeta_Response.decode(body.toBuffer()).digest ||
              undefined,
          )
        } catch (error) {
          response.reject(error)
        }
      },
    )
    return await response.promise
  } finally {
    clearTimeout(deadline)
  }
}
