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
import { parseStatsSchema } from '../steam-settings/stats-metadata.ts'
import { requestSteamJob, SteamJobTimeoutError } from './steam-job.ts'
import { createSteamUser } from './steam-session.ts'
import { loadTopOwners, parseTopOwnerIds } from './top-owners.ts'

// steam-user 5.3 doesn't register these protobufs. Use its existing job routing.
const clientGetUserStats = 818
const clientGetUserStatsResponse = 819
const ownerRequestTimeoutMs = 5_000 // GSE's per-owner wait for this message.
const steamStatsTimeoutMs = 30_000 // Same network budget as public metadata.
const rejectedLogonError = z.object({
  eresult: z.literal([
    EResult.InvalidPassword,
    EResult.AccessDenied,
    EResult.Revoked,
    EResult.Expired,
    EResult.InvalidSignature,
  ]),
})

export async function fetchSignedInStatsSchema(
  appId: number,
  refreshToken: string,
  sessionSignal: AbortSignal,
) {
  const schema = await requestStatsSchema(
    appId,
    refreshToken,
    sessionSignal,
  ).catch((error) => {
    if (sessionSignal.aborted)
      throw new Error('The saved Steam session was closed.')
    if (rejectedLogonError.safeParse(error).success)
      throw new Error(
        'Steam rejected the saved session. Sign out and sign in again.',
      )
    throw new Error('Could not retrieve the stats schema from Steam.')
  })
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
    return await requestPublicOwnerSchema(client, appId, steamId, signal)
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

async function requestPublicOwnerSchema(
  client: SteamUser,
  appId: number,
  steamId: string,
  signal: AbortSignal,
) {
  const lookup = new AbortController()
  const lookupSignal = AbortSignal.any([signal, lookup.signal])
  const topOwners = loadTopOwners(lookupSignal)
    .then(parseTopOwnerIds)
    .catch(() => [])
  try {
    const reviewers = new Set(await loadReviewers(appId, lookupSignal))
    reviewers.delete(steamId)
    const seen = new Set([steamId, ...reviewers])
    const otherOwners = topOwners.then((owners) =>
      owners.filter((owner) => !seen.has(owner)),
    )
    const ownerSearch = AbortSignal.any([
      signal,
      AbortSignal.timeout(steamStatsTimeoutMs),
    ])
    for (const batch of [reviewers, otherOwners]) {
      for (const owner of await batch) {
        const schema = await requestOwnerSchema(
          client,
          appId,
          owner,
          ownerSearch,
        )
        if (schema) return schema
      }
    }
    signal.throwIfAborted()
  } finally {
    lookup.abort()
  }
}

async function loadReviewers(appId: number, signal: AbortSignal) {
  try {
    const response = await fetchSteamFile(
      networkFetch,
      `https://steamcommunity.com/app/${appId}/reviews/?browsefilter=toprated`,
      signal,
    )
    const $ = load(await response.text())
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
  } catch {
    return []
  }
}

async function requestOwnerSchema(
  client: SteamUser,
  appId: number,
  owner: string,
  signal: AbortSignal,
) {
  const gameId = String(appId)
  const payload = CMsgClientGetUserStats.encode({
    game_id: gameId,
    crc_stats: 0,
    schema_local_version: -1,
    steam_id_for_user: owner,
  }).finish()

  try {
    return await requestSteamJob(
      client,
      {
        header: { msg: clientGetUserStats, proto: {} },
        payload,
        timeoutMs: ownerRequestTimeoutMs,
        signal,
      },
      (body, header) => {
        if (header.msg !== clientGetUserStatsResponse) return
        try {
          const response = CMsgClientGetUserStatsResponse.toObject(
            CMsgClientGetUserStatsResponse.decode(body),
            { longs: String },
          )
          if (response.game_id === gameId && response.schema?.length)
            return parseStatsSchema(appId, Buffer.from(response.schema))
        } catch {
          // A malformed schema from one owner does not rule out the others.
          return undefined
        }
      },
    )
  } catch (error) {
    if (!(error instanceof SteamJobTimeoutError)) throw error
  }
}
