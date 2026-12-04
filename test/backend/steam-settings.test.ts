import { expect, test } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { Fetcher } from '../../src/backend/shared/network-diagnostics.ts'
import { loadAchievementSettings } from '../../src/backend/steam-settings/achievement-metadata.ts'
import { parseControllerVdf } from '../../src/backend/steam-settings/controller-vdf.ts'
import type { SteamSettingsDefaults } from '../../src/backend/steam-settings/default-output.ts'
import {
  generateSteamSettings,
  refreshSteamSettings,
} from '../../src/backend/steam-settings/generator.ts'
import {
  listGoldbergIni,
  saveGoldbergIni,
} from '../../src/backend/steam-settings/ini-editor.ts'
import { savedIniSection } from '../../src/backend/steam-settings/saved-settings.ts'
import { parseStatsSchema } from '../../src/backend/steam-settings/stats-metadata.ts'
import { ProductInfoService } from '../../src/backend/steam/product-info-service.ts'
import type { ProductInfo } from '../../src/backend/steam/types.ts'
import { removeTemporaryDirectory } from '../helpers/filesystem.ts'

const icon = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWOQmNjwHwAEFwIp5fwK+AAAAABJRU5ErkJggg==',
  'base64',
)

const defaults: SteamSettingsDefaults = {
  ini: new Map([
    [
      'configs.app.ini',
      `# GBE example
[app::general]
branch_name=public

[app::dlcs]
unlock_all=0
1234=Example DLC

[app::controller]
steam_input=0
type=XBOX360

[app::paths]
556760=../DLCRoot0

[app::cloud_save::win]
dir1=Example/path
dir2=Example/path

[app::cloud_save::linux]
dir1=Example/path
`,
    ],
    [
      'configs.main.ini',
      `[main::general]
enable_account_avatar=0
crash_printer_location=sample.txt

[main::connectivity]
disable_lan_only=0

[main::misc]
disable_steamoverlaygameid_env_var=0
steam_game_stats_reports_dir=sample/path
free_weekend=0
`,
    ],
    [
      'configs.overlay.ini',
      '[overlay::general]\nenable_experimental_overlay=0\n',
    ],
    [
      'configs.user.ini',
      '[user::general]\naccount_steamid=1234\nlanguage=english\n[user::saves]\nlocal_save_path=sample/path\n',
    ],
  ]),
  assets: new Map([
    [
      '',
      new Map([
        ['account_avatar.jpg', Buffer.from('avatar')],
        ['account_avatar_default.jpg', Buffer.from('default avatar')],
      ]),
    ],
    ['controller/glyphs', new Map([['button_a.png', Buffer.from('glyph')]])],
    ['fonts', new Map([['Roboto-Medium.ttf', Buffer.from('font')]])],
    [
      'sounds',
      new Map([['overlay_achievement_notification.wav', Buffer.from('sound')]]),
    ],
  ]),
}

