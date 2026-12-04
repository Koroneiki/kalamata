import { afterEach, describe, expect, test } from 'bun:test'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KalamataDatabase } from '../src/db/database.ts'
import {
  ingestManifestFile,
  manifestRelativePath,
  pruneMissingManifestFiles,
  resolveManagedManifest,
} from '../src/db/manifest-files.ts'
import { depotKeyFromHex } from '../src/db/validation.ts'
import { removeTemporaryDirectory } from './helpers/filesystem.ts'

let root: string | undefined
let database: KalamataDatabase | undefined
const ingestDepotId = 2379781
const ingestManifestId = '3512319404653808464'
const hasIngestManifestFixture = await Bun.file(
  join(
    import.meta.dir,
    'fixtures',
    `${ingestDepotId}_${ingestManifestId}.manifest`,
  ),
).exists()

afterEach(async () => {
  database?.close()
  database = undefined
  if (root) await removeTemporaryDirectory(root)
  root = undefined
})

async function openDatabase(): Promise<KalamataDatabase> {
  root = await mkdtemp(join(tmpdir(), 'kalamata-db-'))
  database = await KalamataDatabase.open(
    root,
    join(import.meta.dir, '..', 'src', 'db', 'migrations'),
  )
  return database
}

async function openDatabaseAtMigration(
  index: number,
): Promise<KalamataDatabase> {
  root = await mkdtemp(join(tmpdir(), 'kalamata-db-'))
  const migrations = join(root, 'migrations')
  const metadata = join(migrations, 'meta')
  await mkdir(metadata, { recursive: true })
  const source = join(import.meta.dir, '..', 'src', 'db', 'migrations')
  const journal = JSON.parse(
    await readFile(join(source, 'meta', '_journal.json'), 'utf8'),
  )
  journal.entries = journal.entries.slice(0, index + 1)
  await writeFile(
    join(metadata, '_journal.json'),
    `${JSON.stringify(journal, null, 2)}\n`,
  )
  for (const entry of journal.entries) {
    await copyFile(
      join(source, `${entry.tag}.sql`),
      join(migrations, `${entry.tag}.sql`),
    )
  }
  database = await KalamataDatabase.open(root, migrations)
  return database
}

