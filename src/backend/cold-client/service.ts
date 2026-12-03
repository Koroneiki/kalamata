import { randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, realpath, rm, rmdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type {
  ColdClientInstallation,
  ColdClientLoaderArchitecture,
  ColdClientOperationKind,
  ColdClientSetupDraft,
  ColdClientSetupRequest,
  ColdClientSetupWarning,
  ColdClientStatus,
} from '../../types/cold-client.ts'
import { coldClientSetupRequestSchema } from '../../types/cold-client.ts'
import { acquireOutputLock } from '../depot/install/output-lock.ts'
import { filesystemErrorCode } from '../depot/install/transaction/types.ts'
import { recoverSteamSettingsPublication } from '../steam-settings/publication.ts'
import type { ArtifactDescriptor } from './dependency-schema.ts'
import { asError } from './error.ts'
import {
  readColdClientLoaderIniValues,
  updateColdClientLoaderIni,
} from './ini.ts'
import { generateSteamInterfaces } from './interface-generator.ts'
import {
  assertCoreUpdateOwnership,
  assertSafeDirectory,
  assertSafeRelativeFile,
  gbeCoreDirectory,
  gbeManagedCoreFiles,
  loaderExecutables,
  loaderIniFile,
} from './managed-inventory.ts'
import type { ColdClientOperationContext } from './operation-coordinator.ts'
import { hasColdClientRecoveryJournal } from './replacement.ts'

interface ServiceDatabase {
  readonly dataRoot: string
  getLibraryEntry(appId: number): { installPath: string | null } | null
  getInstalls(appId: number): unknown[]
  getColdClientInstallation(appId: number): ColdClientInstallation | null
  deleteColdClientInstallation(appId: number): void
  clearUnusedInstallPath(appId: number): void
}

interface ServiceDependencies {
  activeArtifact(dependencyId: 'gbe'): ArtifactDescriptor | null
  artifact(dependencyId: 'gbe', assetId: number): ArtifactDescriptor | null
  validateArtifactSnapshot(
    dependencyId: 'gbe',
    assetId: number,
  ): Promise<{ descriptor: ArtifactDescriptor; directory: string }>
}

interface InspectorProvider {
  inspect(appId: number): Promise<ColdClientSetupDraft>
}

interface OperationProvider {
  run<Result>(
    kind: ColdClientOperationKind,
    appId: number,
    operation: (context: ColdClientOperationContext) => Promise<Result>,
  ): Promise<Result>
}

interface ReplacementProvider {
  replaceSetup(options: {
    installRoot: string
    stagingDirectory: string
    previousInstallation: ColdClientInstallation | null
    targetInstallation: ColdClientInstallation
    validateLive(directory: string): Promise<void>
  }): Promise<void>
  replaceCore(options: {
    installRoot: string
    stagingDirectory: string
    previousInstallation: ColdClientInstallation
    targetInstallation: ColdClientInstallation
    validateLive(directory: string): Promise<void>
  }): Promise<void>
  hasUnresolvedJournal(installRoot: string, appId: number): Promise<boolean>
  recover(
    installRoot: string,
    expectedAppId: number,
    validateLive: (directory: string) => Promise<void>,
  ): Promise<
    | { status: 'none' }
    | { status: 'recovered'; direction: 'rollback' | 'forward' }
    | { status: 'invalid'; message: string }
  >
}

interface ColdClientServiceOptions {
  platform?: NodeJS.Platform
  now?: () => number
  acquireLock?: (outputDirectory: string) => Promise<() => Promise<void>>
  reportCleanupError?: (error: Error) => void
}

export class ColdClientService {
  readonly #platform: NodeJS.Platform
  readonly #now: () => number
  readonly #acquireLock: (
    outputDirectory: string,
  ) => Promise<() => Promise<void>>
  readonly #reportCleanupError: (error: Error) => void

  constructor(
    private readonly database: ServiceDatabase,
    private readonly dependencies: ServiceDependencies,
    private readonly inspector: InspectorProvider,
    private readonly operations: OperationProvider,
    private readonly replacement: ReplacementProvider,
    options: ColdClientServiceOptions = {},
  ) {
    this.#platform = options.platform ?? process.platform
    this.#now = options.now ?? Date.now
    this.#acquireLock =
      options.acquireLock ??
      ((path) => acquireOutputLock(path, database.dataRoot))
    this.#reportCleanupError = options.reportCleanupError ?? (() => {})
  }

  async inspectSetup(appId: number): Promise<ColdClientSetupDraft> {
    const draft = await this.inspector.inspect(appId)
    const previous = this.database.getColdClientInstallation(appId)
    return previous ? applySavedConfiguration(draft, previous) : draft
  }

  configure(requestInput: ColdClientSetupRequest): Promise<ColdClientStatus> {
    this.assertSupported()
    const request = coldClientSetupRequestSchema.parse(requestInput)
    return this.operations.run('setup', request.appId, async (context) => {
      const initialLibrary = requireInstalledLibrary(
        this.database,
        request.appId,
      )
      const initialRoot = await realpath(initialLibrary.installPath)
      await this.buildAndReplace(request, initialRoot, context)
      return this.getStatus(request.appId)
    })
  }

  remove(appId: number): Promise<ColdClientStatus> {
    this.assertSupported()
    return this.operations.run('remove', appId, async (context) => {
      const previous = this.database.getColdClientInstallation(appId)
      if (!previous) return { status: 'not-configured' }
      const library = requireLibraryPath(this.database, appId)
      let installRoot: string
      try {
        installRoot = await realpath(library.installPath)
      } catch (error) {
        if (filesystemErrorCode(error) !== 'ENOENT') throw error
        if (
          !sameInstallation(
            this.database.getColdClientInstallation(appId),
            previous,
          )
        ) {
          throw new Error('ColdClient installation changed during removal')
        }
        context.beginReplacement()
        this.database.deleteColdClientInstallation(appId)
        this.database.clearUnusedInstallPath(appId)
        return { status: 'not-configured' }
      }
      const release = await this.#acquireLock(installRoot)
      try {
        if (
          !sameInstallation(
            this.database.getColdClientInstallation(appId),
            previous,
          )
        ) {
          throw new Error('ColdClient installation changed during removal')
        }
        const live = join(installRoot, '_ColdClient')
        const liveExists = await lstatOrNull(live)
        if (liveExists) {
          await assertSafeDirectory(live, 'ColdClient directory')
          await recoverSteamSettingsPublication(live)
        }
        context.beginReplacement()
        if (liveExists) await removeManagedInstallation(live, previous)
        this.database.deleteColdClientInstallation(appId)
        this.database.clearUnusedInstallPath(appId)
        return { status: 'not-configured' }
      } finally {
        await release()
      }
    })
  }

  updateCore(appId: number): Promise<ColdClientStatus> {
    this.assertSupported()
    return this.operations.run('update-core', appId, async (context) => {
      const previous = this.database.getColdClientInstallation(appId)
      if (!previous) throw new Error('ColdClient is not configured')
      const library = requireInstalledLibrary(this.database, appId)
      const installRoot = await realpath(library.installPath)
      const activeGbe = this.dependencies.activeArtifact('gbe')
      if (!activeGbe || activeGbe.assetId === previous.gbeAssetId) {
        throw new Error('No ColdClient core update is available')
      }
      const release = await this.#acquireLock(installRoot)
      let stagingDirectory: string | undefined
      try {
        const currentLibrary = requireInstalledLibrary(this.database, appId)
        if ((await realpath(currentLibrary.installPath)) !== installRoot) {
          throw new Error('The game install path changed during core update')
        }
        const current = this.database.getColdClientInstallation(appId)
        if (!sameInstallation(current, previous)) {
          throw new Error('ColdClient changed during core update')
        }
        if (
          this.dependencies.activeArtifact('gbe')?.assetId !== activeGbe.assetId
        ) {
          throw new Error(
            'The active GBE dependency changed during core update',
          )
        }
        const gbe = await this.dependencies.validateArtifactSnapshot(
          'gbe',
          activeGbe.assetId,
        )
        context.signal.throwIfAborted()
        stagingDirectory = join(
          installRoot,
          `.Kalamata-coldclient-core-staging-${randomUUID()}`,
        )
        const managedCoreFiles = await stageGbeCore(
          gbe.directory,
          stagingDirectory,
          previous.loaderArchitecture,
          false,
        )
        await assertCoreUpdateOwnership(
          join(installRoot, '_ColdClient'),
          previous.managedCoreFiles,
          managedCoreFiles,
        )
        const target: ColdClientInstallation = {
          ...previous,
          gbeAssetId: activeGbe.assetId,
          managedCoreFiles,
        }
        context.beginReplacement()
        await this.replacement.replaceCore({
          installRoot,
          stagingDirectory,
          previousInstallation: previous,
          targetInstallation: target,
          validateLive: async (live) => {
            context.setPhase('validating')
            await validateCoreUpdateLive(live, previous, target)
          },
        })
        stagingDirectory = undefined
      } finally {
        try {
          if (stagingDirectory) {
            await rm(stagingDirectory, { recursive: true, force: true })
          }
        } catch (error) {
          this.#reportCleanupError(asError(error))
        } finally {
          await release()
        }
      }
      return this.getStatus(appId)
    })
  }

  async getStatus(appId: number): Promise<ColdClientStatus> {
    if (this.#platform !== 'win32') {
      return { status: 'unsupported', reason: 'host-platform' }
    }
    const library = this.database.getLibraryEntry(appId)
    if (!library?.installPath) {
      return { status: 'unsupported', reason: 'not-installed' }
    }
    const installation = this.database.getColdClientInstallation(appId)
    if (!installation && this.database.getInstalls(appId).length === 0) {
      return { status: 'unsupported', reason: 'not-installed' }
    }
    if (!installation) return { status: 'not-configured' }
    try {
      if (
        await this.replacement.hasUnresolvedJournal(library.installPath, appId)
      ) {
        return {
          status: 'invalid',
          message: 'An interrupted ColdClient replacement requires repair.',
        }
      }
      await validateInstalledCore(
        join(library.installPath, '_ColdClient'),
        installation,
      )
      // A removed managed artifact must not mark an untouched game copy invalid.
      const installedGbe = this.dependencies.artifact(
        'gbe',
        installation.gbeAssetId,
      )
      const activeGbe = this.dependencies.activeArtifact('gbe')
      return {
        status: 'configured',
        coreUpdateAvailable:
          activeGbe !== null && activeGbe.assetId !== installation.gbeAssetId,
        installedGbeTag: installedGbe?.tag ?? null,
        availableGbeTag: activeGbe?.tag ?? null,
        lastConfiguredAt: installation.configuredAt,
      }
    } catch {
      return {
        status: 'invalid',
        message: 'The ColdClient installation is incomplete or unsafe.',
      }
    }
  }

  async recover(appId: number, installRoot: string) {
    return this.replacement.recover(installRoot, appId, async () => {
      const installation = this.database.getColdClientInstallation(appId)
      if (!installation) {
        throw new Error('Committed ColdClient installation record is missing')
      }
      await validateInstalledCore(
        join(installRoot, '_ColdClient'),
        installation,
      )
    })
  }

  async hasRecoveryJournal(installRoot: string) {
    return (
      this.#platform === 'win32' &&
      (await hasColdClientRecoveryJournal(installRoot, this.database.dataRoot))
    )
  }

  private assertSupported(): void {
    if (this.#platform !== 'win32') {
      throw new Error('ColdClient is available only on Windows')
    }
  }

  private async buildAndReplace(
    request: ColdClientSetupRequest,
    initialRoot: string,
    context: ColdClientOperationContext,
  ): Promise<void> {
    const release = await this.#acquireLock(initialRoot)
    let stagingDirectory: string | undefined
    try {
      const currentLibrary = requireInstalledLibrary(
        this.database,
        request.appId,
      )
      const installRoot = await realpath(currentLibrary.installPath)
      if (installRoot !== initialRoot) {
        throw new Error('The game install path changed during setup')
      }
      const lockedDraft = await this.inspectSetup(request.appId)
      validateReviewedRequest(request, lockedDraft)
      const gbe = await this.dependencies.validateArtifactSnapshot(
        'gbe',
        request.gbeAssetId,
      )
      context.signal.throwIfAborted()

      const previousInstallation = this.database.getColdClientInstallation(
        request.appId,
      )
      stagingDirectory = join(
        installRoot,
        `.Kalamata-coldclient-staging-${randomUUID()}`,
      )
      const managedCoreFiles = await stageGbeCore(
        gbe.directory,
        stagingDirectory,
        request.loaderArchitecture,
        true,
      )
      await preserveUnmanagedFiles(
        join(installRoot, '_ColdClient'),
        stagingDirectory,
        previousInstallation,
        managedCoreFiles,
        request,
      )
      await writeLoaderConfiguration(
        installRoot,
        stagingDirectory,
        request,
        context.signal,
      )
      const targetInstallation = createColdClientInstallation(
        request,
        managedCoreFiles,
        this.#now(),
      )
      await validateInstalledCore(stagingDirectory, targetInstallation)
      await validateReviewedLoader(stagingDirectory, request)
      context.beginReplacement()
      await this.replacement.replaceSetup({
        installRoot,
        stagingDirectory,
        previousInstallation,
        targetInstallation,
        validateLive: async (live) => {
          context.setPhase('validating')
          await validateInstalledCore(live, targetInstallation)
          await validateReviewedLoader(live, request)
        },
      })
      stagingDirectory = undefined
    } finally {
      try {
        if (stagingDirectory) {
          await rm(stagingDirectory, { recursive: true, force: true })
        }
      } catch (error) {
        this.#reportCleanupError(asError(error))
      } finally {
        await release()
      }
    }
  }
}

