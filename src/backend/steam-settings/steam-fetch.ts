import type { Fetcher } from '../shared/network-diagnostics.ts'

export const steamMetadataTimeoutMs = 30_000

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
  throw new Error(
    `Steam returned HTTP ${response.status} for ${new URL(url).pathname}`,
  )
}
