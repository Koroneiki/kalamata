import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  listGoldbergIni,
  saveGoldbergIni,
} from '../../src/backend/steam-settings/ini-editor.ts'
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
