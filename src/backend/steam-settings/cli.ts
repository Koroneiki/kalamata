import { steamIdStringSchema } from '../../types/schemas.ts'
import { resolveGbeSettingsExamples } from '../cold-client/dependency-service.ts'
import { ProductInfoService } from '../steam/product-info-service.ts'
import { SteamSession } from '../steam/steam-session.ts'
import { generateSteamSettings } from './generator.ts'
import { readSteamSettingsDefaults } from './default-output.ts'

const usage =
  'Usage: bun run steam-settings <AppID> <output-parent> <kalamata-user-data>'
const args = Bun.argv.slice(2)
const [rawAppId, outputParent, userData] = args
const appId = steamIdStringSchema.safeParse(rawAppId)
if (args.length === 1 && args[0] === '--help') {
  console.log(usage)
} else if (
  args.length !== 3 ||
  !appId.success ||
  !outputParent?.trim() ||
  !userData?.trim()
) {
  console.error(usage)
  process.exitCode = 1
} else {
  const session = new SteamSession()
  try {
    const result = await generateSteamSettings(appId.data, outputParent, {
      dataRoot: userData,
      defaults: await readSteamSettingsDefaults(
        await resolveGbeSettingsExamples(userData),
      ),
      products: new ProductInfoService(session),
      session,
    })
    for (const warning of result.warnings) console.warn(warning)
    console.log(result.steamSettingsDirectory)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    session.dispose()
  }
}