describe('foundation database', () => {
  test('migrates an empty database and enables WAL foreign keys', async () => {
    const db = await openDatabase()
    const tables = db.sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all()
      .map(({ name }) => name)

    expect(tables).toContain('library')
    expect(tables).toContain('manifest_files')
    expect(tables).toContain('depot_keys')
    expect(db.getHubcapApiKey()).toBeNull()
    expect(tables).toContain('library_depot_installs')
    expect(tables).toContain('cold_client_installations')
    expect(tables).not.toContain('library_depot_selections')
    expect(tables).toContain('settings')
    expect(db.sqlite.query('PRAGMA foreign_keys').get()).toEqual({
      foreign_keys: 1,
    })
    expect(db.sqlite.query('PRAGMA journal_mode').get()).toEqual({
      journal_mode: 'wal',
    })
    expect(db.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
  })

  test('adds ColdClient storage without changing populated installation state', async () => {
    let db = await openDatabaseAtMigration(13)
    db.addLibraryEntry(10, 1000)
    db.addManifest(20, '123')
    db.sqlite
      .query('UPDATE library SET install_path = ? WHERE app_id = 10')
      .run(root!)
    db.sqlite
      .query(
        "INSERT INTO library_depot_installs (app_id, depot_id, installed_manifest_id, mount_index, owner_app_id, updated_at) VALUES (10, 20, '123', 0, 10, 2000)",
      )
      .run()
    db.close()
    database = undefined

    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db

    expect(db.getReferencedGbeAssetIds().size).toBe(0)
    expect(db.getLibraryEntry(10)).toMatchObject({ hasInstalledDepots: true })
    expect(db.getInstalls(10)).toEqual([
      expect.objectContaining({
        depotId: 20,
        installedManifestId: '123',
      }),
    ])
    expect(db.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
  })

  test('preserves installed depots when upgrading a populated database', async () => {
    let db = await openDatabaseAtMigration(1)
    db.sqlite
      .query(
        'INSERT INTO library (app_id, install_path, created_at) VALUES (?, ?, ?)',
      )
      .run(10, root!, 1000)
    db.addManifest(20, '123')
    db.sqlite
      .query(
        'INSERT INTO library_depot_installs (app_id, depot_id, installed_manifest_id, updated_at) VALUES (?, ?, ?, ?)',
      )
      .run(10, 20, '123', 2000)
    db.close()
    database = undefined

    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db

    expect(db.getInstalls(10)).toEqual([
      {
        depotId: 20,
        installedManifestId: '123',
        pinned: false,
        mountIndex: 0,
        ownerAppId: null,
      },
    ])
    expect(db.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
  })

  test('preserves valid depot keys and removes invalid keys during upgrade', async () => {
    let db = await openDatabaseAtMigration(6)
    const key = 'AB'.repeat(32)
    db.sqlite
      .query(
        'INSERT INTO depot_keys (depot_id, decryption_key, created_at) VALUES (?, ?, ?), (?, ?, ?)',
      )
      .run(20, key, 1000, 21, 'bad', 2000)
    db.close()
    database = undefined

    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db

    expect(db.getDepotKey(20)).toBe(key)
    expect(db.getDepotKey(21)).toBeNull()
    expect(
      db.sqlite
        .query<{ createdAt: number }, [number]>(
          'SELECT created_at AS createdAt FROM depot_keys WHERE depot_id = ?',
        )
        .get(20),
    ).toEqual({ createdAt: 1000 })
    expect(db.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
  })

  test('preserves installed ColdClient records when upgrading from migration 0016', async () => {
    let db = await openDatabaseAtMigration(16)
    db.addLibraryEntry(10)
    db.reserveInstallPath(10, join(root!, 'game'))
    db.sqlite.run(
      `INSERT INTO cold_client_installations
        (app_id, loader_architecture, executable_relative_path, steam_api_relative_path,
         launch_arguments, launch_argument_source, gbe_asset_id, gse_asset_id,
         generated_depot_fingerprint, managed_core_files, configured_at)
       VALUES (10, 'x64', 'Game.exe', 'steam_api64.dll', '-windowed', '0', 100, 200,
               ?, '["steamclient_loader_x64.exe"]', 1000)`,
      ['a'.repeat(64)],
    )
    db.close()
    database = undefined
    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db

    expect(db.getColdClientInstallation(10)).toEqual({
      appId: 10,
      loaderArchitecture: 'x64',
      executableRelativePath: 'Game.exe',
      steamApiRelativePath: 'steam_api64.dll',
      launchArguments: '-windowed',
      launchArgumentSource: '0',
      gbeAssetId: 100,
      managedCoreFiles: ['steamclient_loader_x64.exe'],
      configuredAt: 1000,
    })
    expect(db.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
  })

  test('drops only permanent selections when upgrading migration 0010', async () => {
    let db = await openDatabaseAtMigration(10)
    db.addLibraryEntry(10, 1000)
    db.addManifest(20, '123')
    db.sqlite
      .query('UPDATE library SET install_path = ? WHERE app_id = 10')
      .run(root!)
    db.sqlite
      .query(
        "INSERT INTO library_depot_installs (app_id, depot_id, installed_manifest_id, mount_index, owner_app_id, updated_at) VALUES (10, 20, '123', 0, 10, 2000)",
      )
      .run()
    db.setDepotPinned(10, 20, true)
    db.sqlite
      .query(
        'INSERT INTO library_depot_selections (app_id, depot_id) VALUES (?, ?)',
      )
      .run(10, 30)
    // Seed the old queue schema before upgrading to historical depot constraints.
    db.sqlite
      .query(
        "INSERT INTO application_queue_items (id, app_id, kind, install_path, position, created_at) VALUES ('queued-update', 10, 'reconcile', ?, 0, 2000)",
      )
      .run(root!)
    db.sqlite
      .query(
        "INSERT INTO application_queue_item_depots (queue_item_id, depot_id, request_position, manifest_id) VALUES ('queued-update', 20, 0, '123')",
      )
      .run()
    db.close()
    database = undefined

    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db

    expect(db.getLibraryEntry(10)).not.toBeNull()
    expect(db.getInstalls(10)).toEqual([
      expect.objectContaining({ depotId: 20, pinned: true }),
    ])
    expect(db.getApplicationQueueItems()).toEqual([
      expect.objectContaining({
        id: 'queued-update',
        depotIds: [20],
        manifestTargets: [{ depotId: 20, manifestId: '123' }],
      }),
    ])
    expect(db.getApplicationQueueItems()[0]?.historicalDepots).toBeUndefined()
    expect(db.getApplicationQueueItems()[0]?.historicalBuildId).toBeUndefined()
    expect(
      db.sqlite
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'library_depot_selections'",
        )
        .get(),
    ).toEqual({ count: 0 })
    expect(db.sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
  })

  test('requires a library entry and registered manifests', async () => {
    const db = await openDatabase()
    expect(() => db.recordInstalledDepot(10, root!, 20, '123')).toThrow()
    expect(db.getLibrary()).toEqual([])

    db.addLibraryEntry(10)
    expect(() => db.recordInstalledDepot(10, root!, 20, '123')).toThrow()
    db.addManifest(20, '123')
    db.recordInstalledDepot(10, root!, 20, '123')
    db.sqlite.query('DELETE FROM library WHERE app_id = 10').run()
    expect(db.getInstalls(10)).toEqual([])
  })

  test('pins only installed depots and removes pins with the install', async () => {
    const db = await openDatabase()
    db.addLibraryEntry(10)
    db.addManifest(20, '123')
    db.recordInstalledDepot(10, root!, 20, '123')

    db.setDepotPinned(10, 20, true)
    expect(db.getInstalls(10)[0]).toMatchObject({ pinned: true })
    expect(() => db.setDepotPinned(10, 30, true)).toThrow(
      'Depot is not installed',
    )

    db.reconcileInstalledDepots(10, root!, [])
    expect(db.getInstalls(10)).toEqual([])
  })

  test('ignores files that are added without backend ingestion', async () => {
    const db = await openDatabase()
    db.addLibraryEntry(10)
    db.addManifest(20, '123')
    db.recordInstalledDepot(10, root!, 20, '123')
    await writeFile(join(root!, 'manifest-files', '30_456.manifest'), '')

    expect(db.getManifestRows(20)).toEqual([
      {
        depotId: 20,
        manifestId: '123',
        relativePath: 'manifest-files/20_123.manifest',
      },
    ])
    expect(db.getManifestRows(30)).toEqual([])
    expect(db.getInstalls(10)).toEqual([
      {
        depotId: 20,
        installedManifestId: '123',
        pinned: false,
        mountIndex: 0,
        ownerAppId: 10,
      },
    ])
  })

  test('prunes registered manifests whose files were removed', async () => {
    const db = await openDatabase()
    const present = db.addManifest(20, '123')
    db.addManifest(30, '456')
    db.addLibraryEntry(10)
    db.recordInstalledDepot(10, root!, 30, '456')
    await writeFile(join(root!, present), '')
    await writeFile(join(root!, 'manifest-files', 'unmanaged.manifest'), '')

    await pruneMissingManifestFiles(db)

    expect(db.getManifestRows(20)).toEqual([
      {
        depotId: 20,
        manifestId: '123',
        relativePath: 'manifest-files/20_123.manifest',
      },
    ])
    expect(db.getManifestRows(30)).toEqual([])
    expect(db.getInstalls(10)).toEqual([
      {
        depotId: 30,
        installedManifestId: '456',
        pinned: false,
        mountIndex: 0,
        ownerAppId: 10,
      },
    ])
  })

  test.skipIf(!hasIngestManifestFixture)(
    'ingests one supplied file using IDs from its contents',
    async () => {
      const db = await openDatabase()
      const depotId = ingestDepotId
      const manifestId = ingestManifestId
      await copyFile(
        join(import.meta.dir, 'fixtures', `${depotId}_${manifestId}.manifest`),
        join(root!, 'manifest-files', 'incorrect-name.manifest'),
      )

      await expect(
        ingestManifestFile(
          db,
          join(root!, 'manifest-files', 'incorrect-name.manifest'),
          1000,
        ),
      ).resolves.toEqual({
        depotId,
        manifestId,
        relativePath: `manifest-files/${depotId}_${manifestId}.manifest`,
      })

      expect(await readdir(join(root!, 'manifest-files'))).toEqual([
        `${depotId}_${manifestId}.manifest`,
      ])
      expect(db.getManifestRows(depotId)).toEqual([
        {
          depotId,
          manifestId,
          relativePath: `manifest-files/${depotId}_${manifestId}.manifest`,
        },
      ])
    },
  )

  test('rejects canonical duplicate paths and changes to locked paths', async () => {
    const db = await openDatabase()
    const install = join(root!, 'install')
    const alias = join(root!, 'alias')
    const other = join(root!, 'other')
    await mkdir(install)
    await mkdir(other)
    await symlink(install, alias)
    db.addLibraryEntry(10)
    db.addLibraryEntry(11)
    db.addManifest(20, '123')
    db.recordInstalledDepot(10, install, 20, '123')

    await expect(db.assertInstallPathAvailable(11, alias)).rejects.toThrow(
      'already used',
    )
    await expect(db.assertInstallPathAvailable(10, other)).rejects.toThrow(
      'cannot change',
    )
    await expect(db.assertInstallPathAvailable(10, alias)).resolves.toBe(
      await realpath(install),
    )
  })

  test('keeps moved install paths reserved without blocking other games', async () => {
    const db = await openDatabase()
    const parent = await realpath(root!)
    const original = join(parent, 'original')
    const fresh = join(parent, 'fresh')
    await mkdir(original)
    db.addLibraryEntry(10)
    db.addLibraryEntry(11)
    db.reserveInstallPath(10, original)
    await rename(original, join(parent, 'moved'))

    await expect(db.assertInstallPathAvailable(11, fresh, true)).resolves.toBe(
      fresh,
    )
    await expect(
      db.assertInstallPathAvailable(11, original, true),
    ).rejects.toThrow('already used')
    await expect(
      db.assertInstallPathAvailable(10, original, true),
    ).resolves.toBe(original)
    await expect(
      db.assertInstallPathAvailable(10, fresh, true),
    ).rejects.toThrow('cannot change')

    await symlink(original, original, 'dir')
    await expect(db.assertInstallPathAvailable(11, fresh, true)).resolves.toBe(
      fresh,
    )
  })

  test('retains the install path until an empty reconciliation is released', async () => {
    const db = await openDatabase()
    const install = join(root!, 'install')
    await mkdir(install)
    db.addLibraryEntry(10)
    db.addManifest(20, '123')
    db.recordInstalledDepot(10, install, 20, '123')

    db.reconcileInstalledDepots(10, install, [])

    expect(db.getInstalls(10)).toEqual([])
    expect(db.getLibraryEntry(10)?.installPath).toBe(install)
    db.clearUnusedInstallPath(10)
    expect(db.getLibraryEntry(10)?.installPath).toBeNull()
  })

  test('persists settings after applying native defaults once', async () => {
    let db = await openDatabase()
    expect(
      db.getSettings({
        automaticManifestAcquisition: true,
        hubcapApiKey: '',
        hideRedistributables: true,
        hideUnknownDepots: true,
        hideUnusedDepots: true,
        hideUnavailableDepots: true,
        platforms: ['macos'],
      }),
    ).toEqual({
      automaticManifestAcquisition: true,
      hubcapApiKey: '',
      hideRedistributables: true,
      hideUnknownDepots: true,
      hideUnusedDepots: true,
      hideUnavailableDepots: true,
      platforms: ['macos'],
    })

    expect(
      db.updateSettings({
        automaticManifestAcquisition: false,
        hubcapApiKey: 'hubcap-secret',
        hideRedistributables: false,
        hideUnknownDepots: false,
        hideUnusedDepots: false,
        hideUnavailableDepots: false,
        platforms: ['windows', 'linux'],
      }),
    ).toEqual({
      automaticManifestAcquisition: false,
      hubcapApiKey: 'hubcap-secret',
      hideRedistributables: false,
      hideUnknownDepots: false,
      hideUnusedDepots: false,
      hideUnavailableDepots: false,
      platforms: ['windows', 'linux'],
    })

    db.close()
    database = undefined
    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db
    expect(
      db.getSettings({
        automaticManifestAcquisition: true,
        hubcapApiKey: '',
        hideRedistributables: true,
        hideUnknownDepots: true,
        hideUnusedDepots: true,
        hideUnavailableDepots: true,
        platforms: ['macos'],
      }),
    ).toEqual({
      automaticManifestAcquisition: false,
      hubcapApiKey: 'hubcap-secret',
      hideRedistributables: false,
      hideUnknownDepots: false,
      hideUnusedDepots: false,
      hideUnavailableDepots: false,
      platforms: ['windows', 'linux'],
    })

    expect(db.getHubcapApiKey()).toBe('hubcap-secret')
    db.updateSettings({
      ...db.getSettings({
        automaticManifestAcquisition: true,
        hubcapApiKey: '',
        hideRedistributables: true,
        hideUnknownDepots: true,
        hideUnusedDepots: true,
        hideUnavailableDepots: true,
        platforms: ['macos'],
      }),
      hubcapApiKey: '',
    })
    expect(db.getHubcapApiKey()).toBeNull()
    db.close()
    database = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    expect(database.getHubcapApiKey()).toBeNull()
  })

  test('preserves settings while adding the Hubcap key column', async () => {
    let db = await openDatabaseAtMigration(12)
    db.sqlite
      .query(
        'INSERT INTO settings (id, automatic_manifest_acquisition, hide_redistributables, hide_unknown_depots, hide_unused_depots, hide_unavailable_depots, show_windows, show_macos, show_linux) VALUES (1, 0, 0, 1, 0, 1, 1, 0, 1)',
      )
      .run()
    db.close()
    database = undefined

    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db
    expect(db.getHubcapApiKey()).toBeNull()
    expect(
      db.getSettings({
        automaticManifestAcquisition: true,
        hubcapApiKey: '',
        hideRedistributables: true,
        hideUnknownDepots: true,
        hideUnusedDepots: true,
        hideUnavailableDepots: true,
        platforms: ['macos'],
      }),
    ).toEqual({
      automaticManifestAcquisition: false,
      hubcapApiKey: '',
      hideRedistributables: false,
      hideUnknownDepots: true,
      hideUnusedDepots: false,
      hideUnavailableDepots: true,
      platforms: ['windows', 'linux'],
    })
  })

  test('rejects malformed settings and persisted boolean values', async () => {
    const db = await openDatabase()
    const settings = {
      automaticManifestAcquisition: true,
      hubcapApiKey: '',
      hideRedistributables: true,
      hideUnknownDepots: true,
      hideUnusedDepots: true,
      hideUnavailableDepots: true,
      platforms: ['windows', 'windows'],
    }
    expect(() => db.updateSettings(settings as never)).toThrow()

    db.getSettings({ ...settings, platforms: ['windows'] })
    db.sqlite.query('UPDATE settings SET show_windows = 2 WHERE id = 1').run()
    expect(() =>
      db.getSettings({ ...settings, platforms: ['windows'] }),
    ).toThrow()
  })

  test('enables the unknown depot filter when upgrading existing settings', async () => {
    let db = await openDatabaseAtMigration(5)
    db.sqlite
      .query(
        'INSERT INTO settings (id, hide_redistributables, hide_unused_depots, show_windows, show_macos, show_linux) VALUES (1, 0, 0, 1, 0, 1)',
      )
      .run()
    db.close()
    database = undefined

    db = await KalamataDatabase.open(
      root!,
      join(import.meta.dir, '..', 'src', 'db', 'migrations'),
    )
    database = db

    expect(
      db.getSettings({
        automaticManifestAcquisition: true,
        hubcapApiKey: '',
        hideRedistributables: true,
        hideUnknownDepots: true,
        hideUnusedDepots: true,
        hideUnavailableDepots: true,
        platforms: ['macos'],
      }),
    ).toEqual({
      automaticManifestAcquisition: true,
      hubcapApiKey: '',
      hideRedistributables: false,
      hideUnknownDepots: true,
      hideUnusedDepots: false,
      hideUnavailableDepots: true,
      platforms: ['windows', 'linux'],
    })
  })
})

test('managed paths have a fixed relative format and reject mismatches', async () => {
  const db = await openDatabase()
  expect(manifestRelativePath(20, '12345678901234567890')).toBe(
    'manifest-files/20_12345678901234567890.manifest',
  )
  await expect(
    resolveManagedManifest(root!, 20, '123', 'manifest-files/21_123.manifest'),
  ).rejects.toThrow('does not match')
  await expect(
    resolveManagedManifest(root!, 20, '123', '../20_123.manifest'),
  ).rejects.toThrow('does not match')
  db.close()
  database = undefined
})

test('depot keys enforce exact hexadecimal bytes and normalize writes', async () => {
  const db = await openDatabase()
  const upper = 'AB'.repeat(32)
  db.setDepotKey(20, upper)
  expect(db.getDepotKey(20)).toBe(upper.toLowerCase())
  expect(depotKeyFromHex(upper)).toHaveLength(32)
  expect(() => db.setDepotKey(20, 'ab')).toThrow('64 hexadecimal')
  const insert = db.sqlite.query(
    'INSERT INTO depot_keys (depot_id, decryption_key, created_at) VALUES (?, ?, ?)',
  )
  expect(() => insert.run(21, 'ab', 0)).toThrow()
  expect(() => insert.run(21, `${'ab'.repeat(31)}ag`, 0)).toThrow()
  expect(() => insert.run(21, upper, 0)).not.toThrow()
})
