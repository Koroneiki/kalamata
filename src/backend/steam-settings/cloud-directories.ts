import { z } from 'zod'

const text = z.string().trim().catch('')
const paths = z.record(z.string(), text).catch({})
const saveSchema = z
  .object({
    root: text.transform((value) => value.toLowerCase()),
    path: text,
    platforms: paths.transform((values) =>
      Object.values(values).map((value) => value.toLowerCase()),
    ),
  })
  .optional()
  .catch(undefined)
const overrideSchema = z
  .object({
    root: text.transform((value) => value.toLowerCase()),
    os: text.transform((value) => value.toLowerCase()),
    oscompare: text,
    useinstead: text,
    addpath: text,
    pathtransforms: z
      .record(z.string(), z.object({ find: text, replace: text }))
      .catch({}),
  })
  .optional()
  .catch(undefined)
export const ufsSchema = z
  .object({
    savefiles: z.record(z.string(), saveSchema).catch({}),
    rootoverrides: z.record(z.string(), overrideSchema).catch({}),
  })
  .optional()
  .catch(undefined)

const platforms = [
  {
    name: 'windows',
    section: 'win',
    roots: [
      'gameinstall',
      'WinMyDocuments',
      'WinAppDataLocal',
      'WinAppDataLocalLow',
      'WinAppDataRoaming',
      'WinSavedGames',
    ],
  },
  {
    name: 'linux',
    section: 'linux',
    roots: [
      'gameinstall',
      'LinuxHome',
      'LinuxXdgDataHome',
      'SteamCloudDocuments',
    ],
  },
]

export function cloudDirectories(ufs: z.infer<typeof ufsSchema>): string[][] {
  if (!ufs) return []
  const overrides = Object.values(ufs.rootoverrides)
  return platforms.flatMap(({ name, section, roots }) => {
    const paths = Object.values(ufs.savefiles).flatMap((save) =>
      save && appliesToPlatform(save.platforms, name)
        ? pathsForPlatform(save, overrides, name)
        : [],
    )
    const directories = new Set(
      paths.flatMap(({ root, path }) => {
        const directory = formatDirectory(roots, root, path)
        return directory ? [directory] : []
      }),
    )
    return directories.size
      ? [
          [
            `[app::cloud_save::${section}]`,
            ...[...directories].map((dir, index) => `dir${index + 1}=${dir}`),
          ],
        ]
      : []
  })
}

function appliesToPlatform(platforms: string[], name: string) {
  return (
    !platforms.length || platforms.includes('all') || platforms.includes(name)
  )
}

function pathsForPlatform(
  save: NonNullable<z.infer<typeof saveSchema>>,
  overrides: z.infer<typeof overrideSchema>[],
  name: string,
) {
  const matching = overrides.flatMap((override) =>
    override && override.root === save.root && matchesOverrideOs(override, name)
      ? [applyOverride(override, save.path)]
      : [],
  )
  return matching.length ? matching : [{ root: save.root, path: save.path }]
}

function matchesOverrideOs(
  override: NonNullable<z.infer<typeof overrideSchema>>,
  name: string,
) {
  if (!override.os) return false
  if (override.oscompare === '!=') return override.os !== name
  return ['', '='].includes(override.oscompare) && override.os === name
}

function applyOverride(
  override: NonNullable<z.infer<typeof overrideSchema>>,
  path: string,
) {
  let transformed = path.replaceAll('\\', '/')
  for (const { find, replace } of Object.values(override.pathtransforms)) {
    const search = find.replaceAll('\\', '/')
    const replacement = replace.replaceAll('\\', '/')
    if (search)
      transformed = transformed.replaceAll(
        new RegExp(RegExp.escape(search), 'giu'),
        () => replacement,
      )
    else if (!transformed) transformed = replacement
  }
  return {
    root: override.useinstead,
    path: [override.addpath, transformed].filter(Boolean).join('/'),
  }
}

function formatDirectory(roots: string[], root: string, path: string) {
  const supportedRoot = roots.find(
    (name) => name.toLowerCase() === root.toLowerCase(),
  )
  if (!supportedRoot) return
  const normalized = path.replaceAll('\\', '/')
  const parts = normalized.split('/').filter((part) => part && part !== '.')
  // Only emit paths relative to a VS26 root. Steam's "/" means the root itself.
  if (
    /^\/\/|[:*?"<>|\p{Cc}]/u.test(normalized) ||
    parts.some((part) => /[. ]$/u.test(part))
  )
    return
  const suffix = parts.join('/')
  const variables = /\{(?:64BitSteamID|Steam3AccountID)\}/giu
  if (/[{}]/u.test(suffix.replaceAll(variables, ''))) return
  const formatted = suffix
    .replaceAll(/\{64BitSteamID\}/giu, '{::64BitSteamID::}')
    .replaceAll(/\{Steam3AccountID\}/giu, '{::Steam3AccountID::}')
  return [`{::${supportedRoot}::}`, formatted].filter(Boolean).join('/')
}