async function writeLoaderConfiguration(
  installRoot: string,
  stagingDirectory: string,
  request: ColdClientSetupRequest,
  signal: AbortSignal,
): Promise<void> {
  if (request.steamApiRelativePath) {
    await assertSafeRelativeFile(installRoot, request.steamApiRelativePath)
    const settings = join(stagingDirectory, 'steam_settings')
    if (await lstatOrNull(settings))
      await assertSafeDirectory(settings, 'Steam settings directory')
    await generateSteamInterfaces(
      join(installRoot, ...request.steamApiRelativePath.split('/')),
      join(settings, 'steam_interfaces.txt'),
      signal,
    )
  }
  await updateColdClientLoaderIni(join(stagingDirectory, loaderIniFile), {
    executableRelativePath: request.executableRelativePath,
    appId: request.appId,
    launchArguments: request.launchArguments,
  })
}

function createColdClientInstallation(
  request: ColdClientSetupRequest,
  managedCoreFiles: string[],
  configuredAt: number,
): ColdClientInstallation {
  return {
    appId: request.appId,
    loaderArchitecture: request.loaderArchitecture,
    executableRelativePath: request.executableRelativePath,
    steamApiRelativePath: request.steamApiRelativePath,
    launchArguments: request.launchArguments,
    launchArgumentSource: request.launchArgumentSource,
    gbeAssetId: request.gbeAssetId,
    managedCoreFiles,
    configuredAt,
  }
}

