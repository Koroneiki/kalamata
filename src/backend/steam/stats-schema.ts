import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import type SteamUser from 'steam-user'
import {
  CMsgClientGetUserStats,
  CMsgClientGetUserStatsResponse,
} from 'steam-user/protobufs/generated/_load.js'
import { load } from 'cheerio/slim'
import { z } from 'zod'
import { EResult } from 'steam-session'
import { networkFetch } from '../shared/network-diagnostics.ts'
import { fetchSteamFile } from '../steam-settings/steam-fetch.ts'
import { createSteamUser } from './steam-session.ts'
import { loadTopOwners, parseTopOwnerIds } from './top-owners.ts'

// steam-user 5.3 doesn't register these protobufs. Use its existing job routing.
const clientGetUserStats = 818
const clientGetUserStatsResponse = 819
const ownerRequestTimeoutMs = 5_000 // GSE's per-owner wait for this message.
const steamStatsTimeoutMs = 30_000 // Same network budget as public metadata.
const steamError = z.object({ eresult: z.number() })
const rejectedLogonResults = new Set<number>([
  EResult.InvalidPassword,
  EResult.AccessDenied,
  EResult.Revoked,
  EResult.Expired,
  EResult.InvalidSignature,
])

export async function fetchSignedInStatsSchema(
  appId: number,
  refreshToken: string,
  sessionSignal: AbortSignal,
): Promise<Buffer> {
  let schema: Buffer | undefined
  try {
    schema = await requestStatsSchema(appId, refreshToken, sessionSignal)
  } catch (error) {
    if (sessionSignal.aborted)
      throw new Error('The saved Steam session was closed.')
    const result = steamError.safeParse(error).data?.eresult ?? EResult.Fail
    if (rejectedLogonResults.has(result))
      throw new Error(
        'Steam rejected the saved session. Sign out and sign in again.',
      )
    throw new Error('Could not retrieve the stats schema from Steam.')
  }
  if (!schema)
    throw new Error('Steam did not expose a stats schema for this game.')
  return schema
}

async function requestStatsSchema(
  appId: number,
  refreshToken: string,
  sessionSignal: AbortSignal,
) {
  sessionSignal.throwIfAborted()
  const client = await createSteamUser()
  const connection = new AbortController()
  const onDisconnect = () => connection.abort()
  client.on('error', onDisconnect)
  client.on('disconnected', onDisconnect)
  try {
    await logOn(client, refreshToken, sessionSignal)
    const steamId = client.steamID?.getSteamID64()
    if (!steamId) throw new Error('Steam logon did not return an account.')
    const signal = AbortSignal.any([sessionSignal, connection.signal])
    const ownSchema = await requestOwnerSchema(client, appId, steamId, signal)
    if (ownSchema) return ownSchema

    // Like GSE, fall back to public owner candidates when the account hasn't played the game.
    const owners = await findPublicOwners(appId, signal)
    const ownerSearch = AbortSignal.any([
      signal,
      AbortSignal.timeout(steamStatsTimeoutMs),
    ])
    owners.delete(steamId)
    for (const owner of owners) {
      const schema = await requestOwnerSchema(client, appId, owner, ownerSearch)
      if (schema) return schema
    }
    return undefined
  } finally {
    client.logOff()
  }
}

async function logOn(
  client: SteamUser,
  refreshToken: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const loggedOn = once(client, 'loggedOn', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(steamStatsTimeoutMs)]),
  })
  // Avoid kicking another Steam client logged in as this account on the same host.
  client.logOn({ refreshToken, logonID: randomInt(1, 0x1_0000_0000) })
  await loggedOn
}

async function findPublicOwners(appId: number, signal: AbortSignal) {
  const [owners, reviewers] = await Promise.all([
    loadTopOwners(signal)
      .then(parseTopOwnerIds)
      .catch(() => []),
    fetchSteamFile(
      networkFetch,
      `https://steamcommunity.com/app/${appId}/reviews/?browsefilter=toprated`,
      signal,
    )
      .then((response) => response.text())
      .then((html) => {
        const $ = load(html)
        return $('.apphub_CardContentAuthorName a')
          .toArray()
          .flatMap((link) => {
            const href = $(link).attr('href')
            return (
              /^https:\/\/steamcommunity\.com\/profiles\/(\d{17})\/?$/u.exec(
                href ?? '',
              )?.[1] ?? []
            )
          })
      })
      .catch(() => []),
  ])
  signal.throwIfAborted()
  return new Set([...reviewers, ...owners])
}

function requestOwnerSchema(
  client: SteamUser,
  appId: number,
  owner: string,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  signal.throwIfAborted()
  if (!('_send' in client) || !(client._send instanceof Function))
    throw new Error('Steam client does not support stats requests.')
  const send = client._send.bind(client)
  const gameId = String(appId)
  const payload = CMsgClientGetUserStats.encode({
    game_id: gameId,
    crc_stats: 0,
    schema_local_version: -1,
    steam_id_for_user: owner,
  }).finish()

  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => finish(), ownerRequestTimeoutMs)
    function cancel() {
      cleanup()
      reject(signal.reason)
    }
    function cleanup() {
      clearTimeout(deadline)
      signal.removeEventListener('abort', cancel)
    }
    function finish(schema?: Buffer) {
      cleanup()
      resolve(schema)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      send(
        { msg: clientGetUserStats, proto: {} },
        Buffer.from(payload),
        (body: { toBuffer(): Buffer }, header: { msg: number }) => {
          if (header.msg !== clientGetUserStatsResponse) return finish()
          try {
            const response = CMsgClientGetUserStatsResponse.toObject(
              CMsgClientGetUserStatsResponse.decode(body.toBuffer()),
              { longs: String },
            )
            finish(
              response.game_id === gameId && response.schema?.length
                ? Buffer.from(response.schema)
                : undefined,
            )
          } catch {
            finish()
          }
        },
      )
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}
