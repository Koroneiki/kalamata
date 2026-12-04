import Electrobun, {
  BrowserView,
  BrowserWindow,
  BuildConfig,
  Updater,
  Utils,
} from 'electrobun/main'
import { join } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'

import { SteamService } from '../backend/index.ts'
import {
  SteamStatsAccount,
  steamStatsTokenStore,
} from '../backend/steam/steam-stats-account.ts'
import { AppService } from '../backend/apps/app-service.ts'
import { BuildHistoryService } from '../backend/apps/build-history/service.ts'
import { searchStoreApps } from '../backend/steam/store-search.ts'
import { readBuildHistorySelection } from './import-build-history.ts'
import { SteamDbHistoryImporter } from './steamdb-history-import.ts'
import {
  ColdClientDependencyService,
  automaticCheckIntervalMs,
} from '../backend/cold-client/dependency-service.ts'
import { gbeSettingsExamplesPath } from '../backend/cold-client/dependency-schema.ts'
import { asError } from '../backend/cold-client/error.ts'
import { readSteamSettingsDefaults } from '../backend/steam-settings/default-output.ts'
import {
  listGoldbergIni,
  saveGoldbergIni,
} from '../backend/steam-settings/ini-editor.ts'
import {
  hasPendingSteamSettingsPublication,
  recoverSteamSettingsPublication,
} from '../backend/steam-settings/publication.ts'
import { ColdClientMutationMutex } from '../backend/cold-client/mutation-mutex.ts'
import { ColdClientOperationCoordinator } from '../backend/cold-client/operation-coordinator.ts'
import { ColdClientJobQueue } from '../backend/cold-client/job-queue.ts'
import { ColdClientGameInspector } from '../backend/cold-client/game-inspector.ts'
import { ColdClientReplacementService } from '../backend/cold-client/replacement.ts'
import { ColdClientService } from '../backend/cold-client/service.ts'
import { DownloadQueueCoordinator } from '../backend/operations/download-queue.ts'
import { DownloadHistory } from '../backend/downloads/download-history.ts'
import { InstallDirectoryService } from '../backend/downloads/install-directory.ts'
import {
  BackgroundDownloadCoordinator,
  type JobContext,
} from '../backend/downloads/background-download-coordinator.ts'
import {
  getResumableApplicationTransaction,
  hasRepairFallback,
  recoverApplicationTransaction,
} from '../backend/depot/install/transaction/recovery.ts'
import {
  acquireOutputLock,
  isOutputLockBusyError,
} from '../backend/depot/install/output-lock.ts'
import { openKalamataDatabase } from '../db/index.ts'
import type { AppRpc, AppSettings, DepotPlatform } from '../types/rpc.ts'
import { validatedRpcHandlers } from '../types/rpc-schemas.ts'
import packageJson from '../../package.json' with { type: 'json' }
import { getApplicationDiagnostics } from './diagnostics.ts'
import { ApplicationUpdatePreparer } from './application-update.ts'
import { setWindowsTaskbarIdentity } from './windows-taskbar.ts'
import { setWindowsTitleBarIcon } from './windows-title-bar-icon.ts'

const DEV_SERVER_URL = 'http://localhost:5173'
const diagnostics = getApplicationDiagnostics()
diagnostics.info({
  event: 'app.started',
  version: packageJson.version,
  platform: process.platform,
  architecture: process.arch,
})

async function getMainViewUrl(channel: string): Promise<string> {
  if (channel === 'dev') {
    try {
      await fetch(DEV_SERVER_URL, { method: 'HEAD' })
      return DEV_SERVER_URL
    } catch {
      // Fall back to the bundled view when the optional Vite server is not running.
    }
  }

  return 'views://mainview/index.html'
}

const database = await openKalamataDatabase(Utils.paths.userData)
// Read the build channel without initializing the native updater at startup.
const { channel } = await BuildConfig.get()
const steamStatsAccount = new SteamStatsAccount(steamStatsTokenStore(channel))

async function getSignedInSteamStats(appId: number) {
  const account = await steamStatsAccount.session()
  if (!account) return
  const { fetchSignedInStatsSchema } =
    await import('../backend/steam/stats-schema.ts')
  return fetchSignedInStatsSchema(appId, account.refreshToken, account.signal)
}

interface SteamSettingsRefresh {
  reason: 'load' | 'update'
  jobKey: string
}