async function preserveUnmanagedFiles(
  live: string,
  staging: string,
  previous: ColdClientInstallation | null,
  managedCoreFiles: string[],
  request: ColdClientSetupRequest,
): Promise<void> {
  if (!(await lstatOrNull(live))) return
  await assertSafeDirectory(live, 'ColdClient directory')
  // A prior interrupted Steam-settings publication may have moved the folder aside.
  await recoverSteamSettingsPublication(live)
  const replaced = new Set(
    [
      ...managedCoreFiles,
      ...(previous?.managedCoreFiles ?? []),
      ...Object.values(loaderExecutables),
      loaderIniFile,
      ...(previous?.steamApiRelativePath || request.steamApiRelativePath
        ? ['steam_settings/steam_interfaces.txt']
        : []),
    ].map((path) => path.toLowerCase()),
  )
  const extraDlls = join(live, 'extra_dlls')
  if (await lstatOrNull(extraDlls))
    await assertSafeDirectory(extraDlls, 'ColdClient extra DLL directory')
  await cp(live, staging, {
    recursive: true,
    verbatimSymlinks: true,
    force: false,
    filter: (path) =>
      !replaced.has(relative(live, path).split(sep).join('/').toLowerCase()),
  })
}

async function removeManagedInstallation(
  live: string,
  installation: ColdClientInstallation,
): Promise<void> {
  const paths = [loaderIniFile, ...installation.managedCoreFiles]
  if (installation.steamApiRelativePath)
    paths.push('steam_settings/steam_interfaces.txt')
  await assertCoreUpdateOwnership(live, paths, [])
  const directories = new Set<string>()
  for (const path of paths) {
    const segments = path.split('/')
    await rm(join(live, ...segments), { force: true })
    for (let depth = segments.length - 1; depth > 0; depth--) {
      directories.add(join(live, ...segments.slice(0, depth)))
    }
  }
  for (const directory of [...directories].sort(
    (a, b) => b.length - a.length,
  )) {
    await removeEmptyDirectory(directory)
  }
  await removeEmptyDirectory(live)
}

