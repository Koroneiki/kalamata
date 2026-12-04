import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  listGoldbergIni,
  saveGoldbergIni,
} from '../../src/backend/steam-settings/ini-editor.ts'
import { parseIni } from '../../src/backend/steam-settings/ini.ts'
import { refreshIni } from '../../src/backend/steam-settings/refresh-ini.ts'
import { removeTemporaryDirectory } from '../helpers/filesystem.ts'

test('INI edits preserve comments, formatting, and encoding, and reject stale edits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kalamata-goldberg-ini-'))
  const path = 'ColdClientLoader.ini'
  const filename = join(root, path)
  const original =
    '# Loader options\r\n[SteamClient]\r\n; Arguments go here\r\n  ExeCommandLine = old=value  \r\n\r\n[Another]\r\nExeCommandLine=keep'
  const encode = (contents: string) =>
    Buffer.from(`\uFEFF${contents}`, 'utf16le')
  try {
    await writeFile(filename, encode(original))
    const [file] = await listGoldbergIni(root)
    expect(file?.sections[0]?.comments).toEqual(['Loader options'])
    const field = file?.sections[0]?.fields[0]
    expect(field?.comments).toEqual(['Arguments go here'])
    expect(field?.value).toBe('old=value')
    const updated = await saveGoldbergIni(root, path, file!.revision, [
      { line: field!.line, value: 'new=value' },
    ])
    const expected = encode(original.replace('old=value', 'new=value'))
    expect(await readFile(filename)).toEqual(expected)
    expect(updated.sections[0]?.fields[0]?.value).toBe('new=value')
    await expect(
      saveGoldbergIni(root, path, file!.revision, [
        { line: field!.line, value: 'stale' },
      ]),
    ).rejects.toThrow('changed on disk')
    expect(await readFile(filename)).toEqual(expected)
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('DLC changes update only known assignments, including mixed additions and removals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kalamata-goldberg-dlcs-'))
  const path = 'steam_settings/configs.app.ini'
  try {
    await mkdir(join(root, 'steam_settings'))
    await writeFile(
      join(root, path),
      '[app::dlcs]\r\n;1234=Example DLC\r\n100=First=DLC\r\n[app::dlcs]\r\n200=Second\r\n[app::paths]\r\n100=unchanged',
    )
    const [initial] = await listGoldbergIni(root)
    expect(initial!.dlcs.map(({ appId }) => appId)).toEqual(['100', '200'])
    await expect(
      saveGoldbergIni(root, path, initial!.revision, [
        { line: 2, value: 'New name' },
      ]),
    ).rejects.toThrow()
    const disabled = await saveGoldbergIni(root, path, initial!.revision, [
      { appId: '200', enabled: false },
    ])
    const updated = await saveGoldbergIni(root, path, disabled.revision, [
      { appId: '100', enabled: false },
      { appId: '200', enabled: true },
    ])
    expect(updated.dlcs).toEqual([
      { appId: '100', name: 'First=DLC', enabled: false },
      { appId: '200', name: 'Second', enabled: true },
    ])
    expect(await readFile(join(root, path), 'utf8')).toBe(
      '[app::dlcs]\r\n;1234=Example DLC\r\n[app::dlcs]\r\n200=Second\r\n[app::paths]\r\n100=unchanged',
    )
  } finally {
    await removeTemporaryDirectory(root)
  }
})

test('regeneration inserts keys into the right section when adding new sections at EOF', () => {
  const saved = '[user::saves]\n'
  const generated =
    '[user::general]\naccount_name=Example\n[user::saves]\nlocal_save_path=\n'
  const refreshed = refreshIni(generated, saved, undefined, new Map())
  const sections = parseIni(refreshed).sections.filter(({ name }) => name)
  expect(
    sections.map(({ name, fields }) => [name, fields.map(({ key }) => key)]),
  ).toEqual([
    ['user::saves', ['local_save_path']],
    ['user::general', ['account_name']],
  ])
})

test('regeneration retires unchanged managed entries when the source removes their entire section', () => {
  const saved =
    '[app::cloud_save::win]\ndir1=Old generated path\ndir2=User override\n'
  const previous = new Map([
    ['app::cloud_save::win/dir1', 'Old generated path'],
    ['app::cloud_save::win/dir2', 'Other generated path'],
  ])
  expect(refreshIni('', saved, previous, new Map())).toBe(
    '[app::cloud_save::win]\ndir2=User override\n',
  )
})

test('regeneration adds newly published paths alongside template examples, without enabling user-commented paths', () => {
  const saved = '[app::cloud_save::win]\n#dir1=Example/path\n;dir2=User path\n'
  const generated =
    '[app::cloud_save::win]\n#dir1=Example/path\ndir1=First path\ndir2=Second path\n'
  const refreshed = refreshIni(generated, saved, new Map(), new Map())
  expect(refreshed).toContain('#dir1=Example/path\n;dir2=User path')
  const cloud = parseIni(refreshed).sections.find(({ name }) => name)
  expect(cloud?.fields.map(({ key, value }) => [key, value])).toEqual([
    ['dir1', 'First path'],
  ])
})
