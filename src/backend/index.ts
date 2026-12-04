import { DepotDownloadService } from './depot/depot-download-service.ts'
import type { ReconcileApplicationOptions } from './depot/depot-download-service.ts'
import type { ApplicationTransactionResult } from './depot/install/transaction/types.ts'
import { DepotKeyAcquisitionService } from './depot/keys/depot-key-acquisition-service.ts'
import { verifyDepotKey } from './depot/keys/verify-depot-key.ts'
import { HubcapArchive } from './depot/keys/hubcap-archive.ts'
import { validateManagedManifest } from '../db/manifest-files.ts'
import { readFile } from 'node:fs/promises'
import { ManifestAcquisitionService } from './depot/manifests/manifest-acquisition-service.ts'
import { previewApplicationOperation } from './operations/application-preview.ts'
import type { ApplicationPlan } from './operations/application-planner.ts'
import type {
  AcquiredDepotKeys,
  AcquireDepotKeysRequest,
  AcquireManifestRequest,
  ApplicationOperationPreview,
  HubcapUsageResult,
  ManifestAcquisitionResult,
} from '../types/rpc.ts'
import { ProductInfoService } from './steam/product-info-service.ts'
import { SteamSession } from './steam/steam-session.ts'
import type { SteamSettingsDefaults } from './steam-settings/default-output.ts'
import type { SteamSettingsDepot } from './steam-settings/generator.ts'
import type { StatsSchemaSource } from './steam-settings/stats-metadata.ts'
import { networkFetch } from './shared/network-diagnostics.ts'
import type { BackgroundDownloadCoordinator } from './downloads/background-download-coordinator.ts'
import type { ProductInfo, ProductInfoResult } from './steam/types.ts'
import type { KalamataDatabase } from '../db/database.ts'

export type { ProductInfo, ProductInfoResult } from './steam/types.ts'

export class SteamService {
  readonly #session: SteamSession
  readonly #downloads: DepotDownloadService
  readonly #products: ProductInfoService
  readonly #depotKeyAcquisitions = new Map<
    KalamataDatabase,
    DepotKeyAcquisitionService
  >()
  readonly #manifestAcquisitions = new Map<
    KalamataDatabase,
    ManifestAcquisitionService
  >()
  readonly #hubcapArchives = new Map<KalamataDatabase, HubcapArchive>()

  private getHubcapArchive(database: KalamataDatabase): HubcapArchive {
    let archive = this.#hubcapArchives.get(database)
    if (!archive) {
      archive = new HubcapArchive()
      this.#hubcapArchives.set(database, archive)
    }
    return archive
  }

