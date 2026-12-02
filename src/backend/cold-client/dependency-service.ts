import { randomUUID } from 'node:crypto'
import {
  access,
  copyFile,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import type {
  ColdClientDependencyId,
  ColdClientDependencyItemStatus,
  ColdClientDependencyStatus,
} from '../../types/cold-client.ts'
import {
  coldClientDependencyIds,
  coldClientDependencyIdSchema,
} from '../../types/cold-client.ts'
import { writeDurableJson } from '../filesystem/durable-json.ts'
import { ArchiveExtractor, validateExtractedTree } from './archive-extractor.ts'
import {
  type ArtifactDescriptor,
  type DependencyMetadata,
  type RemoteArtifact,
  artifactDescriptorSchema,
  dependencyMetadataSchema,
  emptyDependencyMetadata,
  gbeSettingsExampleFiles,
  gbeSettingsExamplesPath,
  githubReleaseSchema,
  parseRemoteArtifact,
} from './dependency-schema.ts'
import { asError } from './error.ts'
import { ColdClientMutationMutex } from './mutation-mutex.ts'
import type {
  BackgroundDownloadCoordinator,
  JobContext,
} from '../downloads/background-download-coordinator.ts'
import { writeHttpTransfer } from '../downloads/http-transfer.ts'
import { abortable } from '../shared/abortable.ts'
import { networkFetch } from '../shared/network-diagnostics.ts'

interface DependencyDefinition {
  dependencyId: ColdClientDependencyId
  repository: string
  assetName: string
  archive: boolean
  requiredFiles: string[]
}

interface ColdClientFetcher {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>
}

interface DependencyServiceOptions {
  platform?: NodeJS.Platform
  fetcher?: ColdClientFetcher
  extractor?: ArchiveExtractor
  mutex?: ColdClientMutationMutex
  backgroundDownloads?: BackgroundDownloadCoordinator
  now?: () => number
  reportCleanupError?: (error: Error) => void
  statusChanged?: (status: ColdClientDependencyStatus) => void
}

const definitions = {
  '7zip': {
    dependencyId: '7zip',
    repository: 'ip7z/7zip',
    assetName: '7zr.exe',
    archive: false,
    requiredFiles: ['7zr.exe'],
  },
  gbe: {
    dependencyId: 'gbe',
    repository: 'Detanup01/gbe_fork',
    assetName: 'emu-win-release-vs26.7z',
    archive: true,
    requiredFiles: [
      'release/steamclient_experimental/ColdClientLoader.ini',
      'release/steamclient_experimental/GameOverlayRenderer.dll',
      'release/steamclient_experimental/GameOverlayRenderer64.dll',
      'release/steamclient_experimental/steamclient.dll',
      'release/steamclient_experimental/steamclient64.dll',
      'release/steamclient_experimental/steamclient_loader_x86.exe',
      'release/steamclient_experimental/steamclient_loader_x64.exe',
      'release/steamclient_experimental/extra_dlls/steamclient_extra_x86.dll',
      'release/steamclient_experimental/extra_dlls/steamclient_extra_x64.dll',
      'release/tools/generate_interfaces/generate_interfaces_x64.exe',
      ...gbeSettingsExampleFiles.map(
        (name) => `${gbeSettingsExamplesPath}/${name}`,
      ),
    ],
  },
  gse: {
    dependencyId: 'gse',
    repository: 'alex47exe/gse_fork_tools',
    assetName: 'gen_emu_cfg-Windows-Release.7z',
    archive: true,
    requiredFiles: [
      'generate_emu_config/generate_emu_config.exe',
      'generate_emu_config/_internal/python312.dll',
      'generate_emu_config/_DEFAULT/1/steam_settings/configs.overlay.ini',
    ],
  },
} satisfies Record<ColdClientDependencyId, DependencyDefinition>
export const automaticCheckIntervalMs = 60 * 60 * 1000

export class ColdClientDependencyService {
  readonly root: string
  readonly dependenciesRoot: string
  readonly loginFilename = 'my_login.txt'
  readonly #metadataPath: string
  readonly #downloadsRoot: string
  readonly #stagingRoot: string
  readonly #platform: NodeJS.Platform
  readonly #fetcher: ColdClientFetcher
  readonly #extractor: ArchiveExtractor
  readonly #mutex: ColdClientMutationMutex
  readonly #backgroundDownloads?: BackgroundDownloadCoordinator
  readonly #metadataMutex = new ColdClientMutationMutex()
  readonly #now: () => number
  readonly #reportCleanupError: (error: Error) => void
  readonly #statusChanged: (status: ColdClientDependencyStatus) => void
  readonly #remote = new Map<ColdClientDependencyId, RemoteArtifact>()
  readonly #checkErrors = new Map<ColdClientDependencyId, string>()
  #metadata = emptyDependencyMetadata()
  #check: Promise<ColdClientDependencyStatus> | undefined
  #update: Promise<ColdClientDependencyStatus> | undefined
  #shutdown = false
  #initialized = false
  readonly #abortController = new AbortController()

  constructor(userDataRoot: string, options: DependencyServiceOptions = {}) {
    this.root = join(userDataRoot, 'coldclient')
    this.dependenciesRoot = dependencyCache(userDataRoot)
    this.#metadataPath = join(this.dependenciesRoot, 'metadata.json')
    this.#downloadsRoot = join(this.root, 'downloads')
    this.#stagingRoot = join(this.root, 'staging')
    this.#platform = options.platform ?? process.platform
    this.#fetcher = options.fetcher ?? networkFetch
    this.#extractor = options.extractor ?? new ArchiveExtractor()
    this.#mutex = options.mutex ?? new ColdClientMutationMutex()
    this.#backgroundDownloads = options.backgroundDownloads
    this.#now = options.now ?? Date.now
    this.#reportCleanupError = options.reportCleanupError ?? (() => {})
    this.#statusChanged = options.statusChanged ?? (() => {})
  }

  async initialize(referencedGbeAssetIds: ReadonlySet<number> = new Set()) {
    await mkdir(this.dependenciesRoot, { recursive: true })
    await this.cleanupTemporaryPaths()
    this.#metadata = await readDependencyMetadata(this.#metadataPath)
    await this.cleanupInactiveArtifacts(referencedGbeAssetIds)
    this.#initialized = true
  }

  async getStatus(): Promise<ColdClientDependencyStatus> {
    this.assertInitialized()
    if (this.#check) return this.#check
    return this.buildStatus()
  }

  private async buildStatus(): Promise<ColdClientDependencyStatus> {
    const activeGseId = this.#metadata.active.gse
    const loginDirectory =
      activeGseId === null
        ? null
        : join(
            this.artifactDirectory('gse', activeGseId),
            'generate_emu_config',
          )
    const dependencies = await Promise.all(
      coldClientDependencyIds.map(async (dependencyId) =>
        this.dependencyStatus(
          dependencyId,
          await this.installedArtifact(dependencyId),
        ),
      ),
    )
    return {
      supported: this.#platform === 'win32',
      dependencies,
      lastCheckedAt: this.#metadata.lastCheckedAt,
      loginFileExists:
        loginDirectory !== null &&
        (await exists(join(loginDirectory, this.loginFilename))),
      loginDirectory,
    }
  }

  checkForUpdates(): Promise<ColdClientDependencyStatus> {
    this.assertSupported()
    this.assertAccepting()
    this.assertInitialized()
    if (this.#check) return this.#check
    this.#check = this.performCheck().finally(() => {
      this.#check = undefined
    })
    return this.#check
  }

  async checkForUpdatesOnStartup(): Promise<ColdClientDependencyStatus> {
    this.assertSupported()
    this.assertAccepting()
    this.assertInitialized()
    if (this.#check) return this.#check
    const lastCheckedAt = this.#metadata.lastCheckedAt
    const elapsed = lastCheckedAt === null ? null : this.#now() - lastCheckedAt
    if (
      elapsed !== null &&
      elapsed >= 0 &&
      elapsed < automaticCheckIntervalMs
    ) {
      return this.buildStatus()
    }
    return this.checkForUpdates()
  }

  private async performCheck(): Promise<ColdClientDependencyStatus> {
    await Promise.allSettled(
      coldClientDependencyIds.map(async (dependencyId) => {
        try {
          this.#remote.set(
            dependencyId,
            await this.fetchLatestArtifact(dependencyId),
          )
          this.#checkErrors.delete(dependencyId)
        } catch (error) {
          this.#remote.delete(dependencyId)
          this.#checkErrors.set(dependencyId, errorMessage(error))
        }
      }),
    )
    await this.#metadataMutex.runExclusive(async () => {
      const metadata = dependencyMetadataSchema.parse({
        ...this.#metadata,
        lastCheckedAt: this.#now(),
      })
      await writeDurableJson(this.#metadataPath, metadata)
      this.#metadata = metadata
    })
    const status = await this.buildStatus()
    this.publishStatus(status)
    // An absent dependency requires an explicit first install (or reinstall).
    for (const item of this.#backgroundDownloads ? status.dependencies : []) {
      if (item.status !== 'update-available') continue
      void this.installDependency(item.dependencyId).catch(() => {
        // The job retains the failure for Settings and the Jobs history.
      })
    }
    return status
  }

  async removeDependency(dependencyId: ColdClientDependencyId) {
    this.assertSupported()
    this.assertAccepting()
    this.assertInitialized()
    const id = coldClientDependencyIdSchema.parse(dependencyId)
    this.assertRemovalIdle()
    await this.#mutex.runExclusive(async () => {
      this.assertRemovalIdle()
      await this.#metadataMutex.runExclusive(async () => {
        // Game installations are independent copies; only the managed cache is removed.
        await rm(join(this.dependenciesRoot, id), {
          recursive: true,
          force: true,
        })
        const metadata = dependencyMetadataSchema.parse({
          ...this.#metadata,
          active: { ...this.#metadata.active, [id]: null },
          artifacts: this.#metadata.artifacts.filter(
            (artifact) => artifact.dependencyId !== id,
          ),
        })
        await writeDurableJson(this.#metadataPath, metadata)
        this.#metadata = metadata
        this.#remote.delete(id)
        this.#checkErrors.delete(id)
      })
    })
    const status = await this.buildStatus()
    this.publishStatus(status)
    return status
  }

  private assertRemovalIdle() {
    // Archive jobs can depend on the 7-Zip cache even when removing another ID.
    if (
      this.#update ||
      this.#backgroundDownloads
        ?.snapshot()
        .jobs.some(
          (job) =>
            job.kind === 'dependency' &&
            (job.status === 'queued' || job.status === 'active'),
        )
    ) {
      throw new Error('Wait for dependency downloads to finish')
    }
  }

  updateDependencies(
    dependencyIds: ColdClientDependencyId[],
  ): Promise<ColdClientDependencyStatus> {
    this.assertSupported()
    this.assertAccepting()
    this.assertInitialized()
    if (this.#update) throw new Error('A dependency update is already running')
    const selected = dependencyIds.map((id) =>
      coldClientDependencyIdSchema.parse(id),
    )
    if (selected.length === 0) throw new Error('Select at least one dependency')
    if (new Set(selected).size !== selected.length) {
      throw new Error('Dependencies must not contain duplicates')
    }
    this.#update = this.performUpdate(selected).finally(() => {
      this.#update = undefined
    })
    return this.#update
  }

  activeArtifact(
    dependencyId: ColdClientDependencyId,
  ): ArtifactDescriptor | null {
    const assetId = this.#metadata.active[dependencyId]
    return assetId === null
      ? null
      : (this.#metadata.artifacts.find(
          (artifact) =>
            artifact.dependencyId === dependencyId &&
            artifact.assetId === assetId,
        ) ?? null)
  }

  artifact(
    dependencyId: ColdClientDependencyId,
    assetId: number,
  ): ArtifactDescriptor | null {
    return (
      this.#metadata.artifacts.find(
        (artifact) =>
          artifact.dependencyId === dependencyId &&
          artifact.assetId === assetId,
      ) ?? null
    )
  }

  // Called through the orchestration service's dependency contract.
  // fallow-ignore-next-line unused-class-member
  async validateArtifactSnapshot(
    dependencyId: ColdClientDependencyId,
    assetId: number,
  ): Promise<{ descriptor: ArtifactDescriptor; directory: string }> {
    const descriptor = this.artifact(dependencyId, assetId)
    if (!descriptor)
      throw new Error('ColdClient dependency metadata is missing')
    await this.validateArtifact(dependencyId, assetId)
    return {
      descriptor,
      directory: this.artifactDirectory(dependencyId, assetId),
    }
  }

  artifactDirectory(
    dependencyId: ColdClientDependencyId,
    assetId: number,
  ): string {
    return artifactDirectory(this.dependenciesRoot, dependencyId, assetId)
  }

  async shutdown(): Promise<void> {
    if (this.#shutdown) return
    this.#shutdown = true
    this.#abortController.abort(new Error('Application is shutting down'))
    await Promise.allSettled(
      [this.#check, this.#update].filter(
        (operation): operation is Promise<ColdClientDependencyStatus> =>
          operation !== undefined,
      ),
    )
  }

  private async performUpdate(
    selected: ColdClientDependencyId[],
  ): Promise<ColdClientDependencyStatus> {
    const archiveSelected = selected.some((id) => definitions[id].archive)
    const updateExtractor =
      selected.includes('7zip') ||
      (archiveSelected && this.#metadata.active['7zip'] === null)
    if (updateExtractor) await this.installDependency('7zip')
    for (const dependencyId of selected) {
      if (dependencyId !== '7zip') await this.installDependency(dependencyId)
    }
    return this.getStatus()
  }

  private async installDependency(
    dependencyId: ColdClientDependencyId,
    context?: JobContext,
  ): Promise<void> {
    if (this.#backgroundDownloads && !context) {
      return this.#backgroundDownloads.enqueue({
        key: `dependency:${dependencyId}`,
        kind: 'dependency',
        title: `Dependency ${dependencyId}`,
        source: `GitHub: ${definitions[dependencyId].repository}`,
        run: (job) => this.installDependency(dependencyId, job),
      })
    }
    this.#abortController.signal.throwIfAborted()
    const signal = context?.signal ?? this.#abortController.signal
    const remote =
      this.#remote.get(dependencyId) ??
      (await this.fetchLatestArtifact(dependencyId, signal))
    this.#remote.set(dependencyId, remote)
    this.#checkErrors.delete(dependencyId)
    const operationId = randomUUID()
    const downloadDirectory = context
      ? join(context.workspace, 'download')
      : join(this.#downloadsRoot, operationId)
    const stagingDirectory = context
      ? join(context.workspace, 'staging')
      : join(this.#stagingRoot, operationId)
    const downloadPath = join(downloadDirectory, remote.assetName)
    await mkdir(downloadDirectory, { recursive: true })
    await mkdir(stagingDirectory, { recursive: true })
    try {
      const sha256 = await this.download(
        remote,
        downloadDirectory,
        signal,
        context,
      )
      context?.progress('verifying')
      if (remote.digest !== null && remote.digest !== sha256) {
        throw new Error('Downloaded dependency digest does not match GitHub')
      }
      if (dependencyId === '7zip') {
        await validatePortableExecutable(downloadPath, remote.assetName)
        await rename(downloadPath, join(stagingDirectory, '7zr.exe'))
      } else {
        const extractorId = this.#metadata.active['7zip']
        if (extractorId === null) throw new Error('7-Zip is not available')
        await this.#extractor.extract(
          join(this.artifactDirectory('7zip', extractorId), '7zr.exe'),
          downloadPath,
          stagingDirectory,
          signal,
        )
      }
      await validateInventory(
        stagingDirectory,
        definitions[dependencyId].requiredFiles,
      )
      const descriptor = artifactDescriptorSchema.parse({
        dependencyId,
        repository: remote.repository,
        assetId: remote.assetId,
        releaseId: remote.releaseId,
        tag: remote.tag,
        publishedAt: remote.publishedAt,
        assetName: remote.assetName,
        sourceUrl: remote.sourceUrl,
        sha256,
        verificationMode:
          remote.digest === null ? 'https-inventory' : 'github-digest',
        validatedAt: this.#now(),
      })
      await this.activate(descriptor, stagingDirectory, signal, context)
      this.publishStatus(await this.buildStatus())
    } finally {
      await rm(downloadDirectory, { recursive: true, force: true })
      await rm(stagingDirectory, { recursive: true, force: true })
    }
  }

  private async activate(
    descriptor: ArtifactDescriptor,
    stagingDirectory: string,
    signal: AbortSignal = this.#abortController.signal,
    context?: JobContext,
  ): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      signal.throwIfAborted()
      const dependencyId = descriptor.dependencyId
      let oldLogin: string | null = null
      if (dependencyId === 'gse') {
        const activeId = this.#metadata.active.gse
        if (activeId !== null) {
          const candidate = join(
            this.artifactDirectory('gse', activeId),
            'generate_emu_config',
            this.loginFilename,
          )
          if (await exists(candidate)) oldLogin = candidate
        }
      }
      await validateInventory(
        stagingDirectory,
        definitions[dependencyId].requiredFiles,
      )
      signal.throwIfAborted()
      context?.beginPublish()
      const destination = this.artifactDirectory(
        dependencyId,
        descriptor.assetId,
      )
      await mkdir(dirname(destination), { recursive: true })
      if (await exists(destination)) {
        let valid = true
        try {
          await this.validateArtifact(dependencyId, descriptor.assetId)
        } catch {
          valid = false
        }
        if (valid) {
          if (oldLogin) {
            await copyFile(
              oldLogin,
              join(destination, 'generate_emu_config', this.loginFilename),
            )
          }
        } else {
          if (oldLogin) {
            await copyFile(
              oldLogin,
              join(stagingDirectory, 'generate_emu_config', this.loginFilename),
            )
          }
          await rm(destination, { recursive: true, force: true })
          await rename(stagingDirectory, destination)
        }
      } else {
        if (oldLogin) {
          await copyFile(
            oldLogin,
            join(stagingDirectory, 'generate_emu_config', this.loginFilename),
          )
        }
        await rename(stagingDirectory, destination)
      }
      await this.#metadataMutex.runExclusive(async () => {
        const metadata = dependencyMetadataSchema.parse({
          ...this.#metadata,
          active: {
            ...this.#metadata.active,
            [dependencyId]: descriptor.assetId,
          },
          artifacts: [
            ...this.#metadata.artifacts.filter(
              (artifact) =>
                artifact.dependencyId !== dependencyId ||
                artifact.assetId !== descriptor.assetId,
            ),
            descriptor,
          ],
        })
        await writeDurableJson(this.#metadataPath, metadata)
        this.#metadata = metadata
      })
    })
  }

  private async download(
    remote: RemoteArtifact,
    directory: string,
    signal: AbortSignal,
    context?: JobContext,
  ): Promise<string> {
    const response = await this.#fetcher(remote.sourceUrl, {
      headers: { Accept: 'application/octet-stream' },
      signal,
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Dependency download failed (${response.status})`)
    }
    if (new URL(response.url || remote.sourceUrl).protocol !== 'https:') {
      await response.body.cancel().catch(() => {})
      throw new Error('Dependency download redirected outside HTTPS')
    }
    const result = await writeHttpTransfer({
      response,
      workspace: directory,
      filename: remote.assetName,
      signal,
      hash: 'sha256',
      maxBytes: remote.expectedSize,
      progress: (bytes, total) =>
        context?.progress('downloading', bytes, total ?? remote.expectedSize),
    })
    if (result.bytes !== remote.expectedSize) {
      throw new Error('Downloaded dependency size does not match GitHub')
    }
    return result.digest!
  }

  private async fetchLatestArtifact(
    dependencyId: ColdClientDependencyId,
    signal: AbortSignal = this.#abortController.signal,
  ): Promise<RemoteArtifact> {
    const definition = definitions[dependencyId]
    const response = await abortable(
      this.#fetcher(
        `https://api.github.com/repos/${definition.repository}/releases/latest`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal,
        },
      ),
      signal,
    )
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Dependency update check failed (${response.status})`)
    }
    return parseRemoteArtifact(
      dependencyId,
      definition.repository,
      definition.assetName,
      githubReleaseSchema.parse(await abortable(response.json(), signal)),
    )
  }

  private dependencyStatus(
    dependencyId: ColdClientDependencyId,
    current: ArtifactDescriptor | null,
  ): ColdClientDependencyItemStatus {
    const available = this.#remote.get(dependencyId) ?? null
    const error = this.#checkErrors.get(dependencyId) ?? null
    return {
      dependencyId,
      status: dependencyState(current, available, error),
      currentAssetId: current?.assetId ?? null,
      currentTag: current?.tag ?? null,
      availableAssetId: available?.assetId ?? null,
      availableTag: available?.tag ?? null,
      error,
    }
  }

  private async installedArtifact(
    dependencyId: ColdClientDependencyId,
  ): Promise<ArtifactDescriptor | null> {
    const current = this.activeArtifact(dependencyId)
    if (!current) return null
    try {
      await validateRequiredFiles(
        this.artifactDirectory(dependencyId, current.assetId),
        definitions[dependencyId].requiredFiles,
      )
      return current
    } catch {
      return null
    }
  }

  private async validateArtifact(
    dependencyId: ColdClientDependencyId,
    assetId: number,
  ): Promise<void> {
    const directory = this.artifactDirectory(dependencyId, assetId)
    if (dependencyId === '7zip') {
      await validatePortableExecutable(join(directory, '7zr.exe'), '7zr.exe')
    }
    await validateInventory(directory, definitions[dependencyId].requiredFiles)
  }

  private async cleanupTemporaryPaths(): Promise<void> {
    for (const path of [this.#downloadsRoot, this.#stagingRoot]) {
      try {
        await rm(path, { recursive: true, force: true })
        await mkdir(path, { recursive: true })
      } catch (error) {
        this.#reportCleanupError(asError(error))
      }
    }
  }

  private async cleanupInactiveArtifacts(
    referencedGbeAssetIds: ReadonlySet<number>,
  ): Promise<void> {
    for (const artifact of this.#metadata.artifacts) {
      if (
        this.#metadata.active[artifact.dependencyId] === artifact.assetId ||
        (artifact.dependencyId === 'gbe' &&
          referencedGbeAssetIds.has(artifact.assetId))
      ) {
        continue
      }
      try {
        await rm(
          this.artifactDirectory(artifact.dependencyId, artifact.assetId),
          {
            recursive: true,
            force: true,
          },
        )
      } catch (error) {
        this.#reportCleanupError(asError(error))
      }
    }
  }

  private assertSupported(): void {
    if (this.#platform !== 'win32') {
      throw new Error('ColdClient dependencies are available only on Windows')
    }
  }

  private publishStatus(status: ColdClientDependencyStatus) {
    // A detached Settings webview cannot turn a valid installation into a failed job.
    try {
      this.#statusChanged(status)
    } catch {
      /* The next RPC snapshot restores status. */
    }
  }

  private assertAccepting(): void {
    if (this.#shutdown) throw new Error('Dependency service is shutting down')
  }

  private assertInitialized(): void {
    if (!this.#initialized) {
      throw new Error('ColdClient dependency cache is unavailable')
    }
  }
}

function dependencyCache(userDataRoot: string) {
  return join(userDataRoot, 'coldclient', 'dependencies')
}

function artifactDirectory(
  root: string,
  dependencyId: ColdClientDependencyId,
  assetId: number,
): string {
  return join(root, dependencyId, String(assetId))
}

async function readDependencyMetadata(
  path: string,
): Promise<DependencyMetadata> {
  try {
    return dependencyMetadataSchema.parse(
      JSON.parse(await readFile(path, 'utf8')),
    )
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT')
      return emptyDependencyMetadata()
    throw new Error('ColdClient dependency metadata is invalid', {
      cause: error,
    })
  }
}

// Use the same on-disk active install for the desktop and the read-only CLI.
export async function resolveGbeSettingsExamples(userDataRoot: string) {
  const cache = dependencyCache(userDataRoot)
  const { active } = await readDependencyMetadata(join(cache, 'metadata.json'))
  const installMessage =
    'Download GBE Fork in Settings → ColdClient dependencies to generate steam_settings.'
  if (active.gbe === null) throw new Error(installMessage)
  const directory = artifactDirectory(cache, 'gbe', active.gbe)
  try {
    await validateRequiredFiles(directory, definitions.gbe.requiredFiles)
  } catch (error) {
    throw new Error(installMessage, { cause: error })
  }
  return join(directory, gbeSettingsExamplesPath)
}

function dependencyState(
  current: ArtifactDescriptor | null,
  available: RemoteArtifact | null,
  error: string | null,
): ColdClientDependencyItemStatus['status'] {
  if (!current) return 'missing'
  if (error) return 'check-failed'
  if (available && available.assetId !== current.assetId)
    return 'update-available'
  return 'current'
}

async function validateInventory(
  root: string,
  requiredFiles: string[],
): Promise<void> {
  await validateExtractedTree(root)
  await validateRequiredFiles(root, requiredFiles)
}

async function validateRequiredFiles(
  root: string,
  requiredFiles: string[],
): Promise<void> {
  for (const relativePath of requiredFiles) {
    const metadata = await stat(join(root, relativePath))
    if (!metadata.isFile() || metadata.size === 0) {
      throw new Error(`Dependency file is missing or empty: ${relativePath}`)
    }
  }
}

async function validatePortableExecutable(
  path: string,
  expectedName: string,
): Promise<void> {
  if (basename(path) !== expectedName)
    throw new Error('Unexpected executable name')
  const metadata = await stat(path)
  if (!metadata.isFile() || metadata.size === 0) {
    throw new Error('Downloaded extractor is empty')
  }
  const handle = await open(path, 'r')
  try {
    const signature = Buffer.alloc(2)
    const { bytesRead } = await handle.read(signature, 0, 2, 0)
    if (bytesRead !== 2 || signature[0] !== 0x4d || signature[1] !== 0x5a) {
      throw new Error('Downloaded extractor is not a Windows executable')
    }
  } finally {
    await handle.close()
  }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  )
}

function filesystemErrorCode<ErrorValue>(
  error: ErrorValue,
): string | undefined {
  const result = z.object({ code: z.coerce.string() }).safeParse(error)
  return result.success ? result.data.code : undefined
}

function errorMessage<ErrorValue>(error: ErrorValue): string {
  const result = z.instanceof(Error).safeParse(error)
  return result.success ? result.data.message : 'Dependency check failed'
}
