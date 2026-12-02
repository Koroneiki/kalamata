import { load } from 'cheerio/slim'
import { decode as decodeJpeg } from 'jpeg-js'
import { PNG } from 'pngjs'
import { z } from 'zod'
import type { Fetcher } from '../shared/network-diagnostics.ts'
import { fetchSteamFile, SteamFileHttpError } from './steam-fetch.ts'

export const achievementImagesPath = 'img'

// Match the GSE tools' Steam asset pool.
const iconDownloadConcurrency = 20

const iconName = z
  .string()
  .max(255)
  // Steam supplies filenames, not paths. Use only names that also work on Windows.
  .regex(
    /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.)[a-z0-9_-][a-z0-9_.-]*\.(?:jpe?g|png)$/iu,
  )
  .or(z.literal(''))
  .optional()
const publicAchievement = z.object({
  internal_key: z
    .union([
      z.int().nonnegative().transform(String),
      z.string().regex(/^\d+$/u),
    ])
    .optional()
    .catch(undefined),
  api_name: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  hidden: z.boolean(),
  icon_achieved: iconName,
  icon_unachieved: iconName,
})
const pageState = z.object({
  renderContext: z.object({ queryData: z.string() }),
})
const queryState = z.object({
  queries: z.array(
    z.object({
      queryKey: z.array(z.unknown()),
      state: z.object({ data: z.unknown() }),
    }),
  ),
})
const achievementSchema = z.object({
  appid: z.number(),
  groups: z.array(z.object({ achievements: z.array(publicAchievement) })),
})
const percentage = z
  .union([
    z.number(),
    z
      .string()
      .regex(/^\d+(?:\.\d+)?$/u)
      .transform(Number),
  ])
  .pipe(z.number().min(0).max(100))
const globalPercentages = z.object({
  achievementpercentages: z.object({
    achievements: z.array(z.object({ name: z.string(), percent: percentage })),
  }),
})
const communityPercentages = z.object({
  percentages: z.record(z.string(), percentage.optional().catch(undefined)),
})

export interface AchievementFiles {
  entries: Array<{
    name: string
    displayName: string
    description?: string
    hidden: '0' | '1'
    icon: string
    icon_gray: string
    unlock_percentage?: number
  }>
  images: ReadonlyMap<string, Uint8Array>
}

export const achievementTranslations = z
  .record(z.string(), z.string())
  .refine((translations) => Object.keys(translations).length > 0)

export async function loadAchievementSettings(appId: number, fetcher: Fetcher) {
  const warnings: string[] = []
  let files: AchievementFiles | undefined
  try {
    const url = `https://steamcommunity.com/achievements/${appId}?l=english`
    const response = await fetchSteamFile(fetcher, url)
    const { achievements, embeddedRates } = parseAchievements(
      await response.text(),
      appId,
    )
    // An empty schema supersedes the prior files; only an unavailable one preserves them.
    if (!achievements.length) return { files: null, warnings }
    const refresh = new AbortController()
    const [{ images, missing }, percentages] = await Promise.all([
      downloadAchievementImages(appId, achievements, fetcher, refresh),
      loadPercentages(appId, fetcher, refresh.signal),
    ]).finally(() => refresh.abort())
    if (missing)
      warnings.push(
        `Missing Steam achievement images replaced with placeholders: ${missing}.`,
      )
    const entries: AchievementFiles['entries'] = achievements.map(
      (achievement) => ({
        name: achievement.api_name,
        displayName: achievement.name,
        description: achievement.description,
        hidden: achievement.hidden ? '1' : '0',
        icon: imagePath(images, achievement.icon_achieved, 'unlocked'),
        icon_gray: imagePath(images, achievement.icon_unachieved, 'locked'),
        unlock_percentage:
          percentages?.get(achievement.api_name) ??
          embeddedRates[achievement.internal_key ?? ''],
      }),
    )
    if (
      !percentages &&
      entries.some((entry) => entry.unlock_percentage === undefined)
    )
      warnings.push('Steam global achievement unlock rates unavailable.')
    files = { entries, images }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    warnings.push(`Achievement files unavailable: ${reason}`)
  }
  return { files, warnings }
}