  constructor(
    reportPackageFailure?: (
      appIds: number[],
      countryCode: string,
      error: Error,
    ) => void,
    private readonly backgroundDownloads?: BackgroundDownloadCoordinator,
  ) {
    this.#session = new SteamSession()
    this.#downloads = new DepotDownloadService(this.#session)
    this.#products = new ProductInfoService(
      this.#session,
      undefined,
      reportPackageFailure,
    )
  }

  // Fallow cannot trace calls to these methods through structural service interfaces.
  // fallow-ignore-next-line unused-class-member
  connect(): Promise<void> {
    return this.#session.connect()
  }

  // fallow-ignore-next-line unused-class-member
  reconcileApplication(
    options: ReconcileApplicationOptions,
  ): Promise<ApplicationTransactionResult> {
    return this.#downloads.reconcileApplication(options)
  }

  // fallow-ignore-next-line unused-class-member
  previewApplicationOperation(
    appId: number,
    plan: ApplicationPlan,
  ): Promise<ApplicationOperationPreview> {
    return previewApplicationOperation(appId, plan)
  }

  // fallow-ignore-next-line unused-class-member
  getProductInfo(appId: number): Promise<ProductInfo> {
    return this.#products.getProductInfo(appId)
  }

  async generateSettings(
    appId: number,
    outputParent: string,
    dataRoot: string,
    defaults: SteamSettingsDefaults,
    readStatsSchema: StatsSchemaSource,
    installedDepots: readonly SteamSettingsDepot[],
    beforePublish: () => void,
    refresh?: 'load' | 'update',
  ) {
    const { generateSteamSettings, refreshSteamSettings } =
      await import('./steam-settings/generator.ts')
    const options = {
      dataRoot,
      defaults,
      products: this.#products,
      session: this.#session,
      readStatsSchema,
      installedDepots,
      beforePublish,
    }
    return refresh
      ? refreshSteamSettings(appId, outputParent, options, refresh === 'update')
      : generateSteamSettings(appId, outputParent, options)
  }

  // fallow-ignore-next-line unused-class-member
  getProductInfoWithDlc(
    appId: number,
    fresh = false,
  ): Promise<ProductInfoResult> {
    return this.#products.getProductInfoWithDlc(appId, fresh)
  }

  // AppService calls this method through a structural Pick that Fallow cannot trace.
  // fallow-ignore-next-line unused-class-member
  getProductInfoWithDlcBatch(
    appIds: number[],
    fresh = false,
  ): Promise<Map<number, ProductInfoResult>> {
    return this.#products.getProductInfoWithDlcBatch(appIds, fresh)
  }

  clearProductInfo(appId: number): void {
    this.#products.clear(appId)
  }

  async acquireManifest(
    database: KalamataDatabase,
    request: AcquireManifestRequest,
  ): Promise<ManifestAcquisitionResult> {
    let service = this.#manifestAcquisitions.get(database)
    if (!service) {
      service = new ManifestAcquisitionService(
        this.#session,
        database,
        networkFetch,
        undefined,
        this.getHubcapArchive(database),
      )
      this.#manifestAcquisitions.set(database, service)
    }
    if (!this.backgroundDownloads) return service.acquire(request)
    // Preview preparation also requests installed manifests. A validated local
    // read is not a download and must not create jobs or completion history.
    const cached = await service.getCachedManifest(request)
    if (cached) return { manifest: cached }
    const parentAppId = request.parentAppId ?? request.appId
    return this.backgroundDownloads.enqueue({
      key: `manifest:${request.depotId}:${request.manifestId}`,
      groupKey: `manifest-app:${parentAppId}`,
      kind: 'manifest',
      title: `Manifests for app ${parentAppId}`,
      appId: parentAppId,
      depotId: request.depotId,
      run: (context) => service.acquireWithContext(request, context),
    })
  }

  initializeDepotKeyCache(database: KalamataDatabase): Promise<void> {
    return this.getDepotKeyAcquisitionService(database).initializeCache()
  }

  acquireDepotKeys(
    database: KalamataDatabase,
    request: AcquireDepotKeysRequest,
  ): Promise<AcquiredDepotKeys> {
    const service = this.getDepotKeyAcquisitionService(database)
    if (!this.backgroundDownloads) return service.acquire(request)
    return this.backgroundDownloads.enqueue({
      // Preserve the caller's depot order and don't hide a manual attempt behind an automatic check.
      key: `depot-keys:${request.appId}:${request.depotIds.join(',')}:${!!request.approveLowQuotaHubcap}:${!!request.automatic}`,
      kind: 'depot-keys',
      title: `Depot keys for ${request.appId}`,
      appId: request.appId,
      run: (context) => service.acquireWithContext(request, context),
    })
  }

  getHubcapUsage(database: KalamataDatabase): Promise<HubcapUsageResult> {
    return this.getDepotKeyAcquisitionService(database).getHubcapUsage()
  }

  async shutdownManifestAcquisitions(): Promise<void> {
    await Promise.all(
      [...this.#manifestAcquisitions.values()].map((service) =>
        service.shutdown(),
      ),
    )
  }

  async shutdownDepotKeyAcquisitions(): Promise<void> {
    await Promise.all(
      [...this.#depotKeyAcquisitions.values()].map((service) =>
        service.shutdown(),
      ),
    )
  }

  private getDepotKeyAcquisitionService(
    database: KalamataDatabase,
  ): DepotKeyAcquisitionService {
    let service = this.#depotKeyAcquisitions.get(database)
    if (!service) {
      service = new DepotKeyAcquisitionService(
        database,
        networkFetch,
        this.backgroundDownloads,
        async (appId, depotId, key, signal) => {
          const row = database.sqlite
            .query<{ manifestId: string; relativePath: string }, [number]>(
              'SELECT manifest_id AS manifestId, relative_path AS relativePath FROM manifest_files WHERE depot_id = ? ORDER BY created_at DESC LIMIT 1',
            )
            .get(depotId)
          if (!row) return false
          const path = await validateManagedManifest(
            database.dataRoot,
            depotId,
            row.manifestId,
            row.relativePath,
          )
          return verifyDepotKey(
            this.#session,
            appId,
            depotId,
            row.manifestId,
            await readFile(path, { signal }),
            key,
            signal,
          )
        },
        this.getHubcapArchive(database),
      )
      this.#depotKeyAcquisitions.set(database, service)
    }
    return service
  }

  dispose(): void {
    this.#session.dispose()
  }
}