async function removeEmptyDirectory(path: string): Promise<void> {
  try {
    await rmdir(path)
  } catch (error) {
    const code = filesystemErrorCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error
  }
}

function requireInstalledLibrary(database: ServiceDatabase, appId: number) {
  const library = database.getLibraryEntry(appId)
  if (!library?.installPath || database.getInstalls(appId).length === 0) {
    throw new Error('ColdClient setup requires an installed game')
  }
  return { installPath: library.installPath }
}

function requireLibraryPath(database: ServiceDatabase, appId: number) {
  const library = database.getLibraryEntry(appId)
  if (!library?.installPath) {
    throw new Error('ColdClient removal requires the original install path')
  }
  return { installPath: library.installPath }
}

function validateReviewedRequest(
  request: ColdClientSetupRequest,
  draft: ColdClientSetupDraft,
): void {
  if (request.gbeAssetId !== draft.gbe.assetId) {
    throw new Error('ColdClient dependencies changed after setup review')
  }
  if (!draft.executableCandidates.includes(request.executableRelativePath)) {
    throw new Error('The reviewed game executable is no longer available')
  }
  if (
    request.steamApiRelativePath === null
      ? draft.steamApiCandidates.length > 0
      : !draft.steamApiCandidates.includes(request.steamApiRelativePath)
  ) {
    throw new Error('The reviewed Steam API DLL is no longer available')
  }
  if (
    request.launchArgumentSource !== null &&
    !draft.launchOptions.some(({ key }) => key === request.launchArgumentSource)
  ) {
    throw new Error('The reviewed Steam launch entry is no longer available')
  }
}

