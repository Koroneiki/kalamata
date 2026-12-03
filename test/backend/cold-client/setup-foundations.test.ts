import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { updateColdClientLoaderIni } from '../../../src/backend/cold-client/ini.ts'
import {
  assertCoreUpdateOwnership,
  assertSafeRelativeFile,
} from '../../../src/backend/cold-client/managed-inventory.ts'
import { removeTemporaryDirectory } from '../../helpers/filesystem.ts'

let root: string | undefined

afterEach(async () => {
  if (root) await removeTemporaryDirectory(root)
  root = undefined
})

describe('ColdClient loader INI', () => {
  test('updates required values while preserving UTF-16LE and CRLF', async () => {
    root = await mkdtemp(join(tmpdir(), 'kalamata-coldclient-ini-'))
    const path = join(root, 'ColdClientLoader.ini')
    const source = [
      '[SteamClient]',
      'Exe=old.exe',
      'ExeCommandLine=',
      'AppId=',
      '',
      '[Injection]',
      'DllsToInjectFolder=',
      '# unchanged',
      '',
    ].join('\r\n')
    await writeFile(
      path,
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(source, 'utf16le'),
      ]),
    )

    await updateColdClientLoaderIni(path, {
      executableRelativePath: 'Game Files/Binaries/Game.exe',
      appId: 10,
      launchArguments: '-windowed "wide screen"',
    })

    const result = await readFile(path)
    expect(result.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]))
    const text = result.subarray(2).toString('utf16le')
    expect(text).toContain('Exe=..\\Game Files\\Binaries\\Game.exe\r\n')
    expect(text).toContain('ExeCommandLine=-windowed "wide screen"\r\n')
    expect(text).toContain('AppId=10\r\n')
    expect(text).toContain('DllsToInjectFolder=extra_dlls\r\n')
    expect(text).toEndWith('# unchanged\r\n')
    expect(text).not.toContain('\n# unchanged\n')
  })

  test('rejects line injection and malformed templates', async () => {
    root = await mkdtemp(join(tmpdir(), 'kalamata-coldclient-ini-'))
    const path = join(root, 'ColdClientLoader.ini')
    await writeFile(
      path,
      'Exe=x\nExeCommandLine=\nAppId=\nDllsToInjectFolder=\n',
    )
    await expect(
      updateColdClientLoaderIni(path, {
        executableRelativePath: 'Game.exe',
        appId: 10,
        launchArguments: '-safe\nAppId=20',
      }),
    ).rejects.toThrow('one line')

    await writeFile(path, 'Exe=x\nExeCommandLine=\nAppId=\n')
    await expect(
      updateColdClientLoaderIni(path, {
        executableRelativePath: 'Game.exe',
        appId: 10,
        launchArguments: '',
      }),
    ).rejects.toThrow('DllsToInjectFolder')
  })
})

describe('managed core inventory', () => {
  test('rejects custom target collisions and changed managed path types', async () => {
    root = await mkdtemp(join(tmpdir(), 'kalamata-coldclient-core-'))
    await mkdir(join(root, 'extra_dlls'), { recursive: true })
    await writeFile(join(root, 'custom.dll'), 'custom')

    await expect(
      assertCoreUpdateOwnership(root, ['missing.dll'], ['custom.dll']),
    ).rejects.toThrow('custom path conflicts')

    await mkdir(join(root, 'managed.dll'))
    await expect(
      assertCoreUpdateOwnership(root, ['managed.dll'], ['managed.dll']),
    ).rejects.toThrow('managed path conflicts')
  })

  test('allows a missing managed file to be restored but rejects unsafe ancestors', async () => {
    root = await mkdtemp(join(tmpdir(), 'kalamata-coldclient-core-'))

    await expect(
      assertCoreUpdateOwnership(root, ['missing.dll'], ['missing.dll']),
    ).resolves.toBeUndefined()

    await writeFile(join(root, 'extra_dlls'), 'not a directory')
    await expect(
      assertCoreUpdateOwnership(root, ['missing.dll'], ['extra_dlls/new.dll']),
    ).rejects.toThrow('unsafe ancestor')
  })

  test('rejects linked ancestors for existing managed and recorded game files', async () => {
    root = await mkdtemp(join(tmpdir(), 'kalamata-coldclient-core-'))
    const external = await mkdtemp(
      join(tmpdir(), 'kalamata-coldclient-linked-'),
    )
    await writeFile(join(external, 'managed.dll'), 'managed')
    await symlink(external, join(root, 'extra_dlls'))

    await expect(
      assertCoreUpdateOwnership(
        root,
        ['extra_dlls/managed.dll'],
        ['extra_dlls/managed.dll'],
      ),
    ).rejects.toThrow('unsafe ancestor')
    await expect(
      assertSafeRelativeFile(root, 'extra_dlls/managed.dll'),
    ).rejects.toThrow('unsafe ancestor')

    await removeTemporaryDirectory(external)
  })
})