const loadRefresh: SteamSettingsRefresh = { reason: 'load', jobKey: 'load' }
const deferredGoldbergRefreshes = new Map<number, SteamSettingsRefresh>()
let rpcReady = false
let shutdownStarted = false
const downloadHistory = new DownloadHistory(
  Utils.paths.userData,
  (entries) => {
    if (rpcReady) rpc.send.downloadHistoryChanged(entries)
  },
  (error) =>
    diagnostics.error({ event: 'download-history.persistence-failed', error }),
)
await downloadHistory.initialize()
const backgroundDownloads = new BackgroundDownloadCoordinator(
  Utils.paths.userData,
  (snapshot) => {
    try {
      if (rpcReady) rpc.send.backgroundDownloadsChanged(snapshot)
    } finally {
      // Enqueueing can emit a newer snapshot synchronously.
      scheduleDeferredGoldbergRefreshes()
    }
  },
  (job) => downloadHistory.recordJob(job),
)
await backgroundDownloads.initialize()
const steam = new SteamService((appIds, countryCode, error) => {
  diagnostics.error({
    event: 'product-info.package-discovery-failed',
    appIds,
    countryCode,
    error,
  })
}, backgroundDownloads)
// Warm the shared fallback without delaying the main window.
void steam.initializeDepotKeyCache(database).catch((error) => {
  diagnostics.error({
    event: 'depot-key-cache.initialization-failed',
    error: error instanceof Error ? error : new Error(String(error)),
  })
})
const appService = new AppService(steam, database)
const buildHistory = new BuildHistoryService(
  Utils.paths.userData,
  undefined,
  (appId) => steam.getProductInfo(appId),
)
const steamDbHistoryImporter = new SteamDbHistoryImporter(
  (options) => new BrowserWindow(options),
  Electrobun.events,
)
async function chooseDirectory(startingFolder?: string | null) {
  const paths = await Utils.openFileDialog({
    startingFolder: startingFolder ?? '',
    allowedFileTypes: '*',
    canChooseFiles: false,
    canChooseDirectory: true,
    allowsMultipleSelection: false,
  })
  return paths[0] ?? null
}
const installDirectory = new InstallDirectoryService(
  Utils.paths.userData,
  steam,
  chooseDirectory,
)
const coldClientMutex = new ColdClientMutationMutex()
const coldClientJobs = new ColdClientJobQueue(backgroundDownloads, (appId) => {
  coldClientOperations.cancel(appId)
})
const coldClientOperations = new ColdClientOperationCoordinator(
  coldClientMutex,
  (snapshot) => {
    if (rpcReady) rpc.send.coldClientOperationChanged(snapshot)
    coldClientJobs.onOperationChanged(snapshot)
  },
  (error, context) =>
    diagnostics.error({
      event: 'cold-client-operation.failed',
      error,
      ...context,
    }),
)
const coldClientDependencies = new ColdClientDependencyService(
  Utils.paths.userData,
  {
    mutex: coldClientMutex,
    backgroundDownloads,
    statusChanged: (status) => {
      scheduleInstalledCoreUpdates()
      if (rpcReady) rpc.send.coldClientDependenciesChanged(status)
    },
    reportCleanupError: (error) =>
      diagnostics.error({
        event: 'cold-client-dependencies.cleanup-failed',
        error,
      }),
  },
)
const coldClientInspector = new ColdClientGameInspector(
  database,
  steam,
  coldClientDependencies,
)
const coldClientReplacement = new ColdClientReplacementService(database, {
  reportCleanupError: (error) =>
    diagnostics.error({
      event: 'cold-client-replacement.cleanup-failed',
      error,
    }),
})
const coldClient = new ColdClientService(
  database,
  coldClientDependencies,
  coldClientInspector,
  coldClientOperations,
  coldClientReplacement,
  {
    reportCleanupError: (error) =>
      diagnostics.error({
        event: 'cold-client-operation.cleanup-failed',
        error,
      }),
  },
)
let queue: DownloadQueueCoordinator

function goldbergInstallPath(appId: number) {
  if (shutdownStarted) throw new Error('Application is shutting down')
  const installPath = database.getLibraryEntry(appId)?.installPath
  if (!installPath) throw new Error('This game has no install directory')
  return installPath
}

