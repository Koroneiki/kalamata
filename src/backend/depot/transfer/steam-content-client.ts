import { abortable } from '../../shared/abortable.ts'
import type { ChunkClient, ContentServer } from './chunk-client.ts'
import {
  HttpStatusError,
  buildChunkUrl,
  contentServerVhost,
  downloadChunkData,
} from './chunk-http.ts'
import { processChunkData } from './chunk-codec.ts'
import type { SteamContentUser } from '../../steam/types.ts'
import { ChunkNetworkDiagnostics } from '../../shared/chunk-network-diagnostics.ts'

export class SteamContentClient implements ChunkClient {
  readonly #pendingTokens = new Map<string, Promise<string>>()
  readonly #tokenRequiredHosts = new Set<string>()

  constructor(
    private readonly user: Pick<
      SteamContentUser,
      'getContentServers' | 'getCDNAuthToken'
    >,
    private readonly depotKey: Buffer,
    private readonly network = new ChunkNetworkDiagnostics(),
  ) {}

  getContentServers(appId: number): Promise<{ servers: ContentServer[] }> {
    return this.user.getContentServers(appId)
  }

  async downloadChunk(
    appId: number,
    depotId: number,
    chunkSha1: string,
    server: ContentServer,
    signal?: AbortSignal,
    expectedSize?: number,
  ): Promise<{ chunk: Buffer; networkBytes: number }> {
    const hostname = contentServerVhost(server)
    const tokenCacheKey = `${depotId}_${hostname}`
    let token =
      server.usetokenauth === 1 || this.#tokenRequiredHosts.has(tokenCacheKey)
        ? await abortable(this.#getToken(appId, depotId, hostname), signal)
        : ''

    let location = buildChunkUrl(server, depotId, chunkSha1, token)
    let encrypted: Buffer
    try {
      encrypted = await downloadChunkData(
        location.url,
        location.vhost,
        signal,
        this.network.fetch,
      )
    } catch (error) {
      // Some servers omit token auth metadata, and cached tokens may expire during long downloads.
      if (!(error instanceof HttpStatusError) || error.statusCode !== 403)
        throw error
      this.#tokenRequiredHosts.add(tokenCacheKey)
      const refreshed = await abortable(
        this.#getToken(appId, depotId, hostname),
        signal,
      )
      if (refreshed === token) throw error
      token = refreshed
      location = buildChunkUrl(server, depotId, chunkSha1, token)
      encrypted = await downloadChunkData(
        location.url,
        location.vhost,
        signal,
        this.network.fetch,
      )
    }
    const networkBytes = encrypted.length
    return {
      chunk: await processChunkData(
        encrypted,
        this.depotKey,
        chunkSha1,
        expectedSize,
        signal,
      ),
      networkBytes,
    }
  }

  dispose(): void {
    this.network.flush()
  }

  #getToken(appId: number, depotId: number, hostname: string): Promise<string> {
    const cacheKey = `${depotId}_${hostname}`
    const pending = this.#pendingTokens.get(cacheKey)
    if (pending) return pending
    // steam-user caches tokens with their expiration; only coalesce concurrent
    // requests here so later chunks never bypass that expiration check.
    const token = this.user
      .getCDNAuthToken(appId, depotId, hostname)
      .then((result) => result.token)
      .finally(() => this.#pendingTokens.delete(cacheKey))
    this.#pendingTokens.set(cacheKey, token)
    return token
  }
}
