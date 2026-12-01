import { load } from 'cheerio/slim'
import { z } from 'zod'
import type { Fetcher } from '../shared/network-diagnostics.ts'

export const achievementImagesPath = 'img/kalamata-achievements'

// Match the GSE tools' Steam asset pool and Kalamata's ColdClient generator deadline.
const iconDownloadConcurrency = 20
const requestTimeoutMs = 30_000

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
  api_name: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional().default(''),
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

export interface AchievementFiles {
  json: string
  images: ReadonlyMap<string, Uint8Array>
}

export async function loadAchievementSettings(appId: number, fetcher: Fetcher) {
  const warnings: string[] = []
  let files: AchievementFiles | undefined
  try {
    const url = `https://steamcommunity.com/achievements/${appId}?l=english`
    const response = await fetchSteamFile(fetcher, url)
    const achievements = parseAchievements(await response.text(), appId)
    // An empty schema supersedes the prior files; only an unavailable one preserves them.
    if (!achievements.length) return { files: null, warnings }
    const images = await downloadAchievementImages(appId, achievements, fetcher)
    const percentages = await loadPercentages(appId, fetcher, warnings)
    const entries = achievements.map((achievement) => ({
      name: achievement.api_name,
      displayName: achievement.name,
      description: achievement.description,
      hidden: achievement.hidden ? '1' : '0',
      icon: imagePath(achievement.icon_achieved),
      icon_gray: imagePath(achievement.icon_unachieved),
      unlock_percentage: percentages.get(achievement.api_name),
    }))
    files = { json: `${JSON.stringify(entries, null, 2)}\n`, images }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    warnings.push(`Achievement files unavailable: ${reason}`)
  }
  return { files, warnings }
}

const imagePath = (filename?: string) =>
  filename ? `${achievementImagesPath}/${filename}` : undefined

function parseAchievements(html: string, appId: number) {
  // Only the inert server-rendered JSON has the API names; the visible HTML doesn't.
  const script = load(html)('script#valve-ssr-data[type="application/json"]')
  if (!script.length)
    throw new Error('Steam did not expose a public achievement schema')
  const page = pageState.parse(JSON.parse(script.text()))
  const { queries } = queryState.parse(JSON.parse(page.renderContext.queryData))
  const schema = queries.find(
    ({ queryKey: [type, id, key] }) =>
      type === 'achievements' && id === appId && key === 'schema_v2',
  )
  const { appid, groups } = achievementSchema.parse(schema?.state.data)
  if (appid !== appId) throw new Error('Steam returned a different AppID')
  const achievements = groups.flatMap(({ achievements }) => achievements)
  const names = new Set(
    achievements.map(({ api_name }) => api_name.toLowerCase()),
  )
  if (names.size !== achievements.length)
    throw new Error('Steam returned duplicate achievement names')
  return achievements
}

async function loadPercentages(
  appId: number,
  fetcher: Fetcher,
  warnings: string[],
) {
  const percentages = new Map<string, number>()
  try {
    const url = `https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/?gameid=${appId}`
    const response = await fetchSteamFile(fetcher, url)
    const data = globalPercentages.parse(await response.json())
    for (const { name, percent } of data.achievementpercentages.achievements)
      percentages.set(name, percent)
  } catch {
    // VS26 treats the rate as optional, so this endpoint can't block the icons and names.
    warnings.push('Steam global achievement unlock rates unavailable.')
  }
  return percentages
}

async function downloadAchievementImages(
  appId: number,
  achievements: z.infer<typeof publicAchievement>[],
  fetcher: Fetcher,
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

  const controller = new AbortController()
  const pending = filenames.values()
  const images = new Map<string, Uint8Array>()
  async function downloadIcons() {
    for (const filename of pending) {
      controller.signal.throwIfAborted()
      const url = `https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/${appId}/${filename}`
      const response = await fetchSteamFile(fetcher, url, controller.signal)
      const bytes = Buffer.from(await response.arrayBuffer())
      // VS26 only decodes PNG and JPEG, even if a CDN sends a successful response.
      const signature = filename.toLowerCase().endsWith('.png')
        ? pngSignature
        : jpegSignature
      if (!bytes.subarray(0, signature.length).equals(signature))
        throw new Error(`Invalid image for ${filename}`)
      images.set(filename, bytes)
    }
  }
  const downloads = Array.from(
    { length: Math.min(filenames.size, iconDownloadConcurrency) },
    downloadIcons,
  )
  try {
    await Promise.all(downloads)
    return images
  } catch (error) {
    controller.abort()
    await Promise.allSettled(downloads)
    throw error
  }
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const jpegSignature = Buffer.from([255, 216, 255])

async function fetchSteamFile(
  fetcher: Fetcher,
  url: string,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(requestTimeoutMs)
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
