import { steamIdStringSchema } from '../../types/schemas.ts'
import { ProductInfoService } from '../steam/product-info-service.ts'
import { SteamSession } from '../steam/steam-session.ts'
import { generateSteamSettings } from './generator.ts'

const usage = 'Usage: bun run steam-settings <AppID> <output-parent>'
const args = Bun.argv.slice(2)
const appId = steamIdStringSchema.safeParse(args[0])
if (args.length === 1 && args[0] === '--help') {
  console.log(usage)
} else if (args.length !== 2 || !appId.success || !args[1]?.trim()) {
  console.error(usage)
  process.exitCode = 1
} else {
  const session = new SteamSession()
  try {
    const result = await generateSteamSettings(
      appId.data,
      args[1],
      new ProductInfoService(session),
      session,
    )
    for (const warning of result.warnings) console.warn(warning)
    console.log(result.steamSettingsDirectory)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    session.dispose()
  }
}