async function stageGbeCore(
  gbeDirectory: string,
  destination: string,
  architecture: ColdClientLoaderArchitecture,
  includeLoaderIni: boolean,
): Promise<string[]> {
  const source = join(gbeDirectory, gbeCoreDirectory)
  const managedCoreFiles = gbeManagedCoreFiles(architecture)
  const files = includeLoaderIni
    ? [...managedCoreFiles, loaderIniFile]
    : managedCoreFiles
  await mkdir(destination)
  await mkdir(join(destination, 'extra_dlls'))
  // Finish each copy before continuing so failure cleanup never races a pending write.
  for (const path of files) {
    await cp(join(source, path), join(destination, path), {
      errorOnExist: true,
      force: false,
    })
    await assertSafeRelativeFile(destination, path)
  }
  return managedCoreFiles
}

async function validateReviewedLoader(
  root: string,
  request: ColdClientSetupRequest,
): Promise<void> {
  const ini = await readColdClientLoaderIniValues(join(root, loaderIniFile))
  const expectedExecutable = `..\\${request.executableRelativePath.replaceAll('/', '\\')}`
  if (
    ini.Exe !== expectedExecutable ||
    ini.ExeCommandLine !== request.launchArguments ||
    ini.AppId !== String(request.appId) ||
    ini.DllsToInjectFolder !== 'extra_dlls'
  ) {
    throw new Error('ColdClient loader INI does not match the reviewed setup')
  }
}