async function getGoldbergConfiguration(appId: number) {
  const installPath = goldbergInstallPath(appId)
  assertGoldbergGameIdle(appId)
  const installRoot = await realpath(installPath)
  const root = await inspectColdClientOutput(appId, installPath, installRoot)
  // Regular editor refreshes are read-only and must not contend with jobs for the game lock.
  if (!(await hasPendingSteamSettingsPublication(root)))
    return listGoldbergIni(root)
  return runGoldbergMaintenance(appId, () =>
    withColdClientOutput(appId, installPath, async (output) => {
      await recoverSteamSettingsPublication(output)
      return listGoldbergIni(output)
    }),
  )
}

async function withColdClientOutput<T>(
  appId: number,
  installPath: string,
  run: (root: string) => Promise<T>,
) {
  const installRoot = await realpath(installPath)
  const release = await acquireOutputLock(installRoot, database.dataRoot)
  try {
    return await run(
      await inspectColdClientOutput(appId, installPath, installRoot),
    )
  } finally {
    await release()
  }
}

async function inspectColdClientOutput(
  appId: number,
  installPath: string,
  installRoot: string,
) {
  if (database.getLibraryEntry(appId)?.installPath !== installPath)
    throw new Error('The game install directory has changed')
  if (await coldClientReplacement.hasUnresolvedJournal(installRoot, appId))
    throw new Error(
      'Repair the interrupted ColdClient setup before accessing configuration',
    )
  const root = join(installRoot, '_ColdClient')
  const directory = await lstat(root, { throwIfNoEntry: false })
  if (directory && !directory.isDirectory())
    throw new Error('The _ColdClient directory is unsafe')
  return root
}

function assertGoldbergGameIdle(appId: number) {
  if (queue.isBusyForApp(appId))
    throw new Error(
      'Wait for the game operation to finish before accessing configuration',
    )
}

async function runGoldbergMaintenance<T extends object>(
  appId: number,
  run: () => Promise<T | undefined>,
): Promise<T> {
  const result = await queue.runAppMaintenance(appId, run)
  if (result === undefined) {
    throw new Error(
      'Wait for the game operation to finish before accessing configuration',
    )
  }
  return result
}

async function runAutomaticGoldbergMaintenance<T extends object>(
  appId: number,
  refresh: SteamSettingsRefresh,
  context: JobContext,
  run: () => Promise<T | undefined>,
) {
  // Don't hold the background queue open while a game download is paused or queued.
  const result = postponeGoldbergIfBusy(appId, refresh)
    ? undefined
    : await queue.runAppMaintenance(appId, run)
  if (!result) context.omitCompletion()
  return result
}

async function generateGameSteamSettings(
  appId: number,
  context: JobContext,
  refresh?: 'load' | 'update',
) {
  if (process.platform !== 'win32') {
    throw new Error(
      'Steam settings generation for installed games is available only on Windows',
    )
  }
  const installPath = goldbergInstallPath(appId)
  // Read the templates before taking the game lock; ColdClient takes the locks in this order.
  const defaults = await coldClientMutex.runExclusive(async () => {
    const active = coldClientDependencies.activeArtifact('gbe')
    if (!active && refresh) return
    if (!active)
      throw new Error(
        'Download GBE Fork in Settings → ColdClient dependencies first',
      )
    const { directory } = await coldClientDependencies.validateArtifactSnapshot(
      'gbe',
      active.assetId,
    )
    return readSteamSettingsDefaults(join(directory, gbeSettingsExamplesPath))
  })
  if (!defaults) return
  context.signal.throwIfAborted()
  return withColdClientOutput(appId, installPath, (output) => {
    const installedDepots = database.getInstalls(appId)
    if (!installedDepots.length)
      throw new Error(
        'The game installation changed before Steam settings generation',
      )
    return steam.generateSettings(
      appId,
      output,
      database.dataRoot,
      defaults,
      getSignedInSteamStats,
      installedDepots,
      context.beginPublish,
      refresh,
    )
  })
}

function enqueueSteamSettings(appId: number, refresh?: SteamSettingsRefresh) {
  return backgroundDownloads.enqueue({
    key: `steam-settings:${appId}:${refresh?.jobKey ?? 'manual'}`,
    kind: 'steam-settings',
    title: refresh ? 'Steam settings refresh' : 'Steam settings generation',
    appId,
    run: (context) => {
      const generate = () =>
        generateGameSteamSettings(appId, context, refresh?.reason)
      return refresh
        ? runAutomaticGoldbergMaintenance(appId, refresh, context, generate)
        : runGoldbergMaintenance(appId, generate)
    },
  })
}

