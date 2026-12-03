import { z } from 'zod'
import { networkFetch, type Fetcher } from '../shared/network-diagnostics.ts'
import { steamIdSchema } from '../../types/schemas.ts'

const STORE_BROWSE_URL =
  'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/'

export class StoreBrowseClient {
  constructor(private readonly fetcher: Fetcher = networkFetch) {}

  async getPackageIds(
    appIds: number[],
    countryCode = 'US',
  ): Promise<Map<number, number[]>> {
    const items = await this.getItems(
      appIds,
      { country_code: countryCode },
      {
        include_all_purchase_options: true,
      },
      usableStoreItemSchema,
    )
    const result = new Map<number, number[]>()
    for (const item of items) {
      const packageIds = [
        ...new Set(
          item.purchase_options.flatMap(({ packageid }) =>
            packageid === undefined ? [] : [packageid],
          ),
        ),
      ]
      if (packageIds.length) result.set(item.appid, packageIds)
    }
    return result
  }

  async getAppNames(appIds: number[], signal: AbortSignal) {
    const items = await this.getItems(
      appIds,
      { country_code: 'US', language: 'english' },
      {},
      namedStoreItemSchema,
      signal,
    )
    return new Map(items.map(({ appid, name }) => [appid, name]))
  }

  private async getItems<Item extends { appid: number }>(
    appIds: number[],
    context: { country_code: string; language?: string },
    dataRequest: { include_all_purchase_options?: boolean },
    itemSchema: z.ZodType<Item>,
    signal?: AbortSignal,
  ) {
    const url = new URL(STORE_BROWSE_URL)
    url.searchParams.set(
      'input_json',
      JSON.stringify({
        ids: appIds.map((appid) => ({ appid })),
        context,
        data_request: dataRequest,
      }),
    )
    const response = await this.fetcher(url, signal && { signal })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const status = Number.isFinite(response.status)
        ? `HTTP ${response.status}`
        : 'a failure without an HTTP status'
      throw new Error(`Steam StoreBrowse returned ${status}`)
    }

    const parsed = responseSchema.safeParse(await response.json())
    if (!parsed.success)
      throw new Error('Steam StoreBrowse returned invalid product information')

    const requested = new Set(appIds)
    const items: Item[] = []
    for (const rawItem of parsed.data.response.store_items) {
      const item = itemSchema.safeParse(rawItem)
      if (item.success && requested.has(item.data.appid)) items.push(item.data)
    }
    return items
  }
}

const purchaseOptionSchema = z.looseObject({
  packageid: steamIdSchema.optional(),
  bundleid: steamIdSchema.optional(),
})
const usableStoreItemSchema = z.looseObject({
  appid: steamIdSchema,
  success: z.literal(1),
  visible: z.literal(true),
  is_free: z.literal(false).optional(),
  unvailable_for_country_restriction: z.literal(false).optional(),
  purchase_options: z.array(purchaseOptionSchema).optional().default([]),
})
const namedStoreItemSchema = z.object({
  appid: steamIdSchema,
  success: z.literal(1),
  name: z.string().trim().min(1),
})
const responseSchema = z.object({
  response: z.object({
    store_items: z.array(z.unknown()),
  }),
})
