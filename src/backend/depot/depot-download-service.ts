import { abortable } from '../shared/abortable.ts'
import { ChunkNetworkDiagnostics } from '../shared/chunk-network-diagnostics.ts'
import {
  ApplicationTransactionError,
  type ApplicationDepotRecord,
  type ApplicationTransactionEvent,
  type ApplicationTransactionResult,
  type DesiredApplicationDepot,
  type RunApplicationTransactionOptions,
} from './install/transaction/types.ts'
import { recoverAndRunApplicationTransaction } from './install/transaction/transaction.ts'
import type { DepotManifest } from './manifests/types.ts'
import { SteamContentClient } from './transfer/steam-content-client.ts'
import type { ChunkClient, ContentServer } from './transfer/chunk-client.ts'
import type { SteamSession } from '../steam/steam-session.ts'

export interface ApplicationDepotInput {
  depotId: number
  ownerAppId: number
  manifestId: string
  buildId?: string
  pinned?: boolean
  manifest: DepotManifest
  depotKey: Buffer
}

export interface ReconcileApplicationOptions {
  dataRoot: string
  kind: 'download' | 'reconcile' | 'repair'
  appId: number
  outputDirectory: string
  installedDepots: ApplicationDepotInput[]
  desiredDepots: ApplicationDepotInput[]
  signal?: AbortSignal
  onEvent?: (event: ApplicationTransactionEvent) => void
  reconcile: (desired: ApplicationDepotRecord[]) => Promise<void>
}

export class DepotDownloadService {
  constructor(private readonly session: SteamSession) {}

  async reconcileApplication(
    options: ReconcileApplicationOptions,
  ): Promise<ApplicationTransactionResult> {
    validateApplicationOptions(options)
    options.signal?.throwIfAborted()
    const network = new ChunkNetworkDiagnostics(
      options.appId,
      undefined,
      undefined,
      (urls) => options.onEvent?.({ type: 'content-servers', urls }),
    )
    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const removeDisconnectListener = this.session.onDisconnect((error) =>
      controller.abort(
        new ApplicationTransactionError(
          'steam',
          'Steam disconnected during the application operation',
          { cause: error },
        ),
      ),
    )
    try {
      const desiredDepots: DesiredApplicationDepot[] =
        options.desiredDepots.map((depot) => ({
          ...depot,
          client: new LazySteamContentClient(
            this.session,
            depot.depotKey,
            controller.signal,
            network,
          ),
        }))
      const transactionOptions: RunApplicationTransactionOptions = {
        dataRoot: options.dataRoot,
        kind: options.kind,
        appId: options.appId,
        outputDirectory: options.outputDirectory,
        installedDepots: options.installedDepots,
        desiredDepots,
        signal: controller.signal,
        reconcile: options.reconcile,
      }
      if (options.onEvent) transactionOptions.onEvent = options.onEvent
      return await recoverAndRunApplicationTransaction(transactionOptions)
    } finally {
      removeDisconnectListener()
      options.signal?.removeEventListener('abort', onAbort)
      network.flush()
    }
  }
}

class LazySteamContentClient implements ChunkClient {
  #client: Promise<SteamContentClient> | undefined

  constructor(
    private readonly session: SteamSession,
    private readonly depotKey: Buffer,
    private readonly operationSignal: AbortSignal,
    private readonly network: ChunkNetworkDiagnostics,
  ) {}

  async getContentServers(appId: number) {
    return (await this.getClient()).getContentServers(appId)
  }

  async downloadChunk(
    appId: number,
    depotId: number,
    sha: string,
    server: ContentServer,
    signal?: AbortSignal,
    expectedSize?: number,
  ) {
    return (await this.getClient()).downloadChunk(
      appId,
      depotId,
      sha,
      server,
      signal,
      expectedSize,
    )
  }

  private getClient(): Promise<SteamContentClient> {
    this.#client ??= abortable(this.session.getClient(), this.operationSignal)
      .then((user) => new SteamContentClient(user, this.depotKey, this.network))
      .catch((error) => {
        if (this.operationSignal.aborted) throw this.operationSignal.reason
        throw new ApplicationTransactionError(
          'steam',
          'Steam connection or authorization failed',
          { cause: error },
        )
      })
    return this.#client
  }
}

function validateApplicationOptions(
  options: ReconcileApplicationOptions,
): void {
  if (!Number.isInteger(options.appId) || options.appId <= 0)
    throw new Error('appId must be a positive integer')
  if (!options.outputDirectory) throw new Error('outputDirectory is required')
  for (const depot of [...options.installedDepots, ...options.desiredDepots]) {
    if (!Number.isInteger(depot.depotId) || depot.depotId <= 0)
      throw new Error('depotId must be a positive integer')
    if (!Buffer.isBuffer(depot.depotKey) || depot.depotKey.length !== 32)
      throw new Error('depotKey must be a 32-byte Buffer')
  }
}
