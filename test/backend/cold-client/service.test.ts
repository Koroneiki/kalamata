import { afterEach, expect, test } from 'bun:test'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ColdClientMutationMutex } from '../../../src/backend/cold-client/mutation-mutex.ts'
import { ColdClientOperationCoordinator } from '../../../src/backend/cold-client/operation-coordinator.ts'
import { ColdClientReplacementService } from '../../../src/backend/cold-client/replacement.ts'
import { ColdClientService } from '../../../src/backend/cold-client/service.ts'
import type { ArtifactDescriptor } from '../../../src/backend/cold-client/dependency-schema.ts'
import type {
  ColdClientInstallation,
  ColdClientSetupDraft,
  ColdClientSetupRequest,
} from '../../../src/types/cold-client.ts'
import { removeTemporaryDirectory } from '../../helpers/filesystem.ts'

let root: string | undefined
const steamApi64Contents = Buffer.from(
  [
    'MZ\xff',
    'SteamApps008',
    'STEAMAPPS_INTERFACE_VERSION003',
    'SteamClient020',
    'SteamClient017',
    'SteamClient021',
    'STEAMCONTROLLER_INTERFACE_VERSION',
    'SteamUtils010',
    'SteamUser',
    '',
  ].join('\0'),
  'latin1',
)
const steamApi64Interfaces = [
  'STEAMAPPS_INTERFACE_VERSION003',
  'SteamApps008',
  'SteamClient017',
  'STEAMCONTROLLER_INTERFACE_VERSION',
  'SteamUtils010',
  '',
].join('\r\n')

afterEach(async () => {
  if (root) await removeTemporaryDirectory(root)
  root = undefined
})

test('configures ColdClient when the install path contains an apostrophe and non-ASCII characters', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)

  const result = await service.configure(fixture.request)

  await expect(access(join(fixture.installRoot, '.Kalamata'))).rejects.toThrow()

  expect(result).toMatchObject({
    status: 'configured',
    installedGbeTag: 'gbe-v1',
  })
  const live = join(fixture.installRoot, '_ColdClient')
  expect(
    await readFile(
      join(live, 'extra_dlls', 'steamclient_extra_x64.dll'),
      'utf8',
    ),
  ).toBe('extra x64')
  expect(await readdir(join(live, 'steam_settings'))).toEqual([
    'steam_interfaces.txt',
  ])
  expect(
    await readFile(
      join(live, 'steam_settings', 'steam_interfaces.txt'),
      'utf8',
    ),
  ).toBe(steamApi64Interfaces)
  expect(
    await readFile(
      join(fixture.installRoot, fixture.request.steamApiRelativePath!),
    ),
  ).toEqual(steamApi64Contents)
  await expect(
    access(join(live, 'steamclient_loader_x86.exe')),
  ).rejects.toThrow()
  await expect(
    access(join(live, 'steamclient_loader_x64.exe')),
  ).resolves.toBeNull()
  await expect(access(join(live, 'README.md'))).rejects.toThrow()
  await expect(
    access(join(live, 'GameOverlayRenderer.dll')),
  ).resolves.toBeNull()
  await expect(
    access(join(live, 'extra_dlls', 'steamclient_extra_x86.dll')),
  ).resolves.toBeNull()
  expect(await readFile(join(live, 'ColdClientLoader.ini'), 'utf8')).toContain(
    'Exe=..\\Game\\Binaries\\Game.exe\r\n',
  )
  expect(fixture.database.current).toMatchObject({
    appId: 10,
    loaderArchitecture: 'x64',
    steamApiRelativePath: 'Game/Binaries/steam_api64.dll',
    gbeAssetId: 101,
  })
  expect(fixture.database.current?.managedCoreFiles).toEqual([
    'GameOverlayRenderer.dll',
    'GameOverlayRenderer64.dll',
    'extra_dlls/steamclient_extra_x64.dll',
    'extra_dlls/steamclient_extra_x86.dll',
    'steamclient.dll',
    'steamclient64.dll',
    'steamclient_loader_x64.exe',
  ])
})

