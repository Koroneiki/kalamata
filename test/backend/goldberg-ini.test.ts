import { expect, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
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
