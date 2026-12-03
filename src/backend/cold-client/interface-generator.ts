import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// Keep the VS26 generator's order: GBE uses the last matching line for
// interface families with multiple versions or aliases.
const legacyController = 'STEAMCONTROLLER_INTERFACE_VERSION'
const interfacePrefixes = [
  'STEAMAPPS_INTERFACE_VERSION',
  'SteamApps',
  'STEAMAPPLIST_INTERFACE_VERSION',
  'STEAMAPPTICKET_INTERFACE_VERSION',
  'SteamClient',
  legacyController,
  'SteamController',
  'SteamFriends',
  'SteamGameServerStats',
  'SteamGameCoordinator',
  'SteamGameServer',
  'STEAMHTMLSURFACE_INTERFACE_VERSION_',
  'STEAMHTTP_INTERFACE_VERSION',
  'SteamInput',
  'STEAMINVENTORY_INTERFACE_V',
  'SteamMatchMakingServers',
  'SteamMatchMaking',
  'SteamMatchGameSearch',
  'SteamParties',
  'STEAMMUSIC_INTERFACE_VERSION',
  'STEAMMUSICREMOTE_INTERFACE_VERSION',
  'SteamNetworkingMessages',
  'SteamNetworkingSockets',
  'SteamNetworkingUtils',
  'SteamNetworking',
  'STEAMPARENTALSETTINGS_INTERFACE_VERSION',
  'STEAMREMOTEPLAY_INTERFACE_VERSION',
  'STEAMREMOTESTORAGE_INTERFACE_VERSION',
  'STEAMSCREENSHOTS_INTERFACE_VERSION',
  'STEAMTIMELINE_INTERFACE_V',
  'STEAMUGC_INTERFACE_VERSION',
  'SteamUser',
  'STEAMUSERSTATS_INTERFACE_VERSION',
  'SteamUtils',
  'STEAMVIDEO_INTERFACE_V',
  'STEAMUNIFIEDMESSAGES_INTERFACE_VERSION',
  'SteamMasterServerUpdater',
]
const interfacePatterns = interfacePrefixes.map(
  (prefix) =>
    new RegExp(prefix === legacyController ? prefix : `${prefix}\\d+`, 'gu'),
)

export async function generateSteamInterfaces(
  steamApiPath: string,
  destination: string,
  signal: AbortSignal,
): Promise<void> {
  const dll = await readFile(steamApiPath, { encoding: 'latin1', signal })
  const interfaces = interfacePatterns.flatMap((pattern) => {
    const versions = Array.from(dll.matchAll(pattern), (match) => match[0])
    // Modern Steam API DLLs can contain other versions alongside the
    // SteamClient017 string returned by the legacy SteamClient() export.
    return versions.includes('SteamClient017')
      ? versions.filter((version) => version === 'SteamClient017')
      : versions
  })
  if (!interfaces.length) {
    throw new Error(
      'Could not generate Steam interfaces: no interfaces were found',
    )
  }
  signal.throwIfAborted()
  await mkdir(dirname(destination), { recursive: true })
  await writeFile(destination, `${interfaces.join('\r\n')}\r\n`, {
    flag: 'wx',
    signal,
  })
}