async function validateInstalledCore(
  root: string,
  installation: ColdClientInstallation,
): Promise<void> {
  await assertSafeDirectory(root, 'ColdClient directory')
  await assertSafeRelativeFile(root, loaderIniFile)
  if (installation.steamApiRelativePath) {
    await assertSafeRelativeFile(root, 'steam_settings/steam_interfaces.txt')
  }
  for (const path of installation.managedCoreFiles) {
    await assertSafeRelativeFile(root, path)
  }
}

async function validateCoreUpdateLive(
  root: string,
  previous: ColdClientInstallation,
  target: ColdClientInstallation,
): Promise<void> {
  await validateInstalledCore(root, target)
  const targetKeys = new Set(
    target.managedCoreFiles.map((path) => path.toLowerCase()),
  )
  for (const path of previous.managedCoreFiles) {
    if (targetKeys.has(path.toLowerCase())) continue
    if (await lstatOrNull(join(root, ...path.split('/')))) {
      throw new Error(`Removed ColdClient core file remains: ${path}`)
    }
  }
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return null
    throw error
  }
}

function applySavedConfiguration(
  draft: ColdClientSetupDraft,
  installation: ColdClientInstallation,
): ColdClientSetupDraft {
  const selectedExecutable = draft.executableCandidates.includes(
    installation.executableRelativePath,
  )
    ? installation.executableRelativePath
    : null
  const selectedSteamApi =
    installation.steamApiRelativePath === null
      ? null
      : draft.steamApiCandidates.includes(installation.steamApiRelativePath)
        ? installation.steamApiRelativePath
        : null
  const warnings: ColdClientSetupWarning[] = draft.warnings.filter(
    (warning) =>
      warning !== 'multiple-shipping-executables' &&
      warning !== 'executable-choice-required' &&
      warning !== 'steam-api-choice-required' &&
      warning !== 'existing-cold-client-will-be-replaced',
  )
  if (!selectedExecutable) warnings.push('executable-choice-required')
  if (draft.steamApiCandidates.length > 0 && !selectedSteamApi) {
    warnings.push('steam-api-choice-required')
  }
  const launchSource = draft.launchOptions.some(
    ({ key }) => key === installation.launchArgumentSource,
  )
    ? installation.launchArgumentSource
    : null
  return {
    ...draft,
    selectedExecutableRelativePath: selectedExecutable,
    selectedSteamApiRelativePath: selectedSteamApi,
    loaderArchitecture: selectedSteamApi
      ? selectedSteamApi.toLowerCase().endsWith('steam_api.dll')
        ? 'x86'
        : 'x64'
      : installation.loaderArchitecture,
    launchArguments: installation.launchArguments,
    launchArgumentSource: launchSource,
    warnings,
  }
}

function sameInstallation(
  left: ColdClientInstallation | null,
  right: ColdClientInstallation | null,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}