test('generates published metadata and retains known DLC and inventory data on partial refresh', async () => {
  const apps = new Map<number, object>([
    [
      100,
      {
        common: {
          languages: { english: '0' },
          supported_languages: { german: { supported: 'true' } },
        },
        depots: {
          101: {},
          102: { dlcappid: '300' },
          branches: {
            beta: { pwdrequired: '1' },
            public: { buildid: '23', timeupdated: '12345' },
          },
        },
        extended: { listofdlc: '200,201,203,200' },
        config: {
          steamcontrollerconfigfileids: 'invalid-file-id',
          steamcontrollerconfigdetails: {
            900: {
              controller_type: 'controller_xboxone',
              enabled_branches: 'default',
            },
          },
        },
        ufs: {
          savefiles: {
            0: { root: 'WinAppDataRoaming', path: 'Sample/{64BitSteamID}' },
            1: { root: 'WinAppDataRoaming', path: '../outside' },
          },
          rootoverrides: {
            0: {
              root: 'WinAppDataRoaming',
              os: 'Linux',
              oscompare: '=',
              useinstead: 'LinuxHome',
              pathtransforms: {
                0: { find: 'Sample', replace: '.config/sample' },
              },
            },
          },
        },
      },
    ],
    [200, { common: { name: 'First "add-on"' }, depots: { 202: {} } }],
    [300, { common: { name: 'Second add-on' } }],
    [400, { common: { name: 'Sparse tool' } }],
  ])
  let catalogAppId = 100
  let catalogEmpty = false
  let dlcUnavailable = false
  let storeUnavailable = false
  let storeHasName = true
  const session = {
    getClient: async () =>
      ({
        getProductInfo: async (ids: number[]) => ({
          apps: Object.fromEntries(
            ids.flatMap((id) => {
              const appinfo = apps.get(id)
              return appinfo && !(id === 200 && dlcUnavailable)
                ? [[id, { appinfo, changenumber: 1, missingToken: false }]]
                : []
            }),
          ),
          packages: {},
          unknownApps: ids.filter((id) => !apps.has(id)),
          unknownPackages: [],
        }),
        getPublishedFileDetails: async () => ({ files: {} }),
        _send: (
          _header: unknown,
          _body: unknown,
          reply: (body: { toBuffer(): Buffer }, header: object) => void,
        ) =>
          reply(
            { toBuffer: () => Buffer.from('\x12\x04test') },
            { msg: 147, proto: { eresult: 1 } },
          ),
      }) as never,
  }
  const fetcher: Fetcher = async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.includes('GetItemDefArchive'))
      return new Response(
        `${JSON.stringify(catalogEmpty ? [] : [{ appid: catalogAppId, itemdefid: '12', tradable: false, value: 3 }])}\0`,
      )
    if (url.pathname.includes('IStoreBrowseService'))
      return storeUnavailable
        ? new Response(null, { status: 503 })
        : Response.json({
            response: {
              store_items: [
                storeHasName
                  ? { appid: 203, success: 1, name: 'Store-only add-on' }
                  : { appid: 203, success: 15 },
              ],
            },
          })
    return emptyAchievements(input, init)
  }
  const products = new ProductInfoService(session)
  const root = await mkdtemp(join(tmpdir(), 'kalamata-steam-settings-'))
  const coldClient = join(root, '_ColdClient')
  const options = {
    dataRoot: join(root, 'data'),
    installedDepots: [101, 102].map((depotId) => ({
      depotId,
      installedManifestId: '1',
    })),
    defaults,
    products,
    session,
    fetcher,
  }
  try {
    const settings = join(coldClient, 'steam_settings')
    const interfaces = join(settings, 'steam_interfaces.txt')
    await mkdir(settings, { recursive: true })
    await writeFile(interfaces, 'SteamClient020\n')
    await writeFile(join(coldClient, 'ColdClientLoader.ini'), 'loader')
    const { steamSettingsDirectory, warnings } = await generateSteamSettings(
      100,
      coldClient,
      options,
    )
    expect(await readFile(interfaces, 'utf8')).toBe('SteamClient020\n')
    expect(
      await readFile(join(coldClient, 'ColdClientLoader.ini'), 'utf8'),
    ).toBe('loader')
    const read = async (file: string) =>
      (await readFile(join(steamSettingsDirectory, file), 'utf8')).replaceAll(
        '\r\n',
        '\n',
      )
    const app = await read('configs.app.ini')
    expect(app).toContain('# GBE example')
    expect(app).toContain('\npurchase_date=\n')
    expect(app).toContain('\nunlock_all=0\n')
    expect(app).toContain(
      "\n200='First add-on'\n201=Unknown Steam app 201\n203=Store-only add-on\n300=Second add-on\n",
    )
    expect(savedIniSection(app, 'app::cloud_save::win')).toContain(
      'dir1={::WinAppDataRoaming::}/Sample/{::64BitSteamID::}',
    )
    expect(savedIniSection(app, 'app::cloud_save::linux')).toContain(
      'dir1={::LinuxHome::}/.config/sample/{::64BitSteamID::}',
    )
    expect(app).not.toContain('outside')
    expect(app).not.toMatch(/^(?:1234=|dir2=)/mu)
    expect(await read('steam_appid.txt')).toBe('100\n')
    expect(await read('supported_languages.txt')).toBe('german\n')
    const user = await read('configs.user.ini')
    expect(user).toContain('\nlanguage=german\n')
    expect(user).toContain('\naccount_name=gse_user\n')
    expect(user).toContain('\naccount_steamid=76561197960287930\n')
    expect(user).toContain('\nlocal_save_path=\n')
    const main = await read('configs.main.ini')
    for (const setting of [
      'enable_account_avatar=1',
      'crash_printer_location=./EMU_CRASHES.txt',
      'disable_lan_only=1',
      'disable_steamoverlaygameid_env_var=1',
      'steam_game_stats_reports_dir=',
      'free_weekend=1',
    ])
      expect(main).toContain(`\n${setting}\n`)
    expect(await read('depots.txt')).toBe('101\n102\n')
    expect(JSON.parse(await read('branches.json'))).toEqual([
      { name: 'public', build_id: 23, time_updated: 12345 },
      { name: 'beta', protected: true },
    ])
    expect(warnings).toContain(
      'Some Steam DLC metadata was unavailable during generation.',
    )
    expect(await readdir(join(steamSettingsDirectory, 'controller'))).toEqual([
      'glyphs',
    ])
    const avatar = join(steamSettingsDirectory, 'account_avatar.jpg')
    const sound = join(
      steamSettingsDirectory,
      'sounds',
      'overlay_achievement_notification.wav',
    )
    const originalSound = await readFile(sound)
    await writeFile(avatar, 'custom avatar')
    await rm(sound)

    const items = await read('items.json')
    expect(JSON.parse(items)).toEqual({
      '12': { appid: '100', itemdefid: '12', tradable: 'false', value: '3' },
    })
    expect(JSON.parse(await read('default_items.json'))).toEqual({
      '12': { quantity: 1 },
    })
    const customizedInventory = '{"12":{"quantity":3}}\n'
    await writeFile(
      join(steamSettingsDirectory, 'default_items.json'),
      customizedInventory,
    )
    catalogAppId = 400
    const refresh = await generateSteamSettings(100, coldClient, options)
    expect(await readFile(interfaces, 'utf8')).toBe('SteamClient020\n')
    expect(refresh.warnings.join('\n')).toContain('does not match AppID 100')
    expect(await read('items.json')).toBe(items)
    expect(await read('default_items.json')).toBe(customizedInventory)
    expect(await readFile(avatar, 'utf8')).toBe('custom avatar')
    expect(await readFile(sound)).toEqual(originalSound)

    await expect(
      generateSteamSettings(999, join(root, '999'), options),
    ).rejects.toThrow('999')
    expect(await read('steam_appid.txt')).toBe('100\n')
    expect(await read('configs.app.ini')).toBe(app)

    dlcUnavailable = true
    storeUnavailable = true
    catalogAppId = 100
    apps.set(300, { common: { name: 'Updated add-on' }, depots: { 301: {} } })
    products.clear(200)
    products.clear(300)
    // Older exports pulled in every listed DLC even when it wasn't installed.
    await writeFile(
      join(steamSettingsDirectory, 'depots.txt'),
      '101\n102\n202\n',
    )
    await generateSteamSettings(100, coldClient, options)
    expect(await read('configs.app.ini')).toContain(
      "200='First add-on'\n201=Unknown Steam app 201\n203=Store-only add-on\n300=Updated add-on",
    )
    expect(await read('default_items.json')).toBe(customizedInventory)
    expect(await read('depots.txt')).toBe('101\n102\n')

    dlcUnavailable = false
    storeUnavailable = false
    storeHasName = false
    apps.delete(200)
    apps.set(203, { common: {} })
    const partial = await generateSteamSettings(100, coldClient, {
      ...options,
      installedDepots: [102, 101, 301].map((depotId) => ({
        depotId,
        installedManifestId: '1',
      })),
    })
    expect(partial.warnings).toContain(
      'Some Steam DLC metadata was unavailable during generation.',
    )
    expect(await read('configs.app.ini')).toContain(
      "200='First add-on'\n201=Unknown Steam app 201\n203=Store-only add-on\n300=Updated add-on",
    )
    expect(await read('depots.txt')).toBe('102\n101\n301\n')

    storeHasName = true
    apps.set(100, { ...apps.get(100), extended: { listofdlc: '203' } })
    products.clear(100)
    await generateSteamSettings(100, coldClient, options)
    expect(savedIniSection(await read('configs.app.ini'), 'app::dlcs')).toEqual(
      [
        '[app::dlcs]',
        'unlock_all=0',
        '#1234=Example DLC',
        '203=Store-only add-on',
        '300=Updated add-on',
      ],
    )
    expect(await read('depots.txt')).toBe('101\n102\n')

    const iniFiles = await listGoldbergIni(coldClient)
    const userIni = iniFiles.find(({ path }) =>
      path.endsWith('configs.user.ini'),
    )!
    const language = userIni.sections
      .flatMap(({ fields }) => fields)
      .find(({ key }) => key === 'language')!
    await saveGoldbergIni(coldClient, userIni.path, userIni.revision, [
      { line: language.line, value: 'german' },
    ])
    await writeFile(
      join(steamSettingsDirectory, 'configs.app.ini'),
      (await read('configs.app.ini')).replace(
        '203=Store-only add-on',
        '203=My DLC label',
      ) + '\n[custom]\n; Keep this comment\ncustom_key=custom=value\n',
    )
    apps.set(203, { common: { name: 'Updated Steam name' } })
    products.clear(203)
    await generateSteamSettings(100, coldClient, options)
    await generateSteamSettings(100, coldClient, options)
    expect(await read('configs.user.ini')).toContain('language=german')
    expect(await read('configs.app.ini')).toContain('203=My DLC label')
    expect(await read('configs.app.ini')).toContain(
      '[custom]\n; Keep this comment\ncustom_key=custom=value\n',
    )

    const appIni = async () =>
      (await listGoldbergIni(coldClient)).find(({ path }) =>
        path.endsWith('configs.app.ini'),
      )!
    const beforeToggle = await appIni()
    expect(beforeToggle.dlcs).toEqual([
      { appId: '203', name: 'My DLC label', enabled: true },
      { appId: '300', name: 'Updated add-on', enabled: true },
    ])
    await saveGoldbergIni(
      coldClient,
      beforeToggle.path,
      beforeToggle.revision,
      beforeToggle.dlcs.map(({ appId }) => ({ appId, enabled: false })),
    )
    await generateSteamSettings(100, coldClient, options)
    const disabled = await appIni()
    expect(disabled.dlcs).toEqual(
      beforeToggle.dlcs.map((dlc) => ({ ...dlc, enabled: false })),
    )
    expect(await read('configs.app.ini')).not.toMatch(/^(?:203|300)=/mu)
    const afterToggle = await saveGoldbergIni(
      coldClient,
      disabled.path,
      disabled.revision,
      [{ appId: '203', enabled: true }],
    )
    expect(afterToggle.dlcs).toEqual([
      { appId: '203', name: 'My DLC label', enabled: true },
      { appId: '300', name: 'Updated add-on', enabled: false },
    ])
    expect(await read('configs.app.ini')).toMatch(/^203=My DLC label$/mu)
    expect(await read('configs.app.ini')).not.toMatch(/^300=/mu)

    expect(
      await refreshSteamSettings(100, coldClient, options, false),
    ).toBeUndefined()
    // A DLC can be added to Steam without an installed manifest changing.
    apps.set(204, { common: { name: 'New add-on' } })
    apps.set(100, { ...apps.get(100), extended: { listofdlc: '203,204' } })
    expect(
      await refreshSteamSettings(100, coldClient, options, false),
    ).toBeDefined()
    expect(await read('configs.app.ini')).toMatch(/^204=New add-on$/mu)
    expect(await read('configs.app.ini')).not.toMatch(/^300=/mu)
    expect(await read('configs.user.ini')).toContain('language=german')
    expect(
      await refreshSteamSettings(100, coldClient, options, false),
    ).toBeUndefined()
    expect(
      await refreshSteamSettings(100, coldClient, options, true),
    ).toBeDefined()

    const updatedInstall = {
      ...options,
      installedDepots: options.installedDepots.map((depot) => ({
        ...depot,
        installedManifestId: '2',
      })),
    }
    // A skipped or interrupted update is still detected on a later load.
    expect(
      await refreshSteamSettings(100, coldClient, updatedInstall, false),
    ).toBeDefined()
    expect(
      await refreshSteamSettings(100, coldClient, updatedInstall, false),
    ).toBeUndefined()

    // An enabled DLC that temporarily disappears from Steam must be enabled
    // again when it returns, even if it was once disabled in the editor.
    const withNewDlc = await appIni()
    const withoutNewDlc = await saveGoldbergIni(
      coldClient,
      withNewDlc.path,
      withNewDlc.revision,
      [{ appId: '204', enabled: false }],
    )
    await saveGoldbergIni(
      coldClient,
      withoutNewDlc.path,
      withoutNewDlc.revision,
      [{ appId: '204', enabled: true }],
    )
    apps.set(100, { ...apps.get(100), extended: { listofdlc: '203' } })
    await refreshSteamSettings(100, coldClient, updatedInstall, true)
    expect(await read('configs.app.ini')).not.toMatch(/^204=/mu)
    apps.set(100, { ...apps.get(100), extended: { listofdlc: '203,204' } })
    await refreshSteamSettings(100, coldClient, updatedInstall, false)
    expect(await read('configs.app.ini')).toMatch(/^204=New add-on$/mu)
    expect(await read('configs.app.ini')).not.toMatch(/^300=/mu)

    catalogEmpty = true
    const emptyCatalog = await generateSteamSettings(
      400,
      join(root, '400'),
      options,
    )
    const directory = emptyCatalog.steamSettingsDirectory
    expect(await readdir(directory)).not.toContain('items.json')
    expect(
      JSON.parse(await readFile(join(directory, 'default_items.json'), 'utf8')),
    ).toEqual({})
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('adopts an empty settings directory and rejects unverified or different AppIDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kalamata-settings-output-'))
  const output = join(root, 'output')
  const appId = 400
  const ini = new Map(defaults.ini)
  ini.set('configs.user.ini', '[user::general]\naccount_name=Example\n')
  const options = {
    dataRoot: join(root, 'data'),
    installedDepots: [{ depotId: 401, installedManifestId: '1' }],
    defaults: { ...defaults, ini },
    products: {
      getProductInfo: async (id: number): Promise<ProductInfo> => ({
        appId: id,
        appinfo: {
          appid: `${id}`,
          common: { name: 'Test game', type: 'Game', gameid: `${id}` },
        },
        changenumber: 1,
        missingToken: false,
      }),
      getListedDlcInfo: noListedDlc,
    },
    session: {
      getClient: async (): Promise<never> => {
        throw new Error('Public metadata is unavailable')
      },
    },
    fetcher: emptyAchievements,
  }
  const sparseSettings = join(output, 'steam_settings')
  const manual = join(sparseSettings, 'leaderboards.txt')
  try {
    await mkdir(sparseSettings, { recursive: true })
    await writeFile(manual, 'unverified\n')
    expect(
      await refreshSteamSettings(appId, output, options, true),
    ).toBeUndefined()
    await expect(generateSteamSettings(appId, output, options)).rejects.toThrow(
      'Existing files were left untouched',
    )
    expect(await readFile(manual, 'utf8')).toBe('unverified\n')
    await rm(manual)
    await generateSteamSettings(appId, output, options)
    expect(
      await readFile(join(sparseSettings, 'steam_appid.txt'), 'utf8'),
    ).toBe('400\n')
    expect((await readdir(sparseSettings)).sort()).toEqual([
      '.kalamata-ini.json',
      '.kalamata-settings-inputs.json',
      'account_avatar.jpg',
      'account_avatar_default.jpg',
      'configs.app.ini',
      'configs.main.ini',
      'configs.overlay.ini',
      'configs.user.ini',
      'controller',
      'depots.txt',
      'fonts',
      'sounds',
      'steam_appid.txt',
    ])
    expect(
      await readFile(join(sparseSettings, 'configs.app.ini'), 'utf8'),
    ).not.toMatch(/^(?:\d+|dir\d+)=/mu)
    expect(await readdir(output)).toEqual(['steam_settings'])

    const user = await readFile(
      join(sparseSettings, 'configs.user.ini'),
      'utf8',
    )
    expect(savedIniSection(user, 'user::saves')).toContain('local_save_path=')
    // Files from before ownership tracking, including manually configured settings,
    // must keep their saved values while newly introduced fields can be added.
    await rm(join(sparseSettings, '.kalamata-ini.json'))
    await writeFile(
      join(sparseSettings, 'configs.user.ini'),
      user.replace('account_name=gse_user', 'account_name=Custom'),
    )
    ini.set(
      'configs.user.ini',
      '[user::general]\naccount_name=Example\n# New setting\nnew_feature=1\n',
    )
    await generateSteamSettings(appId, output, options)
    const refreshedUser = await readFile(
      join(sparseSettings, 'configs.user.ini'),
      'utf8',
    )
    expect(refreshedUser).toContain('account_name=Custom\n')
    expect(refreshedUser).toContain('# New setting\nnew_feature=1\n')
    await writeFile(manual, 'custom\n')
    await expect(generateSteamSettings(100, output, options)).rejects.toThrow(
      'Existing files were left untouched',
    )
    expect(await readFile(manual, 'utf8')).toBe('custom\n')
    expect(
      await readFile(join(sparseSettings, 'steam_appid.txt'), 'utf8'),
    ).toBe('400\n')
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('refreshes achievements and their icons as a group and keeps previous files on failure', async () => {
  const appId = 620
  const product: ProductInfo = {
    appId,
    appinfo: {
      appid: `${appId}`,
      common: { name: 'Test game', type: 'Game', gameid: `${appId}` },
    },
    changenumber: 1,
    missingToken: false,
  }
  const products = {
    getProductInfo: async () => product,
    getListedDlcInfo: noListedDlc,
  }
  const session = {
    getClient: async () => {
      throw new Error('No controller mapping')
    },
  }
  const achievement = {
    internal_key: 10,
    api_name: 'ACH.TEST',
    name: 'Test achievement',
    description: 'Finish the test',
    hidden: true,
    icon_achieved: 'color.png',
    icon_unachieved: 'gray.png',
  }
  let servePage = true
  let serveRates = true
  let embeddedRates: Record<string, number | string> | undefined = { '10': 12 }
  let includeMissingIcons = false
  let noAchievements = false
  const iconResponses = new Map<string, () => Response>()
  let unlockedIcon = 'color.png'
  const fetcher: Fetcher = async (input) => {
    const url = new URL(String(input))
    switch (url.hostname) {
      case 'steamcommunity.com':
        return servePage
          ? achievementPage(
              appId,
              noAchievements
                ? []
                : [
                    [
                      { ...achievement, icon_achieved: unlockedIcon },
                      ...(includeMissingIcons
                        ? [
                            {
                              internal_key: 11,
                              api_name: 'ACH.NO_ICONS',
                              name: 'No Steam art',
                              hidden: true,
                            },
                          ]
                        : []),
                    ],
                  ],
              embeddedRates,
            )
          : new Response('', { status: 503 })
      case 'api.steampowered.com':
        return serveRates
          ? Response.json({
              achievementpercentages: {
                achievements: [
                  { name: 'OTHER', percent: 40 },
                  { name: 'ACH.TEST', percent: '0.0' },
                ],
              },
            })
          : new Response('', { status: 503 })
      default:
        return (
          iconResponses.get(posix.basename(url.pathname))?.() ??
          new Response(icon)
        )
    }
  }

  const root = await mkdtemp(join(tmpdir(), 'kalamata-steam-achievements-'))
  try {
    const generate = (output = root) =>
      generateSteamSettings(appId, output, {
        dataRoot: join(root, 'data'),
        installedDepots: [{ depotId: appId + 1, installedManifestId: '1' }],
        defaults,
        products,
        session,
        fetcher,
      })
    const { steamSettingsDirectory: settings } = await generate()
    const manifest = join(settings, 'achievements.json')
    const images = join(settings, 'img')
    const first = await readFile(manifest, 'utf8')
    const [entry] = JSON.parse(first)
    expect(entry).toEqual({
      name: 'ACH.TEST',
      displayName: 'Test achievement',
      description: 'Finish the test',
      hidden: '1',
      icon: 'img/color.png',
      icon_gray: 'img/gray.png',
      unlock_percentage: 0,
    })
    expect(await readFile(join(settings, entry.icon))).toEqual(icon)
    expect(await readFile(join(settings, entry.icon_gray))).toEqual(icon)
    await writeFile(join(settings, 'leaderboards.txt'), 'custom=1=1\n')
    await writeFile(join(settings, 'controller', 'glyphs', 'button.png'), icon)

    servePage = false
    const unavailable = await generate()
    expect(unavailable.warnings).toContainEqual(
      expect.stringContaining('Achievement files unavailable'),
    )
    expect(await readFile(manifest, 'utf8')).toBe(first)

    // Settings produced before the layout change may still reference nested art.
    const legacyIcon = 'img/kalamata-achievements/color.png'
    await mkdir(join(images, 'kalamata-achievements'))
    await rename(join(settings, entry.icon), join(settings, legacyIcon))
    const legacy = JSON.stringify([{ ...entry, icon: legacyIcon }])
    await writeFile(manifest, legacy)
    await writeFile(join(images, 'manual.png'), 'custom image')

    servePage = true
    iconResponses.set('gray.png', () => new Response(icon.subarray(0, 8)))
    unlockedIcon = 'new.png'
    const incomplete = await generate()
    expect(incomplete.warnings).toContainEqual(
      expect.stringContaining('gray.png'),
    )
    expect(await readFile(manifest, 'utf8')).toBe(legacy)
    expect(await readFile(join(settings, legacyIcon))).toEqual(icon)
    expect(await readFile(join(settings, entry.icon_gray))).toEqual(icon)
    expect(await readdir(images)).not.toContain('new.png')

    iconResponses.delete('gray.png')
    serveRates = false
    embeddedRates = undefined
    const newIcon = join(images, 'new.png')
    await writeFile(newIcon, 'custom image at a conflicting path')
    await expect(generate()).rejects.toThrow('new.png')
    expect(await readFile(manifest, 'utf8')).toBe(legacy)
    expect(await readFile(newIcon, 'utf8')).toBe(
      'custom image at a conflicting path',
    )
    await writeFile(newIcon, icon)
    const refreshed = await generate()
    expect(refreshed.warnings).toContainEqual(
      expect.stringContaining('unlock rates unavailable'),
    )
    const [updated] = JSON.parse(await readFile(manifest, 'utf8'))
    expect(updated.unlock_percentage).toBe(0)
    expect(updated.icon).toBe('img/new.png')
    expect(await readFile(join(settings, updated.icon))).toEqual(icon)
    expect((await readdir(images)).sort()).toEqual([
      'gray.png',
      'manual.png',
      'new.png',
    ])
    expect(await readFile(join(settings, 'leaderboards.txt'), 'utf8')).toBe(
      'custom=1=1\n',
    )
    expect(
      await readFile(join(settings, 'controller', 'glyphs', 'button.png')),
    ).toEqual(icon)

    embeddedRates = { '10': '23.5', '11': 7.5 }
    includeMissingIcons = true
    const withFallbacks = await generate()
    expect(withFallbacks.warnings).not.toContainEqual(
      expect.stringContaining('unlock rates unavailable'),
    )
    const [withEmbeddedRate, missingIcons] = JSON.parse(
      await readFile(manifest, 'utf8'),
    )
    expect(withEmbeddedRate.unlock_percentage).toBe(23.5)
    expect(missingIcons.unlock_percentage).toBe(7.5)
    const unlocked = await readFile(join(settings, missingIcons.icon))
    const locked = await readFile(join(settings, missingIcons.icon_gray))
    expect(unlocked.subarray(0, 8)).toEqual(icon.subarray(0, 8))
    expect(locked.subarray(0, 8)).toEqual(icon.subarray(0, 8))
    expect(unlocked).not.toEqual(locked)

    serveRates = true
    embeddedRates = undefined
    await generate()
    const partialRates = JSON.parse(await readFile(manifest, 'utf8'))
    expect(partialRates).toMatchObject([
      { name: 'ACH.TEST', unlock_percentage: 0 },
      { name: 'ACH.NO_ICONS', unlock_percentage: 7.5 },
    ])

    iconResponses.set('gray.png', () => new Response(null, { status: 404 }))
    await generate()
    const [partiallyMissing] = JSON.parse(await readFile(manifest, 'utf8'))
    expect(partiallyMissing).toMatchObject({
      name: 'ACH.TEST',
      icon: 'img/new.png',
      icon_gray: missingIcons.icon_gray,
      unlock_percentage: 0,
    })
    expect(await readFile(join(settings, partiallyMissing.icon))).toEqual(icon)
    expect(await readFile(join(settings, partiallyMissing.icon_gray))).toEqual(
      locked,
    )
    expect(await readdir(images)).not.toContain('gray.png')

    iconResponses.set('new.png', () => new Response(null, { status: 410 }))
    const fresh = await generate(join(root, 'missing-art'))
    const freshJson = await readFile(
      join(fresh.steamSettingsDirectory, 'achievements.json'),
      'utf8',
    )
    expect(JSON.parse(freshJson)).toMatchObject([
      {
        name: 'ACH.TEST',
        icon: missingIcons.icon,
        icon_gray: missingIcons.icon_gray,
      },
      {
        name: 'ACH.NO_ICONS',
        icon: missingIcons.icon,
        icon_gray: missingIcons.icon_gray,
      },
    ])
    expect(
      await readFile(join(fresh.steamSettingsDirectory, missingIcons.icon)),
    ).toEqual(unlocked)
    expect(
      await readFile(
        join(fresh.steamSettingsDirectory, missingIcons.icon_gray),
      ),
    ).toEqual(locked)

    noAchievements = true
    const emptied = await generate()
    expect(emptied.warnings).not.toContainEqual(
      expect.stringContaining('Achievement files unavailable'),
    )
    expect(await readdir(settings)).not.toContain('achievements.json')
    expect(await readdir(images)).toEqual(['manual.png'])
    expect(await readFile(join(images, 'manual.png'), 'utf8')).toBe(
      'custom image',
    )
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('generates typed stats, progress, and translations and retains them on schema failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kalamata-settings-stats-'))
  const appId = 620
  const products = {
    getProductInfo: async (): Promise<ProductInfo> => ({
      appId,
      appinfo: {
        appid: `${appId}`,
        common: { name: 'Test game', type: 'Game', gameid: `${appId}` },
      },
      changenumber: 1,
      missingToken: false,
    }),
    getListedDlcInfo: noListedDlc,
  }
  const session = {
    getClient: async (): Promise<never> => {
      throw new Error('No controller mapping')
    },
  }
  const requestedNames: string[] = []
  let totalsAvailable = true
  let communityAvailable = true
  let title = 'Original title'
  const fetcher: Fetcher = async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'steamcommunity.com') {
      if (!communityAvailable) return new Response(null, { status: 503 })
      return achievementPage(appId, [
        [
          {
            api_name: 'ACH_MEASURE',
            name: title,
            description: 'Public description',
            hidden: false,
          },
          { api_name: 'ACH_PLAIN', name: 'No progress', hidden: false },
        ],
      ])
    }
    if (url.pathname.includes('GetGlobalAchievementPercentagesForApp'))
      return Response.json({ achievementpercentages: { achievements: [] } })
    for (const [key, name] of url.searchParams) {
      if (key.startsWith('name[')) requestedNames.push(name)
    }
    if (!totalsAvailable) return new Response(null, { status: 503 })
    return Response.json({
      response: {
        result: 1,
        globalstats: {
          'Exact.Stat_INT': { total: '9007199254740993' },
          'local.float': { total: '123.0' },
        },
      },
    })
  }
  let schema: Buffer | undefined
  let schemaFailed = false
  const dataRoot = join(root, 'data')
  const generate = () =>
    generateSteamSettings(appId, root, {
      dataRoot,
      installedDepots: [{ depotId: appId + 1, installedManifestId: '1' }],
      defaults,
      products,
      session,
      fetcher,
      readStatsSchema: async (id) => {
        if (schemaFailed) throw new Error('Steam session expired')
        if (schema) return parseStatsSchema(id, schema)
      },
    })
  // Binary KeyValues: 0 starts an object, 1 starts a string, and 8 closes an object.
  const node = (key: string, ...entries: Buffer[]): Buffer =>
    Buffer.concat([Buffer.from(`\0${key}\0`), ...entries, Buffer.of(8)])
  const field = (key: string, value: string) =>
    Buffer.from(`\x01${key}\0${value}\0`)
  const stat = (
    id: number,
    fields: Record<string, string>,
    ...children: Buffer[]
  ) =>
    node(
      String(id),
      ...Object.entries(fields).map(([key, value]) => field(key, value)),
      ...children,
    )
  const typedStats = [
    stat(0, {
      name: 'Exact.Stat_INT',
      type: '1',
      Default: '-17',
      aggregated: '1',
    }),
    stat(1, { name: 'local.float', type: 'FLOAT', default: '2.50' }),
    stat(2, { name: 'TestState_AVGRATE', type: '3' }),
  ]
  const measure = node(
    '0',
    field('name', 'ACH_MEASURE'),
    node(
      'display',
      node(
        'name',
        field('english', 'Older title'),
        field('german', 'Erfolg'),
        field('token', 'ACH_TITLE'),
      ),
      node('desc', field('german', 'Über den Erfolg')),
    ),
    node(
      'progress',
      field('min_val', '0'),
      field('max_val', '42'),
      node(
        'value',
        field('operation', 'statvalue'),
        field('operand1', 'Exact.Stat_INT'),
      ),
    ),
  )
  const plain = node(
    '1',
    field('name', 'ACH_PLAIN'),
    node(
      'display',
      node('name', field('german', 'Ohne Fortschritt')),
      node('desc', field('english', 'Signed-in description')),
    ),
  )
  const makeSchema = (id: number, stats: Buffer[], ...bits: Buffer[]) =>
    Buffer.concat([
      node(
        String(id),
        node(
          'stats',
          ...stats,
          stat(3, { type: 'ACHIEVEMENTS' }, node('bits', ...bits)),
        ),
      ),
      Buffer.of(8),
    ])
  const validSchema = makeSchema(appId, typedStats, measure, plain)

  try {
    const { steamSettingsDirectory } = await generateSteamSettings(
      appId,
      root,
      {
        dataRoot,
        defaults,
        products,
        session,
        fetcher,
        installedDepots: [{ depotId: appId + 1, installedManifestId: '1' }],
      },
    )
    const output = join(steamSettingsDirectory, 'stats.json')
    expect(await readdir(steamSettingsDirectory)).not.toContain('stats.json')
    await writeFile(output, '[]')
    schema = validSchema
    await generate()
    const typed = await readFile(output, 'utf8')
    expect(JSON.parse(typed)).toEqual([
      {
        name: 'Exact.Stat_INT',
        type: 'int',
        default: '-17',
        global: '9007199254740993',
      },
      { name: 'local.float', type: 'float', default: '2.50', global: '0' },
      { name: 'TestState_AVGRATE', type: 'avgrate', default: '0', global: '0' },
    ])
    expect(requestedNames).toEqual(['Exact.Stat_INT'])
    const readAchievements = async () =>
      JSON.parse(
        await readFile(
          join(steamSettingsDirectory, 'achievements.json'),
          'utf8',
        ),
      )
    const progress = {
      min_val: '0',
      max_val: '42',
      value: { operation: 'statvalue', operand1: 'Exact.Stat_INT' },
    }
    expect(await readAchievements()).toMatchObject([
      {
        name: 'ACH_MEASURE',
        displayName: { english: title, german: 'Erfolg', token: 'ACH_TITLE' },
        description: {
          english: 'Public description',
          german: 'Über den Erfolg',
        },
        progress,
      },
      {
        name: 'ACH_PLAIN',
        displayName: { english: 'No progress', german: 'Ohne Fortschritt' },
        description: { english: 'Signed-in description' },
      },
    ])

    schemaFailed = true
    title = 'Updated public title'
    expect((await generate()).stats).toBe('retained')
    expect(await readFile(output, 'utf8')).toBe(typed)
    expect(await readAchievements()).toMatchObject([
      { displayName: { english: title, german: 'Erfolg' }, progress },
      {
        displayName: { english: 'No progress', german: 'Ohne Fortschritt' },
        description: { english: 'Signed-in description' },
      },
    ])

    schemaFailed = false
    schema = undefined
    await generate()
    expect(await readFile(output, 'utf8')).toBe(typed)
    schema = makeSchema(400, typedStats, measure, plain)
    const mismatched = await generate()
    expect(mismatched.warnings.join('\n')).toContain('does not match AppID 620')
    expect(await readFile(output, 'utf8')).toBe(typed)
    schema = Buffer.from('\x01620')
    await generate()
    expect(await readFile(output, 'utf8')).toBe(typed)

    schema = validSchema
    communityAvailable = false
    await generate()
    expect(await readAchievements()).toMatchObject([
      { displayName: { english: title, german: 'Erfolg' }, progress },
      { displayName: { english: 'No progress', german: 'Ohne Fortschritt' } },
    ])
    communityAvailable = true
    totalsAvailable = false
    const withoutTotals = await generate()
    expect(withoutTotals.warnings).toContain(
      'Steam global stat totals unavailable.',
    )
    expect(JSON.parse(await readFile(output, 'utf8'))).toEqual(
      JSON.parse(typed).map((stat: object) => ({ ...stat, global: '0' })),
    )

    schema = makeSchema(appId, typedStats, plain)
    await generate()
    expect((await readAchievements())[0]).toMatchObject({
      displayName: { english: title, german: 'Erfolg' },
      progress,
    })

    schema = makeSchema(appId, typedStats.slice(1), plain)
    await generate()
    expect((await readAchievements())[0]).not.toHaveProperty('progress')

    schema = validSchema
    await generate()
    schema = makeSchema(
      appId,
      typedStats,
      node('0', field('name', 'ACH_MEASURE')),
      plain,
    )
    await generate()
    expect((await readAchievements())[0]).not.toHaveProperty('progress')
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('recovers interrupted settings before fetching and excludes a concurrent run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kalamata-settings-recovery-'))
  const output = join(root, 'output')
  const dataRoot = join(root, 'data')
  const appId = 620
  const product: ProductInfo = {
    appId,
    appinfo: {
      appid: `${appId}`,
      common: { name: 'Test game', type: 'Game', gameid: `${appId}` },
    },
    changenumber: 1,
    missingToken: false,
  }
  const products = {
    getProductInfo: async () => product,
    getListedDlcInfo: noListedDlc,
  }
  const session = {
    getClient: async (): Promise<never> => {
      throw new Error('No controller mapping')
    },
  }
  const generate = (source = products, directory = output) =>
    generateSteamSettings(appId, directory, {
      dataRoot,
      installedDepots: [{ depotId: appId + 1, installedManifestId: '1' }],
      defaults,
      products: source,
      session,
      fetcher: emptyAchievements,
    })
  try {
    const { steamSettingsDirectory: settings } = await generate()
    const manualFile = join(settings, 'leaderboards.txt')
    await writeFile(manualFile, 'custom=1=1\n')
    const stage = join(output, '.steam_settings.stage')
    const next = join(stage, 'next')
    await mkdir(next, { recursive: true })
    await writeFile(join(next, 'steam_appid.txt'), '999\n')
    await expect(generate()).rejects.toThrow('Cannot verify')
    expect(await readFile(join(next, 'steam_appid.txt'), 'utf8')).toBe('999\n')
    expect(await readFile(manualFile, 'utf8')).toBe('custom=1=1\n')

    await writeFile(
      `${stage}.owner`,
      'Kalamata steam_settings publication v1\n',
    )
    await rename(settings, join(stage, 'previous'))

    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const alias = join(root, 'alias')
    await symlink(
      output,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const retry = generate({
      ...products,
      getProductInfo: async () => {
        entered.resolve()
        await finish.promise
        throw new Error('Steam unavailable')
      },
    })
    try {
      await Promise.race([entered.promise, retry])
      expect(await readFile(manualFile, 'utf8')).toBe('custom=1=1\n')
      await expect(generate()).rejects.toThrow('Another generator')
      await expect(generate(products, alias)).rejects.toThrow(
        'Another generator',
      )
    } finally {
      finish.resolve()
      await expect(retry).rejects.toThrow('Steam unavailable')
    }

    await generate()
    expect(await readFile(manualFile, 'utf8')).toBe('custom=1=1\n')
    expect(await readdir(output)).toEqual(['steam_settings'])
    const installations = join(dataRoot, 'installations')
    expect(await readdir(installations, { recursive: true })).toContainEqual(
      expect.stringMatching(/^[a-f0-9]{64}[/\\]steam-settings\.lock$/u),
    )
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('regeneration retains bindings on failed refresh and retires only unchanged generated bindings on removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kalamata-settings-controller-'))
  const appId = 620
  let mapping: 'absent' | 'legacy' | 'invalid' = 'absent'
  let downloadAvailable = true
  const products = {
    getProductInfo: async (): Promise<ProductInfo> => {
      const config = {
        installdir: 'Test game',
        steamcontrollerconfigdetails: { 100: { controller_type: 1 } },
      }
      const appinfo = {
        appid: `${appId}`,
        common: { name: 'Test game', type: 'Game', gameid: `${appId}` },
        steamcontrollerconfigfileids: mapping === 'legacy' ? '100' : undefined,
        config: mapping === 'absent' ? undefined : config,
      } as const
      return { appId, appinfo, changenumber: 1, missingToken: false }
    },
    getListedDlcInfo: noListedDlc,
  }
  const session = {
    getClient: async () =>
      ({
        getPublishedFileDetails: async () => ({
          files: {
            100: {
              result: 1,
              visibility: 0,
              file_url: 'https://cdn.akamai.steamstatic.com/layout.vdf',
            },
          },
        }),
      }) as never,
  }
  const vdf = `"controller_mappings" {
    "controller_type" "controller_xboxone"
    "group" { "id" "1" "mode" "joystick_move" "gameactions" {
      "Stale" "Move" "Edited" "Move" "Custom" "Move" "ΟΣ" "Move" "οσ" "Move"
    } }
    "preset" { "name" "Stale" "group_source_bindings" { "1" "joystick active" } }
    "preset" { "name" "Edited" "group_source_bindings" { "1" "joystick active" } }
    "preset" { "name" "Custom" "group_source_bindings" { "1" "joystick active" } }
    "preset" { "name" "ΟΣ" "group_source_bindings" { "1" "joystick active" } }
    "preset" { "name" "οσ" "group_source_bindings" { "1" "joystick active" } }
  }`
  const fetcher: Fetcher = (input) =>
    new URL(String(input)).pathname.endsWith('.vdf')
      ? Promise.resolve(
          downloadAvailable
            ? new Response(vdf)
            : new Response(null, { status: 503 }),
        )
      : emptyAchievements(input)
  const generate = () =>
    generateSteamSettings(appId, root, {
      dataRoot: join(root, 'data'),
      installedDepots: [{ depotId: appId + 1, installedManifestId: '1' }],
      defaults,
      products,
      session,
      fetcher,
    })
  try {
    const { steamSettingsDirectory } = await generate()
    const controller = join(steamSettingsDirectory, 'controller')
    await writeFile(join(controller, 'custom.txt'), 'Manual=A\n')

    mapping = 'legacy'
    await generate()
    expect((await readdir(controller)).sort()).toEqual([
      'Edited.txt',
      'Stale.txt',
      'custom.txt',
      'glyphs',
      'ΟΣ.txt',
    ])
    await writeFile(join(controller, 'Edited.txt'), 'Manual=B\n')
    await generate()
    expect(await readFile(join(controller, 'Edited.txt'), 'utf8')).toBe(
      'Manual=B\n',
    )

    downloadAvailable = false
    await generate()
    expect(await readFile(join(controller, 'Stale.txt'), 'utf8')).toBe(
      'Move=LJOY=joystick_move\n',
    )
    const app = await readFile(
      join(steamSettingsDirectory, 'configs.app.ini'),
      'utf8',
    )
    const config = savedIniSection(app, 'app::controller')
    expect(config).toContain('steam_input=1')
    expect(config).toContain('type=XBOXONE')

    mapping = 'invalid'
    const incomplete = await generate()
    expect(incomplete.warnings).toContain(
      'Steam returned incomplete controller metadata.',
    )
    expect(await readFile(join(controller, 'Stale.txt'), 'utf8')).toBe(
      'Move=LJOY=joystick_move\n',
    )

    mapping = 'absent'
    await generate()
    expect((await readdir(controller)).sort()).toEqual([
      'Edited.txt',
      'custom.txt',
      'glyphs',
    ])
    expect(await readFile(join(controller, 'custom.txt'), 'utf8')).toBe(
      'Manual=A\n',
    )
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('downloads large achievement sets without starting all icon requests at once', async () => {
  const appId = 620
  const achievements = Array.from({ length: 60 }, (_, index) => ({
    api_name: `ACH_${index}`,
    name: `Achievement ${index}`,
    hidden: false,
    icon_achieved: `color-${index}.png`,
    icon_unachieved: `gray-${index}.png`,
  }))
  let inFlight = 0
  let peak = 0
  const result = await loadAchievementSettings(appId, async (input, init) => {
    const host = new URL(String(input)).hostname
    if (host === 'steamcommunity.com')
      return achievementPage(appId, [achievements])
    if (host === 'api.steampowered.com')
      return Response.json({ achievementpercentages: { achievements: [] } })
    expect(init?.signal?.aborted).toBe(false)
    peak = Math.max(peak, ++inFlight)
    await Promise.resolve()
    inFlight--
    return new Response(icon)
  })
  expect(result.files?.images.size).toBe(120)
  expect(peak).toBeGreaterThan(1)
  expect(peak).toBeLessThan(120)
})

const emptyAchievements: Fetcher = async (input) => {
  const appId = Number(new URL(String(input)).pathname.split('/').at(-1))
  return achievementPage(appId, [])
}

async function noListedDlc() {
  return { listedDlcAppIds: [], dlcProducts: [], failedDlcAppIds: [] }
}

function achievementPage(
  appId: number,
  groups: object[][],
  percentages?: Record<string, number | string>,
): Response {
  const queryData = JSON.stringify({
    queries: [
      {
        queryKey: ['achievements', appId, 'schema_v2'],
        state: {
          data: {
            appid: appId,
            groups: groups.map((achievements) => ({ achievements })),
          },
        },
      },
      {
        queryKey: ['achievements', appId, 'globalpercentages'],
        state: { data: { percentages } },
      },
    ],
  })
  const state = JSON.stringify({ renderContext: { queryData } })
  return new Response(
    `<script id="valve-ssr-data" type="application/json">${state}</script>`,
  )
}

test('converts only supported active Xbox bindings, including repeated keys', () => {
  const vdf = `// Controller fixture
  "controller_mappings" {
    "controller_type" "controller_xboxone"
    "group" { "id" "1" "mode" "four_buttons"
      "inputs" {
        "button_a" { "activators" {
          "Full_Press" { "bindings" {
            "binding" "game_action Menu Confirm, Confirm"
            "binding" "game_action Menu Select, Select"
          } }
          "Long_Press" { "bindings" { "binding" "game_action Menu Unsupported" } }
        } }
        "button_b" { "activators" { "Full_Press" { "bindings" { "binding" "game_action Menu Confirm" } } } }
      }
    }
    "group" { "id" "2" "mode" "joystick_camera" "gameactions" { "Play" "Camera" } }
    "group" { "id" "3" "mode" "joystick_move" "gameactions" { "Play" "Inactive" } }
    "preset" { "name" "Menu" "group_source_bindings" { "1" "button_diamond active" } }
    "preset" { "name" "Play" "group_source_bindings" {
      "2" "joystick inactive"
      "2" "right_joystick active"
      "3" "joystick inactive"
    } }
    "preset" { "name" "../outside" "group_source_bindings" { "1" "button_diamond active" } }
  }`
  const result = parseControllerVdf(vdf)
  expect(result.type).toBe('controller_xboxone')
  expect(result.actionSets).toEqual(
    new Map([
      ['Menu.txt', 'Confirm=A,B\nSelect=A\n'],
      ['Play.txt', 'Camera=RJOY=joystick_camera\n'],
    ]),
  )
  expect(result.skipped.size).toBeGreaterThan(0)
  expect(() => parseControllerVdf(vdf.slice(0, -1))).toThrow()
})
