import { z } from 'zod'

import { steamIdSchema } from '../../types/schemas.ts'
import { networkFetch, type Fetcher } from '../shared/network-diagnostics.ts'

// Use Electrobun's default RPC deadline for suggestions, but enforce it on the fetch.
const STORE_SEARCH_TIMEOUT_MS = 1_000

const responseSchema = z.object({ items: z.array(z.unknown()) })
const itemSchema = z.object({
  type: z.literal('app'),
  id: steamIdSchema,
  name: z.string().trim().min(1),
  tiny_image: z
    .url({ protocol: /^https$/u })
    .nullable()
    .catch(null),
})

export async function searchStoreApps(
  term: string,
  fetcher: Fetcher = networkFetch,
) {
  // Keep the Store's undocumented search response at this boundary.
  const url = new URL('https://store.steampowered.com/api/storesearch/')
  url.searchParams.set('term', term)
  // The endpoint returns no matches without a Store country.
  url.searchParams.set('cc', 'US')
  const response = await fetcher(url, {
    signal: AbortSignal.timeout(STORE_SEARCH_TIMEOUT_MS),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Steam Store search returned HTTP ${response.status}`)
  }

  const { items } = responseSchema.parse(await response.json())
  const apps = new Map<
    number,
    { appId: number; name: string; thumbnailUrl: string | null }
  >()
  for (const raw of items) {
    const item = itemSchema.safeParse(raw)
    if (!item.success) continue
    const { id, name, tiny_image: thumbnailUrl } = item.data
    apps.set(id, { appId: id, name, thumbnailUrl })
  }
  return [...apps.values()]
}
