import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gbeSettingsExampleFiles } from '../cold-client/dependency-schema.ts'

const sampleEntries = new Map([
  ['[app::dlcs]', /^\d+$/u],
  ['[app::paths]', /^\d+$/u],
  ['[app::cloud_save::win]', /^dir\d+$/u],
  ['[app::cloud_save::linux]', /^dir\d+$/u],
])

export interface SteamSettingsDefaults {
  ini: ReadonlyMap<string, string>
  assets: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>
}

export async function readSteamSettingsDefaults(
  examples: string,
): Promise<SteamSettingsDefaults> {
  const ini = await Promise.all(
    gbeSettingsExampleFiles.map(
      async (name) =>
        [
          name.replace('.EXAMPLE', ''),
          await readFile(join(examples, name), 'utf8'),
        ] as const,
    ),
  )
  const avatars = new Map<string, Uint8Array>()
  for (const name of ['account_avatar', 'account_avatar_default']) {
    const path = join(examples, `${name}.EXAMPLE.jpg`)
    if ((await lstat(path, { throwIfNoEntry: false }))?.isFile())
      avatars.set(`${name}.jpg`, await readFile(path))
  }
  const assets = new Map([['', avatars]])
  for (const [source, target] of [
    ['controller.EXAMPLE/glyphs', 'controller/glyphs'],
    ['fonts.EXAMPLE', 'fonts'],
    ['sounds.EXAMPLE', 'sounds'],
  ] as const) {
    const path = join(examples, source)
    if (!(await lstat(path, { throwIfNoEntry: false }))?.isDirectory()) continue
    const files = new Map<string, Uint8Array>()
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isFile())
        files.set(entry.name, await readFile(join(path, entry.name)))
    }
    if (files.size) assets.set(target, files)
  }
  return { ini: new Map(ini), assets }
}

export function configFiles(
  defaults: SteamSettingsDefaults,
  appSections: string[][],
  language: string,
) {
  // Keep the game preset while inheriting new settings from the installed GBE release.
  const edits = new Map([
    ['configs.app.ini', [['[app::general]', 'purchase_date='], ...appSections]],
    [
      'configs.main.ini',
      [
        [
          '[main::general]',
          'enable_account_avatar=1',
          'crash_printer_location=./EMU_CRASHES.txt',
        ],
        ['[main::connectivity]', 'disable_lan_only=1'],
        [
          '[main::misc]',
          'disable_steamoverlaygameid_env_var=1',
          'steam_game_stats_reports_dir=',
          'free_weekend=1',
        ],
      ],
    ],
    [
      'configs.user.ini',
      [
        [
          '[user::general]',
          'account_name=gse_user',
          'account_steamid=76561197960287930',
          `language=${language}`,
        ],
        ['[user::saves]', 'local_save_path='],
      ],
    ],
  ])
  return Array.from(
    defaults.ini,
    ([name, template]) =>
      [name, editIni(template, edits.get(name) ?? [])] as const,
  )
}

function editIni(template: string, edits: string[][]) {
  const sections = new Map(
    edits.map(([heading, ...lines]) => [heading?.trim().toLowerCase(), lines]),
  )
  const lineEnding = template.includes('\r\n') ? '\r\n' : '\n'
  const updated = template
    .split(/(?=^[ \t]*\[)/mu)
    .map((section) => {
      const heading = section.split('\n', 1)[0]?.trim().toLowerCase()
      if (!heading) return section
      const updates = sections.get(heading) ?? []
      sections.delete(heading)
      return editSection(
        section,
        updates,
        sampleEntries.get(heading),
        lineEnding,
      )
    })
    .join('')
  // Future GBE releases may omit a section that Kalamata still needs.
  const missing = [...sections].flatMap(([heading, lines]) =>
    heading && lines.length ? [[heading, ...lines].join(lineEnding)] : [],
  )
  if (!missing.length) return updated
  return (
    [updated.trimEnd(), ...missing].filter(Boolean).join(lineEnding.repeat(2)) +
    lineEnding
  )
}

function editSection(
  section: string,
  edits: string[],
  samples: RegExp | undefined,
  lineEnding: string,
) {
  if (!edits.length && !samples) return section
  const updates = new Map<string, string>()
  for (const line of edits) {
    const key = iniKey(line)
    if (key) updates.set(key, line)
  }
  const body = section.trimEnd()
  const lines = body.split(/\r?\n/u).map((line) => {
    const key = iniKey(line)
    if (!key) return line
    // Keep sample values visible as documentation, independent of the app's data.
    if (samples?.test(key)) return `#${line}`
    const replacement = updates.get(key)
    updates.delete(key)
    return replacement ?? line
  })
  return (
    [...lines, ...updates.values()].join(lineEnding) +
    section.slice(body.length)
  )
}

function iniKey(line: string) {
  return /^[ \t]*([^#;=\s][^=]*?)\s*=/u.exec(line)?.[1]?.toLowerCase()
}

export async function copyDefaultAssets(
  next: string,
  defaults: SteamSettingsDefaults,
) {
  for (const [relative, files] of defaults.assets) {
    const directory = await ensureAssetDirectory(next, relative)
    if (!directory) continue
    for (const [name, content] of files) {
      const path = join(directory, name)
      if (!(await lstat(path, { throwIfNoEntry: false })))
        await writeFile(path, content, { flag: 'wx' })
    }
  }
}

async function ensureAssetDirectory(next: string, relative: string) {
  let directory = next
  for (const segment of relative.split('/').filter(Boolean)) {
    directory = join(directory, segment)
    const entry = await lstat(directory, { throwIfNoEntry: false })
    // Regeneration never replaces an existing asset or follows a saved symlink.
    if (entry && !entry.isDirectory()) return
    if (!entry) await mkdir(directory)
  }
  return directory
}