// Bundled 32px padlock and checkmark placeholders keep missing art usable offline.
const defaultIcons = {
  locked: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgAQMAAABJtOi3AAAABlBMVEUtND7U2uLlUw3eAAAAH0lEQVR4nGNgIALY/0EhLGRwEP//oxD/6jEJNCUEAQCFNhc+7CrHxAAAAABJRU5ErkJggg==',
    'base64',
  ),
  unlocked: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgAQMAAABJtOi3AAAABlBMVEUWVmXW9+nAbAE3AAAAN0lEQVR4nGNgoAw0ADEjiGBuYGBkYAdx+IDEARmg0AMLIFFQACQsHgAJ2QNAgh+klh2kk4ko8wH/wwd+evLVEwAAAABJRU5ErkJggg==',
    'base64',
  ),
}

function imagePath(
  images: Map<string, Uint8Array>,
  filename: string | undefined,
  fallback: keyof typeof defaultIcons,
) {
  if (filename && images.has(filename))
    return `${achievementImagesPath}/${filename}`
  // Steam icon names cannot begin with `~`, so the placeholders cannot collide.
  const name = `~default-${fallback}.png`
  images.set(name, defaultIcons[fallback])
  return `${achievementImagesPath}/${name}`
}

function parseAchievements(html: string, appId: number) {
  // Only the inert server-rendered JSON has the API names; the visible HTML doesn't.
  const script = load(html)('script#valve-ssr-data[type="application/json"]')
  if (!script.length)
    throw new Error('Steam did not expose a public achievement schema')
  const page = pageState.parse(JSON.parse(script.text()))
  const { queries } = queryState.parse(JSON.parse(page.renderContext.queryData))
  const appQueries = new Map(
    queries
      .filter(
        ({ queryKey: [type, id] }) => type === 'achievements' && id === appId,
      )
      .map(({ queryKey, state }) => [queryKey[2], state.data]),
  )
  const { appid, groups } = achievementSchema.parse(appQueries.get('schema_v2'))
  if (appid !== appId) throw new Error('Steam returned a different AppID')
  const achievements = groups.flatMap(({ achievements }) => achievements)
  const names = new Set(
    achievements.map(({ api_name }) => api_name.toLowerCase()),
  )
  if (names.size !== achievements.length)
    throw new Error('Steam returned duplicate achievement names')
  const rates = communityPercentages.safeParse(
    appQueries.get('globalpercentages'),
  )
  return { achievements, embeddedRates: rates.data?.percentages ?? {} }
}

async function loadPercentages(
  appId: number,
  fetcher: Fetcher,
  signal: AbortSignal,
) {
  const percentages = new Map<string, number>()
  try {
    const url = `https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/?gameid=${appId}`
    const response = await fetchSteamFile(fetcher, url, signal)
    const data = globalPercentages.parse(await response.json())
    for (const { name, percent } of data.achievementpercentages.achievements)
      percentages.set(name, percent)
    return percentages
  } catch {
    return undefined
  }
}

async function downloadAchievementImages(
  appId: number,
  achievements: z.infer<typeof publicAchievement>[],
  fetcher: Fetcher,
  controller: AbortController,
) {
  const filenames = new Set<string>()
  for (const { icon_achieved, icon_unachieved } of achievements) {
    if (icon_achieved) filenames.add(icon_achieved)
    if (icon_unachieved) filenames.add(icon_unachieved)
  }
  if (
    new Set([...filenames].map((name) => name.toLowerCase())).size !==
    filenames.size
  )
    throw new Error('Steam returned conflicting achievement icon filenames')

  const pending = filenames.values()
  const images = new Map<string, Uint8Array>()
  async function downloadIcons() {
    for (const filename of pending) {
      controller.signal.throwIfAborted()
      const url = `https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/${appId}/${filename}`
      try {
        const response = await fetchSteamFile(fetcher, url, controller.signal)
        const bytes = Buffer.from(await response.arrayBuffer())
        validateIcon(filename, bytes)
        images.set(filename, bytes)
      } catch (error) {
        // Missing art is permanent; a transient failure should keep the last good refresh.
        if (
          error instanceof SteamFileHttpError &&
          (error.status === 404 || error.status === 410)
        )
          continue
        throw error
      }
    }
  }
  const downloads = Array.from(
    { length: Math.min(filenames.size, iconDownloadConcurrency) },
    downloadIcons,
  )
  try {
    await Promise.all(downloads)
    return { images, missing: filenames.size - images.size }
  } catch (error) {
    controller.abort()
    await Promise.allSettled(downloads)
    throw error
  }
}

function validateIcon(filename: string, bytes: Buffer) {
  try {
    if (filename.toLowerCase().endsWith('.png')) PNG.sync.read(bytes)
    else decodeJpeg(bytes, { formatAsRGBA: false, tolerantDecoding: false })
  } catch (cause) {
    throw new Error(`Invalid image for ${filename}`, { cause })
  }
}