test('a removed managed artifact does not invalidate an existing game copy', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  await service.configure(fixture.request)
  const artifact = fixture.dependencies.artifact
  fixture.dependencies.artifact = (id, assetId) =>
    id === 'gbe' ? null : artifact(id, assetId)
  fixture.removeActiveGbe()

  await expect(service.getStatus(10)).resolves.toMatchObject({
    status: 'configured',
    installedGbeTag: null,
  })
  await expect(
    access(join(fixture.installRoot, '_ColdClient')),
  ).resolves.toBeNull()
  await expect(service.inspectSetup(10)).rejects.toThrow()
  fixture.activateGbeV2()
  await expect(service.inspectSetup(10)).resolves.toMatchObject({
    gbe: { assetId: 102 },
  })
})

test('removes ColdClient and its interface list while preserving Steam settings and game files', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  await service.configure(fixture.request)
  const live = join(fixture.installRoot, '_ColdClient')
  await writeFile(join(live, 'steam_settings', 'steam_appid.txt'), '10')

  expect(await service.remove(10)).toEqual({
    status: 'not-configured',
  })

  expect(fixture.database.current).toBeNull()
  await expect(access(join(live, 'steamclient64.dll'))).rejects.toThrow()
  await expect(
    access(join(live, 'steam_settings', 'steam_interfaces.txt')),
  ).rejects.toThrow()
  expect(
    await readFile(join(live, 'steam_settings', 'steam_appid.txt'), 'utf8'),
  ).toBe('10')
  await expect(
    access(join(fixture.installRoot, 'Game', 'Binaries', 'Game.exe')),
  ).resolves.toBeNull()
})

test('removes ColdClient after all game depots are uninstalled', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  await service.configure(fixture.request)
  fixture.database.installs = []

  await expect(service.remove(10)).resolves.toEqual({
    status: 'not-configured',
  })

  expect(fixture.database.current).toBeNull()
  await expect(
    access(join(fixture.installRoot, '_ColdClient', 'steamclient64.dll')),
  ).rejects.toThrow()
})

test('forgets ColdClient when the original install directory is gone', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  await service.configure(fixture.request)
  await rm(fixture.installRoot, { recursive: true })

  await expect(service.remove(10)).resolves.toEqual({
    status: 'not-configured',
  })

  expect(fixture.database.current).toBeNull()
})

test('copies both shared runtimes but only the selected x86 loader', async () => {
  const fixture = await createFixture()
  const steamApi = 'Game/Binaries/steam_api.dll'
  fixture.draft.steamApiCandidates = [steamApi]
  fixture.draft.selectedSteamApiRelativePath = steamApi
  fixture.draft.loaderArchitecture = 'x86'
  fixture.request.steamApiRelativePath = steamApi
  fixture.request.loaderArchitecture = 'x86'
  const service = createService(fixture)

  await service.configure(fixture.request)

  const live = join(fixture.installRoot, '_ColdClient')
  await expect(
    access(join(live, 'steamclient_loader_x86.exe')),
  ).resolves.toBeNull()
  await expect(
    access(join(live, 'GameOverlayRenderer.dll')),
  ).resolves.toBeNull()
  await expect(
    access(join(live, 'extra_dlls', 'steamclient_extra_x86.dll')),
  ).resolves.toBeNull()
  await expect(
    access(join(live, 'steamclient_loader_x64.exe')),
  ).rejects.toThrow()
  await expect(
    access(join(live, 'GameOverlayRenderer64.dll')),
  ).resolves.toBeNull()
  await expect(
    access(join(live, 'extra_dlls', 'steamclient_extra_x64.dll')),
  ).resolves.toBeNull()
})

test('reports configured installations with missing interfaces as invalid', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  await service.configure(fixture.request)
  await rm(
    join(
      fixture.installRoot,
      '_ColdClient',
      'steam_settings',
      'steam_interfaces.txt',
    ),
  )

  await expect(service.getStatus(10)).resolves.toMatchObject({
    status: 'invalid',
  })
})

