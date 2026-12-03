import type { Fetcher } from '../shared/network-diagnostics.ts'

export const steamMetadataTimeoutMs = 30_000

export class SteamFileHttpError extends Error {
  constructor(
    readonly status: number,
    url: string,
  ) {
    super(`Steam returned HTTP ${status} for ${new URL(url).pathname}`)
  }
}

export async function fetchSteamFile(
  fetcher: Fetcher,
  url: string,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(steamMetadataTimeoutMs)
  const response = await fetcher(url, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  })
  if (response.ok) return response
  await response.body?.cancel()
  throw new SteamFileHttpError(response.status, url)
}