async function refreshColdClientCore(appId: number, gbeAssetId: number) {
  const installation = database.getColdClientInstallation(appId)
  if (!installation || gbeAssetId === installation.gbeAssetId) return
  if (coldClientJobs.hasPendingForApp(appId)) {
    deferGoldbergRefresh(appId, loadRefresh)
    return
  }
  await coldClientJobs.enqueue('update-core', appId, (context) =>
    runAutomaticGoldbergMaintenance(appId, loadRefresh, context, async () => {
      const status = await coldClient.getStatus(appId)
      context.signal.throwIfAborted()
      if (status.status === 'configured' && status.coreUpdateAvailable)
        return coldClient.updateCore(appId)
    }),
  )
}

function gbeForGoldbergRefresh() {
  if (!shutdownStarted) return coldClientDependencies.activeArtifact('gbe')
}

function scheduleInstalledCoreUpdates() {
  const active = gbeForGoldbergRefresh()
  if (!active) return
  for (const { appId, hasInstalledDepots } of database.getLibrary()) {
    if (hasInstalledDepots)
      void refreshColdClientCore(appId, active.assetId).catch((error) =>
        reportGoldbergRefreshError(appId, asError(error)),
      )
  }
}

function scheduleGoldbergRefresh(appId: number, refresh = loadRefresh) {
  const active = gbeForGoldbergRefresh()
  if (!active) return
  const entry = database.getLibraryEntry(appId)
  if (!entry?.hasInstalledDepots) return
  void refreshColdClientCore(appId, active.assetId).catch((error) =>
    reportGoldbergRefreshError(appId, asError(error)),
  )
  void refreshGameSteamSettings(appId, entry.installPath, refresh).catch(
    (error) => reportGoldbergRefreshError(appId, asError(error)),
  )
}

function deferGoldbergRefresh(appId: number, refresh: SteamSettingsRefresh) {
  // An ordinary load check must not replace a refresh required after an update.
  if (refresh.reason === 'update' || !deferredGoldbergRefreshes.has(appId))
    deferredGoldbergRefreshes.set(appId, refresh)
}

function postponeGoldbergIfBusy(appId: number, refresh: SteamSettingsRefresh) {
  if (!queue.isBusyForApp(appId)) return false
  deferGoldbergRefresh(appId, refresh)
  return true
}

function hasPendingGoldbergJobs(appId: number) {
  return (
    coldClientJobs.hasPendingForApp(appId) ||
    backgroundDownloads.hasPendingForApp(appId, 'steam-settings')
  )
}

function scheduleDeferredGoldbergRefreshes() {
  if (shutdownStarted) return
  for (const [appId, refresh] of deferredGoldbergRefreshes) {
    // Let skipped jobs release their keys before re-enqueuing the same refresh.
    if (queue.isBusyForApp(appId) || hasPendingGoldbergJobs(appId)) continue
    deferredGoldbergRefreshes.delete(appId)
    scheduleGoldbergRefresh(appId, refresh)
  }
}

async function refreshGameSteamSettings(
  appId: number,
  installPath: string | null,
  refresh: SteamSettingsRefresh,
) {
  if (!installPath) return
  const root = join(installPath, '_ColdClient')
  if (!(await lstat(root, { throwIfNoEntry: false }))?.isDirectory()) return
  if (shutdownStarted) return
  await enqueueSteamSettings(appId, refresh)
}

function reportGoldbergRefreshError(appId: number, error: Error) {
  if (shutdownStarted) return
  diagnostics.error({
    event: 'goldberg-refresh.failed',
    appId,
    error,
  })
}
// Recovery runs before BrowserWindow attaches the RPC transport.
const systemPlatform: DepotPlatform =
  process.platform === 'darwin'
    ? 'macos'
    : process.platform === 'win32'
      ? 'windows'
      : 'linux'