test('keeps the previous ColdClient setup when the DLL has no recognized interfaces', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  await service.configure(fixture.request)
  const previous = fixture.database.current
  const before = await readdir(fixture.installRoot)
  await writeFile(
    join(fixture.installRoot, fixture.request.steamApiRelativePath!),
    'MZ\0SteamUser\0',
  )

  await expect(service.configure(fixture.request)).rejects.toThrow(
    'no interfaces were found',
  )

  expect(fixture.database.current).toEqual(previous)
  expect(await readdir(fixture.installRoot)).toEqual(before)
  expect(
    await readFile(
      join(
        fixture.installRoot,
        '_ColdClient',
        'steam_settings',
        'steam_interfaces.txt',
      ),
      'utf8',
    ),
  ).toBe(steamApi64Interfaces)
})

test('rejects a dependency change after review before replacing game files', async () => {
  const fixture = await createFixture()
  fixture.activateGbeV2()
  const service = createService(fixture)

  await expect(service.configure(fixture.request)).rejects.toThrow(
    'dependencies changed',
  )

  expect(
    await readFile(join(fixture.installRoot, '_ColdClient', 'old.txt'), 'utf8'),
  ).toBe('old')
  expect(fixture.database.current).toBeNull()
})

test('rejects every mutating operation outside Windows', async () => {
  const fixture = await createFixture()
  const service = createService(fixture, () => fixture.draft, {
    platform: 'darwin',
  })

  expect(() => service.configure(fixture.request)).toThrow('only on Windows')
  expect(() => service.remove(10)).toThrow('only on Windows')
  expect(() => service.updateCore(10)).toThrow('only on Windows')
})

test('sets up ColdClient after Steam settings generation and preserves those settings when editing setup', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  const live = join(fixture.installRoot, '_ColdClient')
  const settings = join(live, 'steam_settings')
  await mkdir(settings)
  await writeFile(join(settings, 'configs.overlay.ini'), 'existing-overlay')
  await writeFile(join(settings, 'steam_appid.txt'), '10')
  const stage = join(live, '.steam_settings.stage')
  await mkdir(stage)
  await writeFile(`${stage}.owner`, 'Kalamata steam_settings publication v1\n')
  await rename(settings, join(stage, 'previous'))
  await service.configure(fixture.request)
  expect(await readFile(join(settings, 'configs.overlay.ini'), 'utf8')).toBe(
    'existing-overlay',
  )
  expect(await readFile(join(settings, 'steam_interfaces.txt'), 'utf8')).toBe(
    steamApi64Interfaces,
  )
  const review = await service.inspectSetup(10)
  expect(review).toMatchObject({
    selectedExecutableRelativePath: 'Game/Binaries/Game.exe',
    selectedSteamApiRelativePath: 'Game/Binaries/steam_api64.dll',
    loaderArchitecture: 'x64',
    launchArguments: '-windowed',
    launchArgumentSource: '0',
    gbe: { assetId: 101, tag: 'gbe-v1' },
  })
  expect(review.warnings).not.toContain('existing-cold-client-will-be-replaced')
  const coreBefore = await readFile(join(live, 'steamclient64.dll'))
  await writeFile(join(live, 'custom-user-file.dll'), 'preserve me')
  await writeFile(
    join(live, 'steam_settings', 'custom-user-file.txt'),
    'preserve me',
  )

  const result = await service.configure({
    ...fixture.request,
    executableRelativePath: 'Alternate.exe',
    steamApiRelativePath: 'Game/Binaries/steam_api.dll',
    loaderArchitecture: 'x86',
    launchArguments: '-custom',
    launchArgumentSource: null,
  })

  expect(result).toMatchObject({ status: 'configured' })
  expect(await readFile(join(live, 'ColdClientLoader.ini'), 'utf8')).toContain(
    'Exe=..\\Alternate.exe\r\n',
  )
  expect(await readFile(join(live, 'ColdClientLoader.ini'), 'utf8')).toContain(
    'ExeCommandLine=-custom\r\n',
  )
  expect(await readFile(join(live, 'steamclient64.dll'))).toEqual(coreBefore)
  expect(await readFile(join(live, 'custom-user-file.dll'), 'utf8')).toBe(
    'preserve me',
  )
  await expect(
    access(join(live, 'steamclient_loader_x86.exe')),
  ).resolves.toBeNull()
  await expect(
    access(join(live, 'steamclient_loader_x64.exe')),
  ).rejects.toThrow()
  expect(
    await readFile(join(live, 'steam_settings', 'configs.overlay.ini'), 'utf8'),
  ).toBe('existing-overlay')
  expect(await readFile(join(settings, 'custom-user-file.txt'), 'utf8')).toBe(
    'preserve me',
  )
  expect(await readFile(join(settings, 'steam_interfaces.txt'), 'utf8')).toBe(
    'SteamClient016\r\n',
  )
  expect(fixture.database.current?.configuredAt).toBe(3000)
  expect(fixture.database.current).toMatchObject({
    executableRelativePath: 'Alternate.exe',
    steamApiRelativePath: 'Game/Binaries/steam_api.dll',
    loaderArchitecture: 'x86',
    launchArguments: '-custom',
    launchArgumentSource: null,
  })
})

