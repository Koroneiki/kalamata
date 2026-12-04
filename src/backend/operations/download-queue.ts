import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { hasColdClientRecoveryJournal } from '../cold-client/replacement.ts'
import type {
  ApplicationDepotInput,
  ReconcileApplicationOptions,
} from '../depot/depot-download-service.ts'
import type {
  ApplicationDepotRecord,
  ApplicationTransactionEvent,
  ApplicationTransactionProgress,
  ApplicationTransactionResult,
  ResumableApplicationTransaction,
} from '../depot/install/transaction/types.ts'
import { acquireOutputLock } from '../depot/install/output-lock.ts'
import { ApplicationTransactionError } from '../depot/install/transaction/types.ts'
import {
  archiveUnresolvedApplicationTransaction,
  clearRepairFallback,
  discardPrecommitApplicationTransaction,
  discardQueuedPrecommitApplicationTransaction,
  getResumableApplicationTransaction,
  hasCommitReadyApplicationTransaction,
  hasPendingApplicationTransaction,
} from '../depot/install/transaction/recovery.ts'
import type { ProductInfoResult } from '../steam/types.ts'
import type {
  ApplicationQueueItem,
  KalamataDatabase,
} from '../../db/database.ts'
import {
  isInstallPathMissing,
  validateId,
  validateManifestId,
} from '../../db/validation.ts'
import type {
  ActiveOperationState,
  ApplicationOperationPreview,
  CancelOperationResult,
  DownloadQueueSnapshot,
  OperationState,
  PauseOperationResult,
  PreviewApplicationOperationRequest,
  QueueDepotUpdateRequest,
  RepairApplicationRequest,
  ResumeOperationResult,
  StartDownloadRequest,
} from '../../types/rpc.ts'
import { isPausableOperationPhase } from '../../utils/operation.ts'
import {
  planApplication,
  type ApplicationPlanRequest,
} from './application-planner.ts'
import {
  isOperationCancellation,
  isOperationShutdown,
  isRecoverableOperationError,
  operationError,
  repairRequiredState,
  serializeOperationError,
  validateDepotIds,
} from './operation-state.ts'

interface QueueSteamService {
  getProductInfoWithDlc(appId: number): Promise<ProductInfoResult>
  reconcileApplication(
    options: ReconcileApplicationOptions,
  ): Promise<ApplicationTransactionResult>
  previewApplicationOperation?(
    appId: number,
    plan: Awaited<ReturnType<typeof planApplication>>,
  ): Promise<ApplicationOperationPreview>
}

interface OperationFailureDisposition {
  serialized: ReturnType<typeof serializeOperationError>
  shuttingDown: boolean
  resumeFrom: ResumableApplicationTransaction | null
  commitReady: boolean
  paused: boolean
  cancelled: boolean
}

interface QueuePreparationFailure {
  itemId: string
  error: Error
}

export interface OperationFailureContext {
  operationId: string
  transactionId?: string
  appId: number
  kind: ApplicationPlanRequest['kind']
  phase: ActiveOperationState['phase']
  networkBytes: string
  reusedLocalBytes: string
  desiredDepotIds?: number[]
  depotCount?: number
}

export type OperationLifecycleEvent =
  | {
      event: 'operation.started'
      operationId: string
      appId: number
      kind: ApplicationPlanRequest['kind']
    }
  | {
      event: 'operation.phase-changed'
      operationId: string
      transactionId?: string
      appId: number
      kind: ApplicationPlanRequest['kind']
      phase: ActiveOperationState['phase']
    }
  | {
      event: 'operation.completed'
      operationId: string
      transactionId: string | null
      appId: number
      kind: ApplicationPlanRequest['kind']
      filesAdded: number
      filesModified: number
      filesDeleted: number
      networkBytes: string
      reusedLocalBytes: string
      desiredDepotIds?: number[]
      depotCount?: number
    }
  | {
      event: 'operation.cancelled'
      operationId: string
      transactionId?: string
      appId: number
      kind: ApplicationPlanRequest['kind']
      phase: ActiveOperationState['phase']
      networkBytes: string
      reusedLocalBytes: string
      desiredDepotIds?: number[]
      depotCount?: number
    }
  | {
      event: 'operation.failed'
      operationId: string
      transactionId?: string
      appId: number
      kind: ApplicationPlanRequest['kind']
      phase: ActiveOperationState['phase']
      networkBytes: string
      reusedLocalBytes: string
      error: string
      desiredDepotIds?: number[]
      depotCount?: number
    }
  | {
      event: 'operation.suspended'
      operationId: string
      transactionId?: string
      appId: number
      kind: ApplicationPlanRequest['kind']
      phase: ActiveOperationState['phase']
      networkBytes: string
      reusedLocalBytes: string
      status: 'paused' | 'resumable'
    }

export class DownloadQueueCoordinator {
  #state: OperationState = { status: 'idle' }
  #controller: AbortController | undefined
  #runPromise: Promise<void> | undefined
  #commitStarted = false
  #shuttingDown = false
  #acceptanceQueue: Promise<void> = Promise.resolve()
  #pumpPromise: Promise<QueuePreparationFailure | undefined> | undefined
  #preparingAppId: number | undefined
  #controlPromise: Promise<unknown> | undefined
  #runGeneration = 0
  #transactionId: string | undefined
  #lifecycleOperationId: string | undefined
  #progressQueued = false
  #currentRequest: ApplicationPlanRequest | undefined
  #historyDepotCount: number | undefined
  #displacedQueueItemId: string | undefined
  #pausing = false
  #lastActiveServerUrls: string[] | undefined
  #cancelRequested = false
  readonly #appMaintenance = new Map<number, Promise<unknown>>()
  readonly #repairRequirements = new Map<number, string>()
  // Keep failures visible on their game page and in Next up after another game starts.
  readonly #failedOperations = new Map<
    number,
    Extract<OperationState, { status: 'failed' }>
  >()
  readonly #queuePreparationFailures = new Map<string, string>()
  readonly #removingQueueItems = new Set<string>()