const defaultSettings: AppSettings = {
  automaticManifestAcquisition: true,
  hubcapApiKey: '',
  hideRedistributables: true,
  hideUnknownDepots: true,
  hideUnusedDepots: true,
  hideUnavailableDepots: true,
  platforms: [systemPlatform],
}
let applicationUpdateInProgress = false
let updateTimer: ReturnType<typeof setInterval> | undefined
const applicationUpdate = new ApplicationUpdatePreparer(
  packageJson.version,
  {
    check: () => Updater.checkForUpdate(),
    download: downloadApplicationUpdate,
    info: () => Updater.updateInfo(),
  },
  backgroundDownloads,
  (status) => {
    if (rpcReady) rpc.send.applicationUpdateChanged(status)
  },
  () => shutdownStarted,
)

const rpc = BrowserView.defineRPC<AppRpc>({
  handlers: {
    requests: validatedRpcHandlers({
      getBuildHistory({ appId }) {
        return buildHistory.list(appId)
      },
      refreshBuildHistory({ appId }) {
        return buildHistory.refresh(appId)
      },
      async importBuildHistory({ appId }) {
        const html = await readBuildHistorySelection(() =>
          Utils.openFileDialog({
            startingFolder: '',
            allowedFileTypes: 'html,htm',
            canChooseFiles: true,
            canChooseDirectory: false,
            allowsMultipleSelection: false,
          }),
        )
        return html === null ? null : buildHistory.importHtml(appId, html)
      },
      async importBuildHistoryFromSteamDb({ appId }) {
        const html = await steamDbHistoryImporter.open(appId)
        return html === null || shutdownStarted
          ? null
          : buildHistory.importHtml(appId, html)
      },
      searchApps({ term }) {
        return searchStoreApps(term)
      },
      async getAppSummary({ appId }) {
        return appService.getAppSummary(appId)
      },
      async getAppDetails({ appId }) {
        return appService.getAppDetails(appId)
      },
      async getAppDetailsBatch({ appIds }) {
        return appService.getAppDetailsBatch(appIds)
      },
      async checkAvailableUpdate({ appId }) {
        return appService.checkAvailableUpdate(appId)
      },
      async checkAvailableUpdates({ appIds }) {
        return appService.checkAvailableUpdates(appIds)
      },
      openInstallDirectory({ appId }) {
        const installPath = database.getLibraryEntry(appId)?.installPath
        if (!installPath || !Utils.openPath(installPath))
          throw new Error('The local files folder could not be opened')
      },
      acquireManifest(request) {
        return steam.acquireManifest(database, request)
      },
      acquireDepotKeys(request) {
        return steam.acquireDepotKeys(database, request)
      },
      getLibrary() {
        return database.getLibrary()
      },
      getSettings() {
        return database.getSettings(defaultSettings)
      },
      updateSettings(settings) {
        return database.updateSettings(settings)
      },
      checkApplicationUpdate() {
        return applicationUpdate.status()
      },
      async refreshApplicationUpdate() {
        await applicationUpdate.checkAndStage()
        return applicationUpdate.status()
      },
      async installApplicationUpdate() {
        if (applicationUpdateInProgress)
          throw new Error('An application update is already in progress')
        applicationUpdateInProgress = true
        try {
          if (
            !applicationUpdate.status().ready ||
            !Updater.updateInfo().updateReady
          )
            throw new Error('No application update is ready to install')
          assertApplicationUpdateCanRestart()
          await shutdownApplicationServices()
          if (quitRequested) {
            allowQuit = true
            Utils.quit()
            throw new Error('Application is shutting down')
          }
          allowQuit = true
          await Updater.applyUpdate()
          const applied = Updater.updateInfo()
          if (applied.error) throw new Error(applied.error)
        } finally {
          applicationUpdateInProgress = false
        }
      },
      getHubcapUsage() {
        return steam.getHubcapUsage(database)
      },
      openUserDataFolder() {
        if (!Utils.openPath(Utils.paths.userData))
          throw new Error('The user data folder could not be opened')
      },
      openExternalUrl({ url }) {
        if (!Utils.openExternal(url))
          throw new Error('The external link could not be opened')
      },
      getSteamStatsSignIn() {
        return steamStatsAccount.status()
      },
      startSteamStatsSignIn({ accountName, password }) {
        if (shutdownStarted) throw new Error('Application is shutting down')
        return steamStatsAccount.start(accountName, password)
      },
      submitSteamStatsGuardCode({ code }) {
        return steamStatsAccount.submitCode(code)
      },
      cancelSteamStatsSignIn() {
        steamStatsAccount.cancel()
      },
      signOutSteamStats() {
        return steamStatsAccount.signOut()
      },
      async generateSteamSettings({ appId }) {
        if (shutdownStarted) throw new Error('Application is shutting down')
        const result = await enqueueSteamSettings(appId)
        if (!result)
          throw new Error(
            'Wait for the game operation to finish before generating Steam settings',
          )
        return result
      },
      refreshGoldberg({ appId }) {
        scheduleGoldbergRefresh(appId)
      },
      getGoldbergIni({ appId }) {
        return getGoldbergConfiguration(appId)
      },
      saveGoldbergIni({ appId, path, revision, edits }) {
        return runGoldbergMaintenance(appId, () =>
          withColdClientOutput(
            appId,
            goldbergInstallPath(appId),
            async (root) => {
              await recoverSteamSettingsPublication(root)
              return saveGoldbergIni(root, path, revision, edits)
            },
          ),
        )
      },
      getColdClientDependencies() {
        return coldClientDependencies.getStatus()
      },
      getBackgroundDownloads() {
        return backgroundDownloads.snapshot()
      },
      getDownloadHistory() {
        return downloadHistory.snapshot()
      },
      clearDownloadHistory() {
        return downloadHistory.clear()
      },
      dismissDownloadHistory({ id }) {
        return downloadHistory.dismiss(id)
      },
      retryBackgroundDownload({ id }) {
        return backgroundDownloads.retry(id)
      },
      dismissBackgroundDownload({ id }) {
        return backgroundDownloads.dismiss(id)
      },
      checkColdClientDependencyUpdates() {
        return coldClientDependencies.checkForUpdates()
      },
      updateColdClientDependencies({ dependencyIds }) {
        return coldClientDependencies.updateDependencies(dependencyIds)
      },
      removeColdClientDependency({ dependencyId }) {
        return coldClientDependencies.removeDependency(dependencyId)
      },
      inspectColdClientSetup({ appId }) {
        return coldClient.inspectSetup(appId)
      },
      getColdClientStatus({ appId }) {
        return coldClient.getStatus(appId)
      },
      configureColdClient(request) {
        return coldClientJobs.enqueue('setup', request.appId, () =>
          coldClient.configure(request),
        )
      },
      updateColdClientCore({ appId }) {
        return coldClientJobs.enqueue('update-core', appId, () =>
          coldClient.updateCore(appId),
        )
      },
      removeColdClient({ appId }) {
        return coldClientJobs.enqueue('remove', appId, () =>
          coldClient.remove(appId),
        )
      },
      getColdClientOperation() {
        return coldClientOperations.getSnapshot()
      },
      cancelColdClientOperation({ appId }) {
        return coldClientOperations.cancel(appId)
      },
      addLibraryEntry({ appId }) {
        return database.addLibraryEntry(appId)
      },
      removeLibraryEntry({ appId }) {
        const coldClientOperation = coldClientOperations.getSnapshot()
        if (
          (coldClientOperation.status === 'active' &&
            coldClientOperation.appId === appId) ||
          hasPendingGoldbergJobs(appId)
        ) {
          throw new Error(
            'Wait for the job to finish before removing this game',
          )
        }
        return queue.runWhileAppIdle(appId, async () => {
          if (
            process.platform === 'win32' &&
            database.hasColdClientInstallation(appId)
          ) {
            await coldClient.remove(appId)
          }
          database.removeLibraryEntry(appId)
          steam.clearProductInfo(appId)
        })
      },
      setDepotPinned({ appId, depotId, pinned }) {
        if (queue.isBusyForApp(appId))
          throw new Error(
            'Wait for the download to finish before pinning a depot',
          )
        return database.setDepotPinned(appId, depotId, pinned)
      },
      getInstallDirectory({ appId }) {
        return installDirectory.get(appId)
      },
      selectInstallDirectory({ appId }) {
        return installDirectory.select(appId)
      },
      forgetMissingInstallation({ appId, installPath }) {
        if (
          coldClientJobs.hasPendingForApp(appId) ||
          hasPendingGoldbergJobs(appId)
        )
          throw new Error('Wait for this game’s jobs to finish first.')
        return queue.forgetMissingInstallation(appId, installPath)
      },
      startDownload(request) {
        return queue.start(request)
      },
      queueDepotUpdate(request) {
        return queue.queueDepotUpdate(request)
      },
      previewApplicationOperation(request) {
        return queue.previewApplicationOperation(request)
      },
      repairApplication(request) {
        return queue.repairApplication(request)
      },
      cancelOperation() {
        return queue.cancel()
      },
      pauseOperation() {
        return queue.pause()
      },
      resumeOperation() {
        return queue.resume()
      },
      getDownloadQueue() {
        return queue.getDownloadQueue()
      },
      removeQueuedOperation({ id }) {
        return queue.removeQueuedOperation(id)
      },
      prioritizeQueuedOperation({ id }) {
        return queue.prioritizeQueuedOperation(id)
      },
    }),
    messages: {},
  },
})