test('ignores legacy ColdClient journals and leaves them untouched', async () => {
  const fixture = await createFixture()
  const legacy = join(fixture.installRoot, '.Kalamata')
  await mkdir(legacy)
  const journal = join(legacy, 'coldclient-replacement.json')
  await writeFile(journal, '{broken legacy journal')
  const service = createService(fixture)

  expect(await service.hasRecoveryJournal(fixture.installRoot)).toBe(false)
  expect(await service.recover(10, fixture.installRoot)).toEqual({
    status: 'none',
  })
  await service.configure(fixture.request)

  expect(await service.getStatus(10)).toMatchObject({ status: 'configured' })
  expect(await readFile(journal, 'utf8')).toBe('{broken legacy journal')
  expect(
    await readFile(
      join(fixture.installRoot, '_ColdClient', 'steamclient64.dll'),
      'utf8',
    ),
  ).toBe('client x64')
})

test('updates only managed core files and preserves custom configuration', async () => {
  const fixture = await createFixture()
  const service = createService(fixture)
  await service.configure(fixture.request)
  const live = join(fixture.installRoot, '_ColdClient')
  const loaderBefore = await readFile(join(live, 'ColdClientLoader.ini'))
  await writeFile(
    join(live, 'steam_settings', 'configs.overlay.ini'),
    'existing-overlay',
  )
  const settingsBefore = await readFile(
    join(live, 'steam_settings', 'configs.overlay.ini'),
  )
  await mkdir(join(live, 'extra_dlls', 'custom'), { recursive: true })
  await writeFile(join(live, 'extra_dlls', 'custom', 'user.dll'), 'custom')
  await writeFile(join(live, 'steamclient.dll'), 'damaged')
  fixture.activateGbeV2()

  const status = await service.updateCore(10)

  expect(status).toMatchObject({
    status: 'configured',
    installedGbeTag: 'gbe-v2',
    coreUpdateAvailable: false,
  })
  expect(await readFile(join(live, 'steamclient.dll'), 'utf8')).toBe(
    'client x86 v2',
  )
  await expect(access(join(live, 'new-core.dll'))).rejects.toThrow()
  await expect(
    access(join(live, 'GameOverlayRenderer.dll')),
  ).resolves.toBeNull()
  expect(
    await readFile(join(live, 'extra_dlls', 'custom', 'user.dll'), 'utf8'),
  ).toBe('custom')
  expect(await readFile(join(live, 'ColdClientLoader.ini'))).toEqual(
    loaderBefore,
  )
  expect(
    await readFile(join(live, 'steam_settings', 'configs.overlay.ini')),
  ).toEqual(settingsBefore)
  expect(fixture.database.current).toMatchObject({
    gbeAssetId: 102,
    configuredAt: 3000,
  })
})

