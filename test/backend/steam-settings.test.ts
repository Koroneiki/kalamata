import { expect, test } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Fetcher } from '../../src/backend/shared/network-diagnostics.ts'
import { parseControllerVdf } from '../../src/backend/steam-settings/controller-vdf.ts'
import { generateSteamSettings } from '../../src/backend/steam-settings/generator.ts'
import { ProductInfoService } from '../../src/backend/steam/product-info-service.ts'
import type { ProductInfo } from '../../src/backend/steam/types.ts'

test('generates published metadata and preserves the previous output for an unknown AppID', async () => {
  const apps = new Map([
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
        extended: { listofdlc: '200,201,200' },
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
    [200, { common: { name: 'First add-on' }, depots: { 202: {} } }],
    [300, { common: { name: 'Second add-on' } }],
    [400, { common: { name: 'Sparse tool' } }],
  ])
  const session = {
    getClient: async () =>
      ({
        getProductInfo: async (ids: number[]) => ({
          apps: Object.fromEntries(
            ids.flatMap((id) => {
              const appinfo = apps.get(id)
              return appinfo
                ? [[id, { appinfo, changenumber: 1, missingToken: false }]]
                : []
            }),
          ),
          packages: {},
          unknownApps: ids.filter((id) => !apps.has(id)),
          unknownPackages: [],
        }),
        getPublishedFileDetails: async () => ({ files: {} }),
      }) as never,
  }
  const products = new ProductInfoService(session)
  const root = await mkdtemp(join(tmpdir(), 'kalamata-steam-settings-'))
  try {
    const { steamSettingsDirectory, warnings } = await generateSteamSettings(
      100,
      root,
      products,
      session,
      emptyAchievements,
    )
    const read = (file: string) =>
      readFile(join(steamSettingsDirectory, file), 'utf8')
    const app = await read('configs.app.ini')
    expect(app).toContain(
      '[app::dlcs]\nunlock_all=0\n200=First add-on\n201=\n300=Second add-on',
    )
    expect(app).toContain(
      '[app::cloud_save::win]\ndir1={::WinAppDataRoaming::}/Sample/{::64BitSteamID::}',
    )
    expect(app).toContain(
      '[app::cloud_save::linux]\ndir1={::LinuxHome::}/.config/sample/{::64BitSteamID::}',
    )
    expect(app).not.toContain('outside')
    expect(await read('steam_appid.txt')).toBe('100\n')
    expect(await read('supported_languages.txt')).toBe('german\n')
    expect(await read('configs.user.ini')).toContain('\nlanguage=german\n')
    expect(await read('depots.txt')).toBe('101\n102\n202\n')
    expect(JSON.parse(await read('branches.json'))).toEqual([
      { name: 'public', build_id: 23, time_updated: 12345 },
      { name: 'beta', protected: true },
    ])
    expect(warnings).toHaveLength(1)
    expect(await readdir(steamSettingsDirectory)).not.toContain('controller')

    await expect(
      generateSteamSettings(999, root, products, session),
    ).rejects.toThrow('999')
    expect(await read('steam_appid.txt')).toBe('100\n')
    expect(await read('configs.app.ini')).toBe(app)

    await generateSteamSettings(400, root, products, session, emptyAchievements)
    expect(await read('steam_appid.txt')).toBe('400\n')
    expect((await readdir(steamSettingsDirectory)).sort()).toEqual([
      'configs.app.ini',
      'configs.main.ini',
      'configs.overlay.ini',
      'configs.user.ini',
      'steam_appid.txt',
    ])
    expect(await readdir(root)).toEqual(['steam_settings'])
  } finally {
    await rm(root, { recursive: true, force: true })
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
    getListedDlcInfo: async () => ({ listedDlcAppIds: [], dlcProducts: [] }),
  }
  const session = {
    getClient: async () => {
      throw new Error('No controller mapping')
    },
  }
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0BsAAAAASUVORK5CYII=',
    'base64',
  )
  const achievement = {
    api_name: 'ACH.TEST',
    name: 'Test achievement',
    description: 'Finish the test',
    hidden: true,
    icon_achieved: 'color.png',
    icon_unachieved: 'gray.png',
  }
  let servePage = true
  let serveRates = true
  let brokenIcon = false
  let unlockedIcon = 'color.png'
  const fetcher: Fetcher = async (input) => {
    const url = new URL(String(input))
    switch (url.hostname) {
      case 'steamcommunity.com':
        return servePage
          ? achievementPage(appId, [
              [{ ...achievement, icon_achieved: unlockedIcon }],
            ])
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
        return new Response(
          brokenIcon && url.pathname.endsWith('/gray.png')
            ? 'not an image'
            : icon,
        )
    }
  }

  const root = await mkdtemp(join(tmpdir(), 'kalamata-steam-achievements-'))
  try {
    const generate = () =>
      generateSteamSettings(appId, root, products, session, fetcher)
    const { steamSettingsDirectory: settings } = await generate()
    const manifest = join(settings, 'achievements.json')
    const first = await readFile(manifest, 'utf8')
    const [entry] = JSON.parse(first)
    expect(entry).toEqual({
      name: 'ACH.TEST',
      displayName: 'Test achievement',
      description: 'Finish the test',
      hidden: '1',
      icon: 'img/kalamata-achievements/color.png',
      icon_gray: 'img/kalamata-achievements/gray.png',
      unlock_percentage: 0,
    })
    expect(await readFile(join(settings, entry.icon))).toEqual(icon)
    expect(await readFile(join(settings, entry.icon_gray))).toEqual(icon)
    await writeFile(join(settings, 'leaderboards.txt'), 'custom=1=1\n')
    await mkdir(join(settings, 'controller', 'glyphs'), { recursive: true })
    await writeFile(join(settings, 'controller', 'glyphs', 'button.png'), icon)

    servePage = false
    const unavailable = await generate()
    expect(unavailable.warnings).toContainEqual(
      expect.stringContaining('Achievement files unavailable'),
    )
    expect(await readFile(manifest, 'utf8')).toBe(first)

    servePage = true
    brokenIcon = true
    unlockedIcon = 'new.png'
    const incomplete = await generate()
    expect(incomplete.warnings).toContainEqual(
      expect.stringContaining('gray.png'),
    )
    expect(await readFile(manifest, 'utf8')).toBe(first)
    expect(await readFile(join(settings, entry.icon_gray))).toEqual(icon)
    expect(
      await readdir(join(settings, 'img', 'kalamata-achievements')),
    ).not.toContain('new.png')

    brokenIcon = false
    serveRates = false
    const refreshed = await generate()
    expect(refreshed.warnings).toContainEqual(
      expect.stringContaining('unlock rates unavailable'),
    )
    const [updated] = JSON.parse(await readFile(manifest, 'utf8'))
    expect(updated).not.toHaveProperty('unlock_percentage')
    expect(await readFile(join(settings, updated.icon))).toEqual(icon)
    expect(
      await readdir(join(settings, 'img', 'kalamata-achievements')),
    ).not.toContain('color.png')
    expect(await readFile(join(settings, 'leaderboards.txt'), 'utf8')).toBe(
      'custom=1=1\n',
    )
    expect(
      await readFile(join(settings, 'controller', 'glyphs', 'button.png')),
    ).toEqual(icon)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const emptyAchievements: Fetcher = async (input) => {
  const appId = Number(new URL(String(input)).pathname.split('/').at(-1))
  return achievementPage(appId, [])
}

function achievementPage(appId: number, groups: object[][]): Response {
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