queue = new DownloadQueueCoordinator(
  steam,
  database,
  (snapshot) => {
    if (rpcReady) rpc.send.downloadQueueChanged(snapshot)
    scheduleDeferredGoldbergRefreshes()
  },
  (error, context) =>
    diagnostics.error({ event: 'operation.failed', error, ...context }),
  (event) => {
    if (event.event !== 'operation.failed') diagnostics.info(event)
    downloadHistory.recordOperation(event)
    if (event.event === 'operation.completed')
      deferGoldbergRefresh(
        event.appId,
        event.kind === 'repair'
          ? loadRefresh
          : { reason: 'update', jobKey: event.operationId },
      )
  },
)

let quitRequested = false
let allowQuit = false
let clearWindowsTaskbarIdentity: (() => void) | undefined
let shutdownPromise: Promise<void> | undefined
let startup = Promise.resolve()

async function downloadApplicationUpdate({ signal, progress }: JobContext) {
  progress('downloading')
  Updater.onStatusChange(({ status, details }) => {
    if (!signal.aborted)
      progress(status, details?.bytesDownloaded, details?.totalBytes)
  })
  try {
    await Updater.downloadUpdate()
  } finally {
    Updater.onStatusChange(null)
  }
  signal.throwIfAborted()
}

function assertApplicationUpdateCanRestart() {
  if (
    queue.getOperationState().status === 'active' ||
    coldClientOperations.getSnapshot().status === 'active' ||
    backgroundDownloads
      .snapshot()
      .jobs.some(
        (job) =>
          (job.status === 'active' || job.status === 'queued') &&
          job.kind !== 'application-update',
      )
  ) {
    throw new Error('Wait for the current operation to finish before updating')
  }
}