function createService(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  inspect: () => ColdClientSetupDraft = () => fixture.draft,
  options: {
    platform?: NodeJS.Platform
  } = {},
): ColdClientService {
  const operations = new ColdClientOperationCoordinator(
    new ColdClientMutationMutex(),
  )
  const replacement = new ColdClientReplacementService(fixture.database, {
    acquireLock: async () => async () => {},
  })
  return new ColdClientService(
    fixture.database,
    fixture.dependencies,
    {
      inspect: async () => {
        const gbe = fixture.dependencies.activeArtifact('gbe')
        if (!gbe) throw new Error('GBE Fork is missing')
        return { ...inspect(), gbe: { assetId: gbe.assetId, tag: gbe.tag } }
      },
    },
    operations,
    replacement,
    {
      platform: options.platform ?? 'win32',
      now: () => 3000,
      acquireLock: async () => async () => {},
    },
  )
}

async function createFixture() {
  root = await mkdtemp(join(tmpdir(), 'kalamata-coldclient-service-'))
  const installRoot = join(root, "Volvy's Café")
  const gbeRoot = join(root, 'gbe')
  const gbeV2Root = join(root, 'gbe-v2')
  const core = join(gbeRoot, 'release', 'steamclient_experimental')
  const coreV2 = join(gbeV2Root, 'release', 'steamclient_experimental')
  await Promise.all([
    mkdir(join(installRoot, 'Game', 'Binaries'), { recursive: true }),
    mkdir(join(installRoot, '_ColdClient'), { recursive: true }),
    mkdir(join(core, 'extra_dlls'), { recursive: true }),
    mkdir(join(coreV2, 'extra_dlls'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(installRoot, 'Game', 'Binaries', 'Game.exe'), 'game'),
    writeFile(join(installRoot, 'Alternate.exe'), 'alternate'),
    writeFile(
      join(installRoot, 'Game', 'Binaries', 'steam_api.dll'),
      'MZ\0SteamClient016\0',
    ),
    writeFile(
      join(installRoot, 'Game', 'Binaries', 'steam_api64.dll'),
      steamApi64Contents,
    ),
    writeFile(join(installRoot, '_ColdClient', 'old.txt'), 'old'),
    writeFile(join(core, 'ColdClientLoader.ini'), loaderIni()),
    writeFile(join(core, 'steamclient.dll'), 'client x86'),
    writeFile(join(core, 'steamclient64.dll'), 'client x64'),
    writeFile(join(core, 'steamclient_loader_x86.exe'), 'loader x86'),
    writeFile(join(core, 'steamclient_loader_x64.exe'), 'loader x64'),
    writeFile(join(core, 'GameOverlayRenderer.dll'), 'overlay x86'),
    writeFile(join(core, 'GameOverlayRenderer64.dll'), 'overlay x64'),
    writeFile(
      join(core, 'extra_dlls', 'steamclient_extra_x86.dll'),
      'extra x86',
    ),
    writeFile(
      join(core, 'extra_dlls', 'steamclient_extra_x64.dll'),
      'extra x64',
    ),
    writeFile(join(core, 'README.md'), 'not needed'),
    writeFile(join(coreV2, 'ColdClientLoader.ini'), loaderIni()),
    writeFile(join(coreV2, 'steamclient.dll'), 'client x86 v2'),
    writeFile(join(coreV2, 'steamclient64.dll'), 'client x64 v2'),
    writeFile(join(coreV2, 'steamclient_loader_x86.exe'), 'loader x86 v2'),
    writeFile(join(coreV2, 'steamclient_loader_x64.exe'), 'loader x64 v2'),
    writeFile(join(coreV2, 'GameOverlayRenderer.dll'), 'overlay x86 v2'),
    writeFile(join(coreV2, 'GameOverlayRenderer64.dll'), 'overlay x64 v2'),
    writeFile(join(coreV2, 'new-core.dll'), 'new core'),
    writeFile(
      join(coreV2, 'extra_dlls', 'steamclient_extra_x86.dll'),
      'extra x86 v2',
    ),
    writeFile(
      join(coreV2, 'extra_dlls', 'steamclient_extra_x64.dll'),
      'extra x64 v2',
    ),
  ])
  const gbe = artifact('gbe', 101, 'gbe-v1')
  const gbeV2 = artifact('gbe', 102, 'gbe-v2')
  const artifacts = new Map([
    ['gbe:101', gbe],
    ['gbe:102', gbeV2],
  ])
  let activeGbe: ArtifactDescriptor | null = gbe
  const dependencies = {
    activeArtifact: (_dependencyId: 'gbe') => activeGbe,
    artifact: (dependencyId: 'gbe', assetId: number) =>
      artifacts.get(`${dependencyId}:${assetId}`) ?? null,
    validateArtifactSnapshot: async (dependencyId: 'gbe', assetId: number) => ({
      descriptor: artifacts.get(`${dependencyId}:${assetId}`)!,
      directory: assetId === 102 ? gbeV2Root : gbeRoot,
    }),
  }
  const database = new FakeDatabase(installRoot)
  const draft: ColdClientSetupDraft = {
    appId: 10,
    targetRelativePath: '_ColdClient',
    executableCandidates: ['Alternate.exe', 'Game/Binaries/Game.exe'],
    executableArchitectures: {
      'Alternate.exe': 'x86',
      'Game/Binaries/Game.exe': 'x64',
    },
    selectedExecutableRelativePath: 'Game/Binaries/Game.exe',
    executableDetectionSource: 'sole-executable',
    steamApiCandidates: [
      'Game/Binaries/steam_api.dll',
      'Game/Binaries/steam_api64.dll',
    ],
    selectedSteamApiRelativePath: 'Game/Binaries/steam_api64.dll',
    steamApiDetectionSource: 'binary-directory',
    loaderArchitecture: 'x64',
    launchOptions: [
      {
        key: '0',
        executable: 'Game/Binaries/Game.exe',
        matchedExecutableRelativePath: 'Game/Binaries/Game.exe',
        arguments: '-windowed',
        description: null,
      },
    ],
    launchArguments: '-windowed',
    launchArgumentSource: '0',
    warnings: ['existing-cold-client-will-be-replaced'],
    existingColdClient: true,
    gbe: { assetId: 101, tag: 'gbe-v1' },
  }
  const request: ColdClientSetupRequest = {
    appId: 10,
    executableRelativePath: 'Game/Binaries/Game.exe',
    steamApiRelativePath: 'Game/Binaries/steam_api64.dll',
    loaderArchitecture: 'x64',
    launchArguments: '-windowed',
    launchArgumentSource: '0',
    gbeAssetId: 101,
  }
  return {
    installRoot,
    dependencies,
    database,
    draft,
    request,
    activateGbeV2: () => {
      activeGbe = gbeV2
    },
    removeActiveGbe: () => {
      activeGbe = null
    },
  }
}

class FakeDatabase {
  readonly dataRoot = root!
  current: ColdClientInstallation | null = null
  installs = [{ depotId: 11, installedManifestId: '1000' }]

  constructor(private readonly installPath: string) {}

  getLibraryEntry() {
    return { installPath: this.installPath }
  }

  getInstalls() {
    return this.installs
  }

  getColdClientInstallation() {
    return this.current
  }

  replaceColdClientInstallationIfCurrent(
    previous: ColdClientInstallation | null,
    target: ColdClientInstallation,
  ) {
    if (JSON.stringify(previous) !== JSON.stringify(this.current)) {
      throw new Error('record changed')
    }
    this.current = target
  }

  deleteColdClientInstallation() {
    this.current = null
  }

  clearUnusedInstallPath() {}
}

function artifact(
  dependencyId: 'gbe',
  assetId: number,
  tag: string,
): ArtifactDescriptor {
  return {
    dependencyId,
    repository: 'owner/repository',
    assetId,
    releaseId: assetId,
    tag,
    publishedAt: '2026-08-19T00:00:00.000Z',
    assetName: 'asset.7z',
    sourceUrl:
      'https://github.com/owner/repository/releases/download/v1/asset.7z',
    sha256: 'a'.repeat(64),
    verificationMode: 'github-digest',
    validatedAt: 1,
  }
}

function loaderIni(): string {
  return [
    '[SteamClient]',
    'Exe=old.exe',
    'ExeCommandLine=',
    'AppId=',
    '[Injection]',
    'DllsToInjectFolder=',
    '',
  ].join('\r\n')
}