  constructor(
    private readonly steam: QueueSteamService,
    private readonly database: KalamataDatabase,
    private readonly emitOperation: (
      snapshot: DownloadQueueSnapshot,
    ) => void = () => {},
    private readonly reportError: (
      error: Error,
      context: OperationFailureContext,
    ) => void = () => {},
    private readonly reportLifecycle: (
      event: OperationLifecycleEvent,
    ) => void = () => {},
  ) {}

  getOperationState(): OperationState {
    return structuredClone(this.#state)
  }

  getDownloadQueue(): DownloadQueueSnapshot {
    return {
      operation: this.getOperationState(),
      pending: this.database
        .getApplicationQueueItems()
        // The displaced row mirrors current work until pause transfers ownership.
        .filter(({ id }) => id !== this.#displacedQueueItemId)
        .map((item) => ({
          ...queueItemSnapshot(item),
          error: this.#queuePreparationFailures.get(item.id),
        })),
      repairRequiredAppIds: [...this.#repairRequirements.keys()],
      issues: [
        ...this.#failedOperations.values(),
        ...[...this.#repairRequirements].map(([appId, path]) =>
          repairRequiredState(appId, path),
        ),
      ].filter(
        (state) =>
          !this.database.hasQueuedApplication(state.appId) &&
          !(
            this.#state.status === 'active' && this.#state.appId === state.appId
          ),
      ),
    }
  }

  isBusyForApp(appId: number): boolean {
    return this.#repairRequirements.has(appId) || this.hasDownloadForApp(appId)
  }

  runAppMaintenance<Result>(
    appId: number,
    action: () => Promise<Result>,
  ): Promise<Result | undefined> {
    if (this.#shuttingDown || this.isBusyForApp(appId))
      return Promise.resolve(undefined)
    return this.serializeAppMaintenance(appId, action)
  }

  runWhileAppIdle<Result>(
    appId: number,
    action: () => Promise<Result> | Result,
  ): Promise<Result> {
    validateId(appId, 'appId')
    return this.serializeAcceptance(async () => {
      this.assertAppAvailable(appId)
      const result = await this.serializeAppMaintenance(appId, action)
      this.#failedOperations.delete(appId)
      this.emitState()
      return result
    })
  }

  forgetMissingInstallation(appId: number, installPath: string): Promise<void> {
    return this.runWhileAppIdle(appId, async () => {
      const { dataRoot } = this.database
      // Use the same lock as depot and ColdClient work before releasing the path.
      if (this.database.getLibraryEntry(appId)?.installPath !== installPath)
        throw new Error(
          'The saved installation changed. Refresh and try again.',
        )
      const release = await acquireOutputLock(installPath, dataRoot)
      try {
        if (
          (await hasPendingApplicationTransaction(installPath, dataRoot)) ||
          (await hasColdClientRecoveryJournal(installPath, dataRoot))
        )
          throw new Error('This installation has unfinished work.')
        if (!(await isInstallPathMissing(installPath)))
          throw new Error('The saved install folder is no longer missing.')
        this.database.forgetInstallation(appId, installPath)
      } finally {
        await release()
      }
    })
  }

  private serializeAppMaintenance<Result>(
    appId: number,
    action: () => Promise<Result> | Result,
  ): Promise<Result> {
    // Reserve this game's output before yielding, including while waiting for earlier maintenance.
    const previous = this.#appMaintenance.get(appId) ?? Promise.resolve()
    const run = () => {
      if (this.#shuttingDown) throw new Error('Application is shutting down')
      return action()
    }
    const maintenance = previous.then(run, run).finally(() => {
      if (this.#appMaintenance.get(appId) === maintenance)
        this.#appMaintenance.delete(appId)
    })
    this.#appMaintenance.set(appId, maintenance)
    return maintenance
  }

  async start(request: StartDownloadRequest): Promise<DownloadQueueSnapshot> {
    validateId(request.appId, 'appId')
    validateDepotIds(request.depotIds, false)
    validateManifestTargets(request.manifestTargets, request.depotIds)
    return this.serializeAcceptance(async () => {
      this.assertAppAvailable(request.appId)
      let installPath = await this.database.assertInstallPathAvailable(
        request.appId,
        request.installPath,
        true,
      )
      if (this.#shuttingDown) throw new Error('Application is shutting down')
      // Selection and previews never create folders; only a confirmed install does.
      await mkdir(installPath, { recursive: true })
      installPath = await this.database.assertInstallPathAvailable(
        request.appId,
        installPath,
      )
      const item = {
        id: randomUUID(),
        kind: 'download' as const,
        appId: request.appId,
        installPath,
        depotIds: request.depotIds,
        manifestTargets: request.manifestTargets,
        historicalDepots: request.historicalDepots,
        historicalBuildId: request.historicalBuildId,
        createdAt: Date.now(),
      }
      return this.acceptQueueItem(item, true)
    })
  }

  async queueDepotUpdate(
    request: QueueDepotUpdateRequest,
  ): Promise<DownloadQueueSnapshot> {
    validateId(request.appId, 'appId')
    validateDepotIds(request.desiredDepotIds, true)
    validateManifestTargets(request.manifestTargets, request.desiredDepotIds)
    return this.serializeAcceptance(async () => {
      this.assertAppAvailable(request.appId)
      const entry = this.database.getLibraryEntry(request.appId)
      if (!entry?.installPath) throw new Error('App has no installation path')
      const installPath = await this.database.assertInstallPathAvailable(
        request.appId,
        entry.installPath,
      )
      if (this.#shuttingDown) throw new Error('Application is shutting down')
      const item = {
        id: randomUUID(),
        kind: 'reconcile' as const,
        appId: request.appId,
        installPath,
        depotIds: request.desiredDepotIds,
        manifestTargets: request.manifestTargets,
        historicalDepots: request.historicalDepots,
        historicalBuildId: request.historicalBuildId,
        createdAt: Date.now(),
      }
      return request.priority
        ? this.acceptPriorityQueueItem(item)
        : this.acceptQueueItem(item)
    })
  }

  async previewApplicationOperation(
    request: PreviewApplicationOperationRequest,
  ): Promise<ApplicationOperationPreview> {
    // Preview plans without claiming the queue, reserving a path, or persisting selection.
    validateId(request.appId, 'appId')
    validateDepotIds(request.desiredDepotIds, true)
    validateManifestTargets(request.manifestTargets, request.desiredDepotIds)
    const entry = this.database.getLibraryEntry(request.appId)
    const installed = this.database.getInstalls(request.appId).length > 0
    const controller = new AbortController()
    const plan = await planApplication(
      installed
        ? {
            kind: 'reconcile',
            appId: request.appId,
            installPath: entry?.installPath ?? '',
            desiredDepotIds: request.desiredDepotIds,
            manifestTargets: request.manifestTargets,
            historicalDepots: request.historicalDepots,
            historicalBuildId: request.historicalBuildId,
          }
        : {
            kind: 'download',
            appId: request.appId,
            installPath: '',
            requestedDepotIds: request.desiredDepotIds,
            manifestTargets: request.manifestTargets,
            historicalDepots: request.historicalDepots,
            historicalBuildId: request.historicalBuildId,
          },
      this.steam,
      this.database,
      controller.signal,
      () => {},
    )
    if (!this.steam.previewApplicationOperation)
      throw new Error('Application operation preview is unavailable')
    return this.steam.previewApplicationOperation(request.appId, plan)
  }

  async repairApplication(
    request: RepairApplicationRequest,
  ): Promise<DownloadQueueSnapshot> {
    validateId(request.appId, 'appId')
    const entry = this.database.getLibraryEntry(request.appId)
    if (!entry?.installPath) throw new Error('App has no installation path')
    const existingInstallPath = entry.installPath
    return this.serializeAcceptance(async () => {
      this.assertAppAvailable(request.appId, true)
      const installPath = await this.database.assertInstallPathAvailable(
        request.appId,
        existingInstallPath,
      )
      if (this.#shuttingDown) throw new Error('Application is shutting down')
      if (
        this.#state.status === 'repair-required' &&
        this.#state.appId === request.appId
      )
        this.#state = { status: 'idle' }
      const item = {
        id: randomUUID(),
        kind: 'repair' as const,
        appId: request.appId,
        installPath,
        depotIds: [],
        createdAt: Date.now(),
      }
      return this.acceptQueueItem(item)
    })
  }

  async removeQueuedOperation(id: string): Promise<DownloadQueueSnapshot> {
    return this.serializeAcceptance(async () => {
      if (this.#shuttingDown) throw new Error('Application is shutting down')
      const item = this.database.getApplicationQueueItem(id)
      if (!item) throw new Error('Queued operation was not found')
      this.#removingQueueItems.add(id)
      try {
        await discardQueuedPrecommitApplicationTransaction(
          item.installPath,
          item.appId,
          this.database.dataRoot,
        )
        const removed = this.database.removeApplicationQueueItem(id)
        if (!removed) throw new Error('Queued operation was not found')
      } catch (error) {
        this.#queuePreparationFailures.set(id, operationError(error).message)
        this.emitState()
        throw error
      } finally {
        this.#removingQueueItems.delete(id)
      }
      this.#queuePreparationFailures.delete(id)
      this.emitState()
      await this.pump()
      return this.getDownloadQueue()
    })
  }

  async prioritizeQueuedOperation(id: string): Promise<DownloadQueueSnapshot> {
    return this.serializeAcceptance(async () => this.prioritizeQueueItem(id))
  }

  async startPending(): Promise<void> {
    await this.pump()
  }

  async cancel(): Promise<CancelOperationResult> {
    if (
      (this.#state.status === 'paused' || this.#state.status === 'resumable') &&
      this.#currentRequest
    ) {
      const state = this.#state
      const request = this.#currentRequest
      this.#currentRequest = undefined
      const cancellation = (async (): Promise<CancelOperationResult> => {
        try {
          await discardPrecommitApplicationTransaction(
            state.installPath,
            this.database.dataRoot,
          )
        } catch (error) {
          this.#currentRequest = request
          throw error
        }
        this.#state = {
          status: 'cancelled',
          kind: state.kind,
          appId: state.appId,
          installPath: state.installPath,
          desiredDepotIds: [...state.desiredDepotIds],
          error: {
            kind: 'cancellation',
            message: 'The operation was cancelled before commit.',
          },
        }
        this.database.clearUnusedInstallPath(state.appId)
        this.reportLifecycle({
          event: 'operation.cancelled',
          operationId: request.operationId!,
          transactionId: this.#transactionId,
          appId: request.appId,
          kind: request.kind,
          phase: state.phase,
          networkBytes: state.networkBytes,
          reusedLocalBytes: state.reusedLocalBytes,
          desiredDepotIds: [...state.desiredDepotIds],
          depotCount: this.#historyDepotCount,
        })
        this.#lifecycleOperationId = undefined
        this.emitState()
        await this.pump()
        return { accepted: true }
      })()
      this.#controlPromise = cancellation
      try {
        return await cancellation
      } finally {
        if (this.#controlPromise === cancellation)
          this.#controlPromise = undefined
      }
    }
    if (this.#state.status !== 'active' || !this.#controller)
      return { accepted: false, reason: 'no-active-operation' }
    if (this.#commitStarted)
      return { accepted: false, reason: 'commit-in-progress' }
    this.#cancelRequested = true
    this.#pausing = false
    this.#controller.abort(
      new DOMException('Operation cancelled by request', 'AbortError'),
    )
    return { accepted: true }
  }

  async pause(): Promise<PauseOperationResult> {
    if (this.#state.status !== 'active' || !this.#controller)
      return { accepted: false, reason: 'no-active-operation' }
    if (this.#commitStarted || !isPausableOperationPhase(this.#state.phase))
      return { accepted: false, reason: 'invalid-phase' }
    const runPromise = this.#runPromise
    const reason = new Error('Operation paused by request')
    reason.name = 'PauseError'
    this.#pausing = true
    this.#controller.abort(reason)
    // Confirmation may open only after writes checkpoint and state becomes paused.
    await runPromise
    if (this.getOperationState().status !== 'paused')
      throw new Error('Could not save the paused operation state')
    return { accepted: true }
  }

  resume(): ResumeOperationResult {
    if (
      (this.#state.status !== 'paused' && this.#state.status !== 'resumable') ||
      !this.#currentRequest
    )
      return { accepted: false, reason: 'no-resumable-operation' }
    this.begin(this.#currentRequest, true)
    return { accepted: true }
  }

  async restoreInterrupted(): Promise<void> {
    for (const entry of this.database.getLibrary()) {
      if (!entry.installPath) continue
      // A queue row owns its staging journal and must retain queue order.
      if (this.database.hasQueuedApplication(entry.appId)) continue
      const resumable = await getResumableApplicationTransaction(
        entry.installPath,
        entry.appId,
        this.database.dataRoot,
      ).catch(() => null)
      if (!resumable) continue
      const operationId = randomUUID()
      this.#currentRequest = resumablePlanRequest(resumable, operationId)
      this.#state = {
        status: 'paused',
        operationId,
        kind: resumable.kind,
        phase: 'downloading',
        appId: resumable.appId,
        installPath: resumable.installPath,
        desiredDepotIds: resumable.desiredDepotIds,
        operationBytesCompleted: resumable.operationBytesCompleted,
        operationBytesTotal: resumable.operationBytesTotal,
        reusedLocalBytes: resumable.reusedLocalBytes,
        networkBytes: resumable.networkBytes,
        estimatedDownloadBytes: resumable.estimatedDownloadBytes,
      }
      this.emitState()
      return
    }
  }

  markRepairRequired(appId: number, installPath: string): void {
    this.#repairRequirements.set(appId, installPath)
    if (this.#state.status !== 'idle') return
    this.showNextRepairRequired()
  }

  async shutdown(): Promise<void> {
    this.#shuttingDown = true
    if (!this.#commitStarted && this.#controller) {
      const reason = new Error('Application is shutting down')
      reason.name = 'ShutdownError'
      this.#controller.abort(reason)
    }
    await this.#acceptanceQueue
    await this.#pumpPromise
    await this.#runPromise
    await this.#controlPromise
    await Promise.allSettled(this.#appMaintenance.values())
  }

  private begin(
    request: ApplicationPlanRequest,
    acceptanceClaimed = false,
  ): ActiveOperationState {
    if (this.#shuttingDown) throw new Error('Application is shutting down')
    if (!acceptanceClaimed) this.assertAvailable()
    const desiredDepotIds = [
      ...(request.desiredDepotIds ?? request.requestedDepotIds ?? []),
    ]
    request.operationId ??= randomUUID()
    const active: ActiveOperationState = {
      status: 'active',
      operationId: request.operationId,
      kind: request.kind,
      phase: 'planning',
      appId: request.appId,
      installPath: request.installPath,
      desiredDepotIds,
      operationBytesCompleted: '0',
      operationBytesTotal: '0',
      reusedLocalBytes: '0',
      networkBytes: '0',
      estimatedDownloadBytes: null,
    }
    this.#state = active
    this.#controller = new AbortController()
    this.#commitStarted = false
    this.#pausing = false
    this.#lastActiveServerUrls = undefined
    this.#cancelRequested = false
    this.#currentRequest = request
    this.#transactionId = undefined
    this.#historyDepotCount = undefined
    const runGeneration = ++this.#runGeneration
    this.#progressQueued = false
    this.reportOperationStarted(request)
    this.emitState()
    this.#runPromise = this.runSafely(request, this.#controller.signal).finally(
      () => {
        if (this.#runGeneration !== runGeneration) return
        this.#controller = undefined
        this.#runPromise = undefined
        this.#commitStarted = false
      },
    )
    return structuredClone(active)
  }

  private assertAvailable(): void {
    if (this.#shuttingDown) throw new Error('Application is shutting down')
    // Operations are globally serialized; repair requirements block only their app.
    if (['active', 'paused', 'resumable'].includes(this.#state.status))
      throw new Error('Another application operation is already running')
  }

  private assertAppAvailable(appId: number, allowRepair = false): void {
    if (this.#shuttingDown) throw new Error('Application is shutting down')
    if (this.hasDownloadForApp(appId))
      throw new Error('This application is already in Downloads')
    if (!allowRepair && this.#repairRequirements.has(appId))
      throw new Error(
        'Repair this application before starting another operation',
      )
  }

  private hasDownloadForApp(appId: number): boolean {
    return (
      this.#preparingAppId === appId ||
      this.database.hasQueuedApplication(appId) ||
      ('appId' in this.#state &&
        this.#state.appId === appId &&
        ['active', 'paused', 'resumable'].includes(this.#state.status))
    )
  }

  private serializeAcceptance<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#acceptanceQueue.then(work, work)
    this.#acceptanceQueue = result.then(
      () => {},
      () => {},
    )
    return result
  }

  private async acceptQueueItem(
    item: ApplicationQueueItem,
    reserveInstallPath = false,
  ): Promise<DownloadQueueSnapshot> {
    this.database.appendApplicationQueueItem(item, reserveInstallPath)
    this.#failedOperations.delete(item.appId)
    this.emitState()
    const failure = await this.pump()
    if (failure?.itemId === item.id) throw failure.error
    return this.getDownloadQueue()
  }

  private async acceptPriorityQueueItem(
    item: ApplicationQueueItem,
  ): Promise<DownloadQueueSnapshot> {
    this.database.appendApplicationQueueItem(item)
    this.#failedOperations.delete(item.appId)
    return this.prioritizeQueueItem(item.id)
  }

  private async prioritizeQueueItem(
    id: string,
  ): Promise<DownloadQueueSnapshot> {
    if (this.#shuttingDown) throw new Error('Application is shutting down')
    const selected = this.database.getApplicationQueueItem(id)
    if (!selected) throw new Error('Queued operation was not found')
    this.#queuePreparationFailures.delete(id)

    if (this.canPauseCurrentForPriority())
      return this.preemptCurrentOperation(id, selected.appId)

    if (
      (this.#state.status === 'paused' || this.#state.status === 'resumable') &&
      this.#currentRequest
    ) {
      const displaced = this.queueItemForCurrentRequest()
      this.database.prioritizeApplicationQueueItem(id, displaced)
      return this.startSelectedAfterDisplacement(id)
    }

    this.database.prioritizeApplicationQueueItem(id)
    this.emitState()
    const failure = await this.pump()
    if (failure?.itemId === id) throw failure.error
    return this.getDownloadQueue()
  }

  private async preemptCurrentOperation(
    selectedId: string,
    selectedAppId: number,
  ): Promise<DownloadQueueSnapshot> {
    const displaced = this.queueItemForCurrentRequest()
    // Persist current work before pausing so a crash cannot orphan its progress.
    this.database.prioritizeApplicationQueueItem(selectedId, displaced)
    this.#displacedQueueItemId = displaced.id
    try {
      const paused = await this.pause()
      if (!paused.accepted)
        throw new Error('The current operation could not be paused')
    } catch (error) {
      // Pause can lose a race with completion and its queue pump.
      this.#displacedQueueItemId = undefined
      if (this.hasResumableCurrent())
        return this.startSelectedAfterDisplacement(selectedId)
      this.database.removeApplicationQueueItem(displaced.id, false)
      const failure = await this.pump()
      if (failure?.itemId === selectedId) throw failure.error
      if (this.isCurrentApp(selectedAppId)) return this.getDownloadQueue()
      throw error
    }
    this.#displacedQueueItemId = undefined
    return this.startSelectedAfterDisplacement(selectedId)
  }

  private async startSelectedAfterDisplacement(
    selectedId: string,
  ): Promise<DownloadQueueSnapshot> {
    this.#currentRequest = undefined
    this.#state = { status: 'idle' }
    this.emitState()
    const failure = await this.pump()
    if (failure?.itemId === selectedId) throw failure.error
    return this.getDownloadQueue()
  }

  private isCurrentApp(appId: number): boolean {
    return (
      this.#state.status !== 'idle' &&
      'appId' in this.#state &&
      this.#state.appId === appId
    )
  }

  private hasResumableCurrent(): boolean {
    return (
      (this.#state.status === 'paused' || this.#state.status === 'resumable') &&
      Boolean(this.#currentRequest)
    )
  }

  private canPauseCurrentForPriority(): boolean {
    return (
      this.#state.status === 'active' &&
      Boolean(this.#currentRequest) &&
      !this.#commitStarted &&
      isPausableOperationPhase(this.#state.phase)
    )
  }

  private queueItemForCurrentRequest(): ApplicationQueueItem {
    const request = this.#currentRequest
    if (!request) throw new Error('Current operation request is unavailable')
    return {
      id: request.operationId ?? randomUUID(),
      kind: request.kind,
      appId: request.appId,
      installPath: request.installPath,
      depotIds: [
        ...(request.desiredDepotIds ?? request.requestedDepotIds ?? []),
      ],
      manifestTargets: request.manifestTargets,
      historicalDepots: request.historicalDepots,
      historicalBuildId: request.historicalBuildId,
      createdAt: Date.now(),
    }
  }

  private async run(
    request: ApplicationPlanRequest,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.executeOperation(request, signal)
    } catch (error) {
      await this.handleOperationFailure(request, signal, operationError(error))
    }
    this.#progressQueued = false
    this.emitState()
    if (!['paused', 'resumable'].includes(this.#state.status)) await this.pump()
    this.showNextRepairRequired()
  }

  private async executeOperation(
    request: ApplicationPlanRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const plan = (target: ApplicationPlanRequest) =>
      planApplication(target, this.steam, this.database, signal, (depotIds) => {
        if (this.#state.status === 'active')
          this.#state = { ...this.#state, desiredDepotIds: depotIds }
      })
    const { installedDepots, desiredDepots } = await plan(request).catch(
      (error) => {
        if (
          !request.repairFallback ||
          !(error instanceof ApplicationTransactionError) ||
          error.kind !== 'unavailable-resource' ||
          this.database.getInstalls(request.appId).length === 0
        )
          throw error
        return plan({ ...request, fixedDesired: undefined })
      },
    )
    // Count changed, added and removed depots, not unchanged depots retained in
    // the final installation. Repair verifies every desired depot instead.
    const installedById = new Map(
      installedDepots.map((depot) => [depot.depotId, depot.manifestId]),
    )
    const desiredIds = new Set(desiredDepots.map(({ depotId }) => depotId))
    this.#historyDepotCount =
      request.kind === 'repair'
        ? desiredDepots.length
        : desiredDepots.filter(
            (depot) => installedById.get(depot.depotId) !== depot.manifestId,
          ).length +
          installedDepots.filter(({ depotId }) => !desiredIds.has(depotId))
            .length
    const result = await this.steam.reconcileApplication({
      dataRoot: this.database.dataRoot,
      kind: request.kind,
      appId: request.appId,
      outputDirectory: request.installPath,
      installedDepots,
      desiredDepots,
      signal,
      onEvent: (event) => this.handleEvent(event),
      reconcile: async (desired) => this.reconcileDatabase(request, desired),
    })
    await this.completeOperation(request, desiredDepots, result)
  }

  private async completeOperation(
    request: ApplicationPlanRequest,
    desiredDepots: ApplicationDepotInput[],
    result: ApplicationTransactionResult,
  ): Promise<void> {
    const completedState: OperationState = {
      status: 'completed',
      kind: request.kind,
      appId: request.appId,
      installPath: request.installPath,
      desiredDepotIds: desiredDepots.map(({ depotId }) => depotId),
      installedBytes: result.logicalInstalledBytes,
      reusedLocalBytes: result.reusedLocalBytes,
      networkBytes: result.networkBytes,
      estimatedDownloadBytes: result.estimatedDownloadBytes,
    }
    if (request.kind === 'repair')
      await clearRepairFallback(request.installPath, this.database.dataRoot)
    // Keep an empty installation's path reserved until its recovery evidence is gone.
    this.database.clearUnusedInstallPath(request.appId)
    this.#repairRequirements.delete(request.appId)
    this.#currentRequest = undefined
    this.#state = completedState
    this.reportLifecycle({
      event: 'operation.completed',
      operationId: request.operationId!,
      transactionId: result.transactionId,
      appId: request.appId,
      kind: request.kind,
      filesAdded: result.filesAdded,
      filesModified: result.filesModified,
      filesDeleted: result.filesDeleted,
      networkBytes: result.networkBytes,
      reusedLocalBytes: result.reusedLocalBytes,
      desiredDepotIds: completedState.desiredDepotIds,
      depotCount: this.#historyDepotCount,
    })
    this.#lifecycleOperationId = undefined
  }

  private async handleOperationFailure(
    request: ApplicationPlanRequest,
    signal: AbortSignal,
    failure: Error,
  ): Promise<void> {
    const disposition = await this.classifyOperationFailure(
      request,
      signal,
      failure,
    )
    if (
      ![
        disposition.cancelled,
        disposition.paused,
        disposition.shuttingDown,
      ].includes(true)
    ) {
      this.reportError(
        diagnosticOperationError(failure),
        this.failureContext(request),
      )
      this.reportLifecycle({
        event: 'operation.failed',
        ...this.failureContext(request),
        error: disposition.serialized.message,
      })
    }
    if (disposition.cancelled && !disposition.commitReady) {
      await discardPrecommitApplicationTransaction(
        request.installPath,
        this.database.dataRoot,
      )
      this.#currentRequest = undefined
      this.database.clearUnusedInstallPath(request.appId)
    }
    if (this.#state.status !== 'active')
      throw new Error('Operation left active state before completion')
    const activeState = this.#state
    const nextState = this.operationFailureState(
      request,
      activeState,
      disposition,
    )
    if (disposition.commitReady) {
      this.#failedOperations.delete(request.appId)
      this.#repairRequirements.set(request.appId, request.installPath)
    }
    if (nextState.status === 'failed') {
      this.#currentRequest = undefined
      const pending = await getResumableApplicationTransaction(
        request.installPath,
        request.appId,
        this.database.dataRoot,
      ).catch(() => null)
      if (!pending) this.database.clearUnusedInstallPath(request.appId)
    }
    this.#state = nextState
    if (nextState.status === 'cancelled')
      this.reportLifecycle({
        event: 'operation.cancelled',
        ...this.lifecycleContext(request, activeState),
      })
    else if (nextState.status === 'paused' || nextState.status === 'resumable')
      this.reportLifecycle({
        event: 'operation.suspended',
        ...this.lifecycleContext(request, activeState),
        status: nextState.status,
      })
    if (!['paused', 'resumable'].includes(nextState.status))
      this.#lifecycleOperationId = undefined
  }

  private async classifyOperationFailure(
    request: ApplicationPlanRequest,
    signal: AbortSignal,
    failure: Error,
  ): Promise<OperationFailureDisposition> {
    const serialized = serializeOperationError(failure)
    // The abort reason belongs to this queue; lower layers may surface a
    // different error while unwinding an interrupted transfer.
    const shuttingDown = isOperationShutdown(signal)
    const resumable = await getResumableApplicationTransaction(
      request.installPath,
      request.appId,
      this.database.dataRoot,
    ).catch(() => null)
    const commitReady = await hasCommitReadyApplicationTransaction(
      request.installPath,
      this.database.dataRoot,
    ).catch(() => true)
    const pauseRequested = this.#pausing && !this.#cancelRequested
    const paused = pauseRequested && resumable?.paused === true
    return {
      serialized,
      shuttingDown,
      resumeFrom:
        paused || isRecoverableOperationError(serialized.kind) || shuttingDown
          ? resumable
          : null,
      commitReady,
      paused,
      cancelled: isCancelledFailure(
        shuttingDown,
        this.#cancelRequested,
        pauseRequested,
        signal,
        failure,
      ),
    }
  }

  private operationFailureState(
    request: ApplicationPlanRequest,
    activeState: ActiveOperationState,
    disposition: OperationFailureDisposition,
  ): OperationState {
    if (disposition.commitReady)
      return repairRequiredState(request.appId, request.installPath)
    if (disposition.cancelled)
      return {
        status: 'cancelled',
        kind: request.kind,
        appId: request.appId,
        installPath: request.installPath,
        desiredDepotIds: activeState.desiredDepotIds,
        error: {
          kind: 'cancellation',
          message: 'The operation was cancelled before commit.',
        },
      }
    if (disposition.resumeFrom) {
      this.#currentRequest = resumablePlanRequest(
        disposition.resumeFrom,
        request.operationId!,
      )
      return disposition.paused
        ? {
            ...activeState,
            status: 'paused',
            activeServerUrls: this.#lastActiveServerUrls,
          }
        : { ...activeState, status: 'resumable', error: disposition.serialized }
    }
    const failed: Extract<OperationState, { status: 'failed' }> = {
      status: 'failed',
      kind: request.kind,
      appId: request.appId,
      installPath: request.installPath,
      desiredDepotIds: activeState.desiredDepotIds,
      error: disposition.serialized,
    }
    this.#failedOperations.set(request.appId, failed)
    return failed
  }

  private async runSafely(
    request: ApplicationPlanRequest,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.run(request, signal)
    } catch (error) {
      const failure = operationError(error)
      const context = this.failureContext(request)
      this.reportError(diagnosticOperationError(failure), context)
      if (!isOperationShutdown(signal))
        this.reportLifecycle({
          event: 'operation.failed',
          ...context,
          error: serializeOperationError(failure).message,
        })
      this.#lifecycleOperationId = undefined
      this.#currentRequest = undefined
      this.#repairRequirements.set(request.appId, request.installPath)
      this.#failedOperations.delete(request.appId)
      this.#state = repairRequiredState(request.appId, request.installPath)
      this.#progressQueued = false
      this.emitState()
      await this.pump()
      this.showNextRepairRequired()
    }
  }

  private showNextRepairRequired(): void {
    if (
      ['active', 'paused', 'resumable', 'repair-required'].includes(
        this.#state.status,
      )
    )
      return
    const next = this.#repairRequirements.entries().next().value
    if (!next) return
    this.#state = repairRequiredState(...next)
    this.emitState()
  }

  private async reconcileDatabase(
    request: ApplicationPlanRequest,
    desired: ApplicationDepotRecord[],
  ): Promise<void> {
    this.database.reconcileInstalledDepots(
      request.appId,
      request.installPath,
      desired,
    )
  }

  private handleEvent(event: ApplicationTransactionEvent): void {
    if (this.#state.status !== 'active') return
    if (event.type === 'transaction') {
      this.#transactionId = event.transactionId
      return
    }
    if (event.type === 'progress') return this.handleProgressEvent(event)
    if (event.type === 'content-servers') {
      // Pause closes connections before the queue can publish the paused state.
      if (!this.#pausing && event.urls.length)
        this.#lastActiveServerUrls = event.urls
      this.#state = { ...this.#state, activeServerUrls: event.urls }
      this.scheduleProgressEmission()
      return
    }
    this.handlePhaseEvent(event)
  }

  private handleProgressEvent(event: ApplicationTransactionProgress): void {
    if (this.#state.status !== 'active') return
    this.#state = {
      ...this.#state,
      operationBytesCompleted: event.operationBytesCompleted,
      operationBytesTotal: event.operationBytesTotal,
      reusedLocalBytes: event.reusedLocal,
      networkBytes: event.actualNetwork,
      estimatedDownloadBytes: event.estimatedDownloadBytes,
    }
    this.scheduleProgressEmission()
  }

  private scheduleProgressEmission(): void {
    if (this.#progressQueued) return
    this.#progressQueued = true
    queueMicrotask(() => {
      if (!this.#progressQueued) return
      this.#progressQueued = false
      this.emitState()
    })
  }

  private handlePhaseEvent(
    event: Extract<ApplicationTransactionEvent, { type: 'phase' }>,
  ): void {
    if (this.#state.status !== 'active') return
    const previousPhase = this.#state.phase
    const phase =
      event.phase === 'persisting-local' || event.phase === 'reconciling'
        ? 'reconciling'
        : event.phase === 'completed'
          ? this.#state.phase
          : event.phase
    if (phase === 'committing' || phase === 'reconciling')
      this.#commitStarted = true
    this.#state = { ...this.#state, phase }
    if (phase !== previousPhase && this.#currentRequest)
      this.reportLifecycle({
        event: 'operation.phase-changed',
        operationId: this.#currentRequest.operationId!,
        transactionId: this.#transactionId,
        appId: this.#currentRequest.appId,
        kind: this.#currentRequest.kind,
        phase,
      })
    this.#progressQueued = false
    this.emitState()
  }

  private emitState(): void {
    this.emitOperation(this.getDownloadQueue())
  }

  private async pump(): Promise<QueuePreparationFailure | undefined> {
    if (this.#pumpPromise) return this.#pumpPromise
    if (
      this.#shuttingDown ||
      ['active', 'paused', 'resumable'].includes(this.#state.status)
    )
      return
    const pumping = (async (): Promise<QueuePreparationFailure | undefined> => {
      let firstFailure: QueuePreparationFailure | undefined
      while (!this.#shuttingDown) {
        // A finishing run may pump while queue acceptance awaits pause or cleanup.
        const item = this.database.claimFirstApplicationQueueItem(
          new Set(this.#repairRequirements.keys()),
          new Set([
            ...this.#queuePreparationFailures.keys(),
            ...this.#removingQueueItems,
            ...(this.#displacedQueueItemId ? [this.#displacedQueueItemId] : []),
          ]),
        )
        if (!item) return firstFailure
        // Claiming removes the pending row before the operation becomes active.
        this.#preparingAppId = item.appId
        try {
          this.reportOperationStarted({
            operationId: item.id,
            appId: item.appId,
            kind: item.kind,
            installPath: item.installPath,
          })
          const maintenance = this.#appMaintenance.get(item.appId)
          if (maintenance) await Promise.allSettled([maintenance])
          const request = await this.requestForQueueItem(item)
          this.begin(request, true)
          return firstFailure
        } catch (error) {
          const operationFailure = operationError(error)
          this.database.restoreApplicationQueueItemAtFront(item)
          this.#queuePreparationFailures.set(item.id, operationFailure.message)
          firstFailure ??= { itemId: item.id, error: operationFailure }
          this.emitState()
          this.reportError(diagnosticOperationError(operationFailure), {
            operationId: item.id,
            appId: item.appId,
            kind: item.kind,
            phase: 'planning',
            networkBytes: '0',
            reusedLocalBytes: '0',
          })
          if (!this.#shuttingDown)
            this.reportLifecycle({
              event: 'operation.failed',
              operationId: item.id,
              appId: item.appId,
              kind: item.kind,
              phase: 'planning',
              networkBytes: '0',
              reusedLocalBytes: '0',
              desiredDepotIds: [...item.depotIds],
              error: serializeOperationError(operationFailure).message,
            })
          this.#lifecycleOperationId = undefined
        } finally {
          this.#preparingAppId = undefined
        }
      }
      return firstFailure
    })()
    this.#pumpPromise = pumping
    try {
      return await pumping
    } finally {
      if (this.#pumpPromise === pumping) this.#pumpPromise = undefined
    }
  }

  private async requestForQueueItem(
    item: ApplicationQueueItem,
  ): Promise<ApplicationPlanRequest> {
    const repairRequired =
      item.kind === 'repair' && this.#repairRequirements.has(item.appId)
    // Repair must be able to archive a journal that normal resume rejects.
    const resumed = await this.resumableRequestForQueueItem(item).catch(
      (error) => {
        if (!repairRequired) throw error
        return null
      },
    )
    if (resumed) return resumed
    const request: ApplicationPlanRequest = {
      operationId: item.id,
      kind: item.kind,
      appId: item.appId,
      installPath: item.installPath,
      manifestTargets: item.manifestTargets,
      historicalDepots: item.historicalDepots,
      historicalBuildId: item.historicalBuildId,
    }
    if (item.kind === 'download') request.requestedDepotIds = item.depotIds
    if (item.kind === 'reconcile') request.desiredDepotIds = item.depotIds
    if (item.kind === 'repair') {
      request.desiredDepotIds = this.database
        .getInstalls(item.appId)
        .map(({ depotId }) => depotId)
      if (repairRequired) {
        request.fixedDesired =
          (await archiveUnresolvedApplicationTransaction(
            item.installPath,
            item.appId,
            this.database.dataRoot,
          )) ?? undefined
        request.repairFallback = request.fixedDesired !== undefined
      }
    }
    return request
  }

  private async resumableRequestForQueueItem(
    item: ApplicationQueueItem,
  ): Promise<ApplicationPlanRequest | null> {
    const resumable = await getResumableApplicationTransaction(
      item.installPath,
      item.appId,
      this.database.dataRoot,
    )
    if (!resumable) return null
    if (resumable.kind !== item.kind)
      throw new Error('Queued operation does not match its saved progress')
    return resumablePlanRequest(resumable, item.id)
  }

  private lifecycleContext(
    request: ApplicationPlanRequest,
    state: ActiveOperationState,
  ) {
    return {
      operationId: request.operationId!,
      transactionId: this.#transactionId,
      appId: request.appId,
      kind: request.kind,
      phase: state.phase,
      networkBytes: state.networkBytes,
      reusedLocalBytes: state.reusedLocalBytes,
      desiredDepotIds: [...state.desiredDepotIds],
      depotCount: this.#historyDepotCount,
    }
  }

  private reportOperationStarted(request: ApplicationPlanRequest): void {
    if (this.#lifecycleOperationId === request.operationId) return
    this.#lifecycleOperationId = request.operationId
    this.reportLifecycle({
      event: 'operation.started',
      operationId: request.operationId!,
      appId: request.appId,
      kind: request.kind,
    })
  }

  private failureContext(
    request: ApplicationPlanRequest,
  ): OperationFailureContext {
    const state = this.#state
    if (state.status !== 'active')
      return {
        operationId: request.operationId!,
        transactionId: this.#transactionId,
        appId: request.appId,
        kind: request.kind,
        phase: 'planning',
        networkBytes: '0',
        reusedLocalBytes: '0',
        desiredDepotIds: [
          ...(request.desiredDepotIds ?? request.requestedDepotIds ?? []),
        ],
      }
    return this.lifecycleContext(request, state)
  }
}

function resumablePlanRequest(
  resumable: ResumableApplicationTransaction,
  operationId: string,
): ApplicationPlanRequest {
  return {
    operationId,
    kind: resumable.kind,
    appId: resumable.appId,
    installPath: resumable.installPath,
    desiredDepotIds: resumable.desiredDepotIds,
    fixedDesired: resumable.desired,
  }
}

function queueItemSnapshot(item: ApplicationQueueItem) {
  return {
    id: item.id,
    appId: item.appId,
    kind: item.kind,
    installPath: item.installPath,
    desiredDepotIds: [...item.depotIds],
    createdAt: item.createdAt,
  }
}

function diagnosticOperationError(error: Error): Error {
  const serialized = serializeOperationError(error)
  const diagnostic = new Error(serialized.message)
  diagnostic.name = `OperationError:${serialized.kind}`
  return diagnostic
}

function isCancelledFailure(
  shuttingDown: boolean,
  cancelRequested: boolean,
  pauseRequested: boolean,
  signal: AbortSignal,
  failure: Error,
): boolean {
  return (
    !shuttingDown &&
    (cancelRequested ||
      (!pauseRequested && (signal.aborted || isOperationCancellation(failure))))
  )
}

function validateManifestTargets(
  targets: StartDownloadRequest['manifestTargets'],
  desiredDepotIds: number[],
): void {
  if (!targets) return
  const desired = new Set(desiredDepotIds)
  const seen = new Set<number>()
  for (const target of targets) {
    validateId(target.depotId, 'depotId')
    validateManifestId(target.manifestId)
    if (!desired.has(target.depotId))
      throw new Error('Manifest target must belong to a selected depot')
    if (seen.has(target.depotId))
      throw new Error('Manifest targets must not contain duplicate depots')
    seen.add(target.depotId)
  }
}