function shutdownApplicationServices(): Promise<void> {
  if (shutdownPromise) return shutdownPromise
  shutdownStarted = true
  steamDbHistoryImporter.dispose()
  if (updateTimer) clearInterval(updateTimer)
  backgroundDownloads.stopAccepting()
  diagnostics.info({ event: 'app.shutdown-started' })
  shutdownPromise = (async () => {
    try {
      await startup.catch(() => {})
      const results = await Promise.allSettled([
        backgroundDownloads.shutdown(),
        queue.shutdown(),
        coldClientOperations.shutdown(),
        coldClientDependencies.shutdown(),
        steam.shutdownManifestAcquisitions(),
        steam.shutdownDepotKeyAcquisitions(),
        steamStatsAccount.shutdown(),
      ])
      const failures = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason)
      await downloadHistory.flush()
      if (failures.length > 0)
        throw new AggregateError(failures, 'Service shutdown failed')
    } finally {
      try {
        steam.dispose()
      } finally {
        database.close()
      }
    }
    diagnostics.info({ event: 'app.shutdown-completed' })
  })()
  return shutdownPromise
}

Electrobun.events.on(
  'before-quit',
  (event: { response: { allow: boolean } | undefined }) => {
    if (allowQuit) {
      clearWindowsTaskbarIdentity?.()
      event.response = { allow: true }
      return
    }
    quitRequested = true
    event.response = { allow: false }
    if (shutdownStarted) return
    void shutdownApplicationServices()
      .then(() => {
        allowQuit = true
        Utils.quit()
      })
      .catch((error) => {
        diagnostics.error({
          event: 'app.shutdown-failed',
          error: error instanceof Error ? error : new Error(String(error)),
        })
        allowQuit = true
        Utils.quit()
      })
  },
)

async function initializeColdClientDependencies(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  try {
    await coldClientDependencies.initialize(database.getReferencedGbeAssetIds())
    return true
  } catch (error) {
    diagnostics.error({
      event: 'cold-client-dependencies.initialization-failed',
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return false
  }
}

startup = (async () => {
  const coldClientDependenciesReady = await initializeColdClientDependencies()
  // Recover commits before restoring one staging operation; surface any repair
  // requirements only after resumable work has claimed the singleton queue.
  const recoveryFailures: Array<{ appId: number; installPath: string }> = []
  for (const entry of database.getLibrary()) {
    if (!entry.installPath) continue
    try {
      if (!(await coldClient.hasRecoveryJournal(entry.installPath))) continue
      const result = await coldClient.recover(entry.appId, entry.installPath)
      if (result.status === 'invalid') {
        diagnostics.error({
          event: 'recovery.failed',
          error: new Error(result.message),
          appId: entry.appId,
        })
      }
    } catch (error) {
      diagnostics.error({
        event: 'recovery.failed',
        error: error instanceof Error ? error : new Error(String(error)),
        appId: entry.appId,
      })
    }
  }
  for (const entry of database.getLibrary()) {
    if (!entry.installPath) continue
    try {
      await recoverApplicationTransaction(entry.installPath, {
        dataRoot: database.dataRoot,
        appId: entry.appId,
        reconcile: async (desired) =>
          database.reconcileInstalledDepots(
            entry.appId,
            entry.installPath!,
            desired,
          ),
      })
      const resumable = await getResumableApplicationTransaction(
        entry.installPath,
        entry.appId,
        database.dataRoot,
      )
      const repairFallback = await hasRepairFallback(
        entry.installPath,
        database.dataRoot,
      )
      if (repairFallback) {
        recoveryFailures.push({
          appId: entry.appId,
          installPath: entry.installPath,
        })
      }
      // Pending staging and repair evidence keep first-install paths reserved.
      if (
        !resumable &&
        !repairFallback &&
        !database.hasQueuedApplication(entry.appId)
      )
        database.clearUnusedInstallPath(entry.appId)
    } catch (error) {
      diagnostics.error({
        event: 'recovery.failed',
        error: error instanceof Error ? error : new Error(String(error)),
        appId: entry.appId,
      })
      // A concurrently exiting process can still own the path. Contention does
      // not establish damaged installation state.
      if (!(error instanceof Error && isOutputLockBusyError(error)))
        recoveryFailures.push({
          appId: entry.appId,
          installPath: entry.installPath,
        })
    }
  }
  await queue.restoreInterrupted()
  for (const recoveryFailure of recoveryFailures)
    queue.markRepairRequired(recoveryFailure.appId, recoveryFailure.installPath)
  await queue.startPending()
  if (coldClientDependenciesReady) {
    database.getLibrary().forEach(({ appId }) => scheduleGoldbergRefresh(appId))
    void coldClientDependencies.checkForUpdatesOnStartup()
  }
  void applicationUpdate.checkAndStage()
  updateTimer = setInterval(() => {
    if (coldClientDependenciesReady)
      void coldClientDependencies.checkForUpdatesOnStartup()
    void applicationUpdate.checkAndStage()
  }, automaticCheckIntervalMs)
})()
await startup

const windowTitle = 'Kalamata'
const isWindows = process.platform === 'win32'
const mainWindow = new BrowserWindow({
  title: windowTitle,
  // Let Explorer see the app identity the first time the window is shown.
  hidden: isWindows,
  frame: {
    x: 0,
    y: 0,
    width: 1000,
    height: 800,
  },
  url: await getMainViewUrl(channel),
  rpc,
})
if (isWindows) {
  try {
    setWindowsTitleBarIcon(mainWindow.ptr)
  } catch (error) {
    diagnostics.error({ event: 'window.icon-failed', error: asError(error) })
  }
  try {
    const window = mainWindow.ptr
    if (window) {
      const clear = setWindowsTaskbarIdentity(window, windowTitle, channel)
      clearWindowsTaskbarIdentity = () => {
        clearWindowsTaskbarIdentity = undefined
        try {
          clear()
        } catch (error) {
          diagnostics.error({
            event: 'window.taskbar-failed',
            error: asError(error),
          })
        }
      }
      mainWindow.on('will-close', () => clearWindowsTaskbarIdentity?.())
    }
  } catch (error) {
    diagnostics.error({ event: 'window.taskbar-failed', error: asError(error) })
  }
  mainWindow.show()
}
rpcReady = true
diagnostics.info({ event: 'app.ready' })
