import { z } from 'zod'
import {
  appSettingsSchema,
  manifestIdSchema,
  steamIdSchema,
  uniqueSteamIdsSchema,
} from './schemas.ts'
import { AVAILABLE_UPDATE_BATCH_SIZE } from './available-updates.ts'
import { downloadHistorySchema } from './download-history.ts'
import {
  goldbergIniEditSchema,
  goldbergIniFileSchema,
  goldbergIniPathSchema,
} from './goldberg.ts'
import { steamStatsSignInSchema } from './steam-stats.ts'
import {
  buildHistorySchema,
  historicalDepotsSchema,
  publicBuildSnapshotSchema,
} from './build-history.ts'
import {
  coldClientDependencyIds,
  coldClientDependencyIdSchema,
  coldClientDetectionSourceSchema,
  coldClientLoaderArchitectureSchema,
  coldClientOperationKinds,
  coldClientOperationPhases,
  coldClientRelativePathSchema,
  coldClientSetupRequestSchema,
  coldClientSetupWarningSchema,
} from './cold-client.ts'

const strict = z.strictObject
const emptySchema = strict({})
const externalUrlSchema = z
  .url()
  .refine(
    (value) => ['http:', 'https:'].includes(new URL(value).protocol),
    'Only HTTP and HTTPS URLs can be opened externally',
  )
const idRequestSchema = strict({ appId: steamIdSchema })
const dependencyAssetIdSchema = z.number().int().positive().safe()
export const applicationUpdateStatusSchema = strict({
  currentVersion: z.string().min(1),
  availableVersion: z.string().min(1).nullable(),
  checking: z.boolean(),
  ready: z.boolean(),
  error: z.string().nullable(),
})
const coldClientDependencyItemStatusSchema = strict({
  dependencyId: coldClientDependencyIdSchema,
  status: z.enum(['current', 'update-available', 'missing', 'check-failed']),
  currentAssetId: dependencyAssetIdSchema.nullable(),
  currentTag: z.string().nullable(),
  availableAssetId: dependencyAssetIdSchema.nullable(),
  availableTag: z.string().nullable(),
  error: z.string().nullable(),
})
export const coldClientDependencyStatusSchema = strict({
  supported: z.boolean(),
  dependencies: z
    .array(coldClientDependencyItemStatusSchema)
    .refine(
      (items) =>
        new Set(items.map(({ dependencyId }) => dependencyId)).size ===
        items.length,
      'Dependency statuses must be unique',
    ),
  lastCheckedAt: z.number().int().nonnegative().safe().nullable(),
}).refine(
  ({ supported, dependencies }) =>
    dependencies.length === (supported ? coldClientDependencyIds.length : 0),
  {
    path: ['dependencies'],
    message: 'Unexpected number of dependency statuses',
  },
)
const coldClientLaunchOptionSchema = strict({
  key: z.string().regex(/^\d+$/u),
  executable: coldClientRelativePathSchema,
  matchedExecutableRelativePath: coldClientRelativePathSchema.nullable(),
  arguments: z.string(),
  description: z.string().nullable(),
})
const coldClientSetupDependencySchema = strict({
  assetId: dependencyAssetIdSchema,
  tag: z.string().min(1),
})
const coldClientSetupDraftSchema = strict({
  appId: steamIdSchema,
  targetRelativePath: z.literal('_ColdClient'),
  executableCandidates: z.array(coldClientRelativePathSchema).min(1),
  executableArchitectures: z.record(
    coldClientRelativePathSchema,
    coldClientLoaderArchitectureSchema.nullable(),
  ),
  selectedExecutableRelativePath: coldClientRelativePathSchema.nullable(),
  executableDetectionSource: coldClientDetectionSourceSchema,
  steamApiCandidates: z.array(coldClientRelativePathSchema),
  selectedSteamApiRelativePath: coldClientRelativePathSchema.nullable(),
  steamApiDetectionSource: coldClientDetectionSourceSchema,
  loaderArchitecture: coldClientLoaderArchitectureSchema,
  launchOptions: z.array(coldClientLaunchOptionSchema),
  launchArguments: z.string(),
  launchArgumentSource: z.string().regex(/^\d+$/u).nullable(),
  warnings: z.array(coldClientSetupWarningSchema),
  existingColdClient: z.boolean(),
  gbe: coldClientSetupDependencySchema,
}).superRefine((draft, ctx) => {
  if (
    draft.selectedExecutableRelativePath !== null &&
    !draft.executableCandidates.includes(draft.selectedExecutableRelativePath)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Selected executable must be a candidate',
      path: ['selectedExecutableRelativePath'],
    })
  }
  if (
    draft.executableCandidates.some(
      (candidate) => !(candidate in draft.executableArchitectures),
    ) ||
    Object.keys(draft.executableArchitectures).some(
      (candidate) => !draft.executableCandidates.includes(candidate),
    )
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Executable architectures must match the candidates',
      path: ['executableArchitectures'],
    })
  }
  if (
    draft.selectedSteamApiRelativePath !== null &&
    !draft.steamApiCandidates.includes(draft.selectedSteamApiRelativePath)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Selected Steam API DLL must be a candidate',
      path: ['selectedSteamApiRelativePath'],
    })
  }
  if (
    draft.launchArgumentSource !== null &&
    !draft.launchOptions.some(({ key }) => key === draft.launchArgumentSource)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Launch argument source must be an available launch entry',
      path: ['launchArgumentSource'],
    })
  }
  if (
    new Set(draft.warnings).size !== draft.warnings.length ||
    new Set(draft.executableCandidates.map((path) => path.toLowerCase()))
      .size !== draft.executableCandidates.length ||
    new Set(draft.steamApiCandidates.map((path) => path.toLowerCase())).size !==
      draft.steamApiCandidates.length
  ) {
    ctx.addIssue({ code: 'custom', message: 'Draft values must be unique' })
  }
})
export const coldClientOperationSnapshotSchema = z.discriminatedUnion(
  'status',
  [
    strict({ status: z.literal('idle') }),
    strict({
      status: z.literal('active'),
      appId: steamIdSchema,
      kind: z.enum(coldClientOperationKinds),
      phase: z.enum(coldClientOperationPhases),
      cancellable: z.boolean(),
    }),
  ],
)
const coldClientStatusSchema = z.discriminatedUnion('status', [
  strict({
    status: z.literal('unsupported'),
    reason: z.enum(['host-platform', 'not-installed']),
  }),
  strict({ status: z.literal('not-configured') }),
  strict({
    status: z.literal('configured'),
    coreUpdateAvailable: z.boolean(),
    installedGbeTag: z.string().min(1).nullable(),
    availableGbeTag: z.string().min(1).nullable(),
    lastConfiguredAt: z.number().int().nonnegative().safe(),
  }),
  strict({ status: z.literal('invalid'), message: z.string().min(1) }),
])
const manifestTargetSchema = strict({
  depotId: steamIdSchema,
  manifestId: manifestIdSchema,
})
const depotTargetsFields = {
  manifestTargets: z.array(manifestTargetSchema).optional(),
  historicalDepots: historicalDepotsSchema.optional(),
  historicalBuildId: manifestIdSchema.optional(),
}
const operationRequestFields = {
  appId: steamIdSchema,
  desiredDepotIds: uniqueSteamIdsSchema,
  ...depotTargetsFields,
}
const operationKindSchema = z.enum(['download', 'reconcile', 'repair'])
const operationPhaseSchema = z.enum([
  'planning',
  'staging',
  'downloading',
  'verifying',
  'preparing-files',
  'committing',
  'reconciling',
])
const operationErrorKindSchema = z.enum([
  'planning',
  'historical-target',
  'unavailable-resource',
  'insufficient-space',
  'steam',
  'unavailable-content',
  'transfer-exhausted',
  'integrity',
  'filesystem',
  'cancellation',
  'recovery',
  'persistence',
])
const activeOperationFields = {
  operationId: z.string(),
  kind: operationKindSchema,
  phase: operationPhaseSchema,
  appId: steamIdSchema,
  installPath: z.string(),
  desiredDepotIds: z.array(steamIdSchema),
  operationBytesCompleted: manifestIdSchema,
  operationBytesTotal: manifestIdSchema,
  reusedLocalBytes: manifestIdSchema,
  networkBytes: manifestIdSchema,
  estimatedDownloadBytes: manifestIdSchema.nullable(),
  activeServerUrls: z.array(z.url()).optional(),
}
const activeOperationStateSchema = strict({
  status: z.literal('active'),
  ...activeOperationFields,
})
const operationErrorSchema = strict({
  kind: operationErrorKindSchema,
  message: z.string(),
})
const downloadIssueSchema = z.discriminatedUnion('status', [
  strict({
    status: z.literal('failed'),
    kind: operationKindSchema,
    appId: steamIdSchema,
    installPath: z.string(),
    desiredDepotIds: z.array(steamIdSchema),
    error: operationErrorSchema,
  }),
  strict({
    status: z.literal('repair-required'),
    appId: steamIdSchema,
    installPath: z.string(),
    error: strict({ kind: z.literal('recovery'), message: z.string() }),
  }),
])
export const operationStateSchema = z.discriminatedUnion('status', [
  strict({ status: z.literal('idle') }),
  activeOperationStateSchema,
  strict({ status: z.literal('paused'), ...activeOperationFields }),
  strict({
    status: z.literal('resumable'),
    ...activeOperationFields,
    error: operationErrorSchema,
  }),
  strict({
    status: z.literal('completed'),
    kind: operationKindSchema,
    appId: steamIdSchema,
    installPath: z.string(),
    desiredDepotIds: z.array(steamIdSchema),
    installedBytes: manifestIdSchema,
    reusedLocalBytes: manifestIdSchema,
    networkBytes: manifestIdSchema,
    estimatedDownloadBytes: manifestIdSchema,
  }),
  strict({
    status: z.literal('cancelled'),
    kind: operationKindSchema,
    appId: steamIdSchema,
    installPath: z.string(),
    desiredDepotIds: z.array(steamIdSchema),
    error: strict({ kind: z.literal('cancellation'), message: z.string() }),
  }),
  ...downloadIssueSchema.options,
])
const pendingDownloadSchema = strict({
  id: z.string().min(1),
  appId: steamIdSchema,
  kind: operationKindSchema,
  installPath: z.string().min(1),
  desiredDepotIds: uniqueSteamIdsSchema,
  createdAt: z.number().int().nonnegative(),
  error: z.string().optional(),
})
export const downloadQueueSnapshotSchema = strict({
  operation: operationStateSchema,
  pending: z.array(pendingDownloadSchema),
  repairRequiredAppIds: uniqueSteamIdsSchema,
  issues: z.array(downloadIssueSchema),
})
export const backgroundDownloadsSnapshotSchema = strict({
  jobs: z.array(
    strict({
      id: z.string().uuid(),
      key: z.string().min(1),
      kind: z.enum([
        'application-update',
        'dependency',
        'manifest',
        'depot-keys',
        'cold-client',
        'steam-settings',
      ]),
      title: z.string(),
      appId: steamIdSchema.nullable(),
      depotId: steamIdSchema.nullable(),
      itemCount: z.number().int().positive().optional(),
      manifestProgress: strict({
        finishedCount: z.number().int().nonnegative(),
        currentIndex: z.number().int().positive().nullable(),
        currentDepotId: steamIdSchema.nullable(),
        transferredBytes: z.number().nonnegative(),
        totalBytes: z.number().nonnegative().nullable(),
      }).optional(),
      status: z.enum(['queued', 'active', 'completed', 'failed']),
      phase: z.string(),
      source: z.string().nullable(),
      transferredBytes: z.number().nonnegative(),
      totalBytes: z.number().nonnegative().nullable(),
      error: z.string().nullable(),
      finishedAt: z.number().int().nonnegative().nullable(),
    }),
  ),
})
const summaryFields = {
  appId: steamIdSchema,
  name: z.string(),
  developers: z.array(z.string()),
  publishers: z.array(z.string()),
  releaseDate: z.number().int().nullable(),
  iconUrls: z.array(z.string()),
  artworkUrl: z.string().nullable(),
}
const depotBaseFields = {
  depotId: steamIdSchema,
  metadataSource: z.enum(['public', 'installed']).optional(),
  metadataAppId: steamIdSchema.optional(),
  shared: z.boolean().optional(),
  mountIndex: z.number().int().nonnegative(),
  ownerAppId: steamIdSchema,
  ownerAppName: z.string().nullable(),
  platform: z.string().nullable(),
  language: z.string().nullable(),
  manifestId: manifestIdSchema.nullable(),
  installedManifestId: manifestIdSchema.nullable().optional(),
  pinned: z.boolean().optional(),
  sizeBytes: manifestIdSchema.nullable(),
  downloadBytes: manifestIdSchema.nullable(),
}
const appDepotSchema = z.discriminatedUnion('eligible', [
  strict({
    ...depotBaseFields,
    eligible: z.literal(true),
    group: z.enum(['Base Game', 'DLC']),
    manifestStatus: z.enum(['ready', 'missing', 'outdated', 'invalid']),
    keyStatus: z.enum(['present', 'missing', 'invalid']),
    installStatus: z.enum(['not-installed', 'current', 'outdated']),
    selectable: z.boolean(),
  }),
  strict({
    ...depotBaseFields,
    eligible: z.literal(false),
    group: z.enum([
      'Unknown',
      'Steamworks Common Redistributables',
      'Unused',
      'Unavailable',
    ]),
    manifestStatus: z.null(),
    keyStatus: z.null(),
    installStatus: z.null(),
    selectable: z.literal(false),
  }),
])
const appSummarySchema = strict(summaryFields)
const appDetailsSchema = strict({
  ...summaryFields,
  inLibrary: z.boolean(),
  installPath: z.string().nullable(),
  installPathMissing: z.literal(true).optional(),
  installedDepotIds: z.array(steamIdSchema),
  depots: z.array(appDepotSchema),
  currentPublicBuild: publicBuildSnapshotSchema.nullable().optional(),
})
export const availableUpdateResultSchema = z.discriminatedUnion('status', [
  strict({
    status: z.literal('current'),
    appId: steamIdSchema,
    checkedAt: z.number().int().nonnegative(),
  }),
  strict({
    status: z.literal('available'),
    candidate: strict({
      app: appSummarySchema,
      installedDepotIds: uniqueSteamIdsSchema,
      outdatedDepots: z.array(
        strict({
          depotId: steamIdSchema,
          ownerAppId: steamIdSchema,
          installedManifestId: manifestIdSchema,
          targetManifestId: manifestIdSchema,
          sizeBytes: manifestIdSchema.nullable(),
          downloadBytes: manifestIdSchema.nullable(),
        }),
      ),
      totalDownloadBytes: manifestIdSchema.nullable(),
    }),
    checkedAt: z.number().int().nonnegative(),
  }),
  strict({
    status: z.literal('error'),
    appId: steamIdSchema,
    message: z.string(),
    checkedAt: z.number().int().nonnegative(),
  }),
])
const libraryEntrySchema = strict({
  appId: steamIdSchema,
  installPath: z.string().nullable(),
  hasInstalledDepots: z.boolean(),
  createdAt: z.number().int(),
})
const acceptedResultSchema = strict({ accepted: z.literal(true) })
export const hubcapUsageSchema = strict({
  dailyUsage: z.number().int().nonnegative(),
  dailyLimit: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  canMakeRequests: z.boolean(),
}).refine(
  (usage) =>
    usage.remaining === Math.max(0, usage.dailyLimit - usage.dailyUsage),
  {
    message: 'remaining must match daily limit minus usage',
    path: ['remaining'],
  },
)
const hubcapUsageResultSchema = z.discriminatedUnion('status', [
  strict({ status: z.literal('available'), usage: hubcapUsageSchema }),
  strict({ status: z.literal('missing-key') }),
  strict({ status: z.literal('invalid-key') }),
  strict({ status: z.literal('stats-unavailable') }),
])
const hubcapDepotKeyOutcomeSchema = z.discriminatedUnion('status', [
  strict({ status: z.literal('approval-required'), usage: hubcapUsageSchema }),
  strict({
    status: z.literal('fetched'),
    usage: hubcapUsageSchema,
    acquiredDepotIds: z.array(steamIdSchema),
  }),
  strict({ status: z.literal('missing-key') }),
  strict({ status: z.literal('invalid-key') }),
  strict({ status: z.literal('quota-exhausted'), usage: hubcapUsageSchema }),
  strict({ status: z.literal('stats-unavailable') }),
])
const hubcapManifestOutcomeSchema = z.discriminatedUnion('status', [
  strict({ status: z.literal('approval-required'), usage: hubcapUsageSchema }),
  strict({ status: z.literal('fetched'), usage: hubcapUsageSchema }),
  strict({ status: z.literal('missing-key') }),
  strict({ status: z.literal('invalid-key') }),
  strict({ status: z.literal('quota-exhausted'), usage: hubcapUsageSchema }),
  strict({ status: z.literal('stats-unavailable') }),
])
const acquiredManifestSchema = strict({
  depotId: steamIdSchema,
  manifestId: manifestIdSchema,
  relativePath: z.string(),
})

const rpcRequestSchemas = {
  getBuildHistory: idRequestSchema,
  refreshBuildHistory: idRequestSchema,
  importBuildHistory: idRequestSchema,
  importBuildHistoryFromSteamDb: idRequestSchema,
  searchApps: strict({ term: z.string().trim().min(1) }),
  getAppSummary: idRequestSchema,
  getAppDetails: idRequestSchema,
  getAppDetailsBatch: strict({
    appIds: uniqueSteamIdsSchema.min(1).max(AVAILABLE_UPDATE_BATCH_SIZE),
  }),
  checkAvailableUpdate: idRequestSchema,
  checkAvailableUpdates: strict({
    appIds: uniqueSteamIdsSchema.min(1).max(AVAILABLE_UPDATE_BATCH_SIZE),
  }),
  openInstallDirectory: idRequestSchema,
  getLibrary: emptySchema,
  getSettings: emptySchema,
  updateSettings: appSettingsSchema,
  checkApplicationUpdate: emptySchema,
  refreshApplicationUpdate: emptySchema,
  installApplicationUpdate: emptySchema,
  getHubcapUsage: emptySchema,
  openUserDataFolder: emptySchema,
  openExternalUrl: strict({ url: externalUrlSchema }),
  getSteamStatsSignIn: emptySchema,
  startSteamStatsSignIn: strict({
    accountName: z.string().trim().min(1),
    password: z.string().min(1),
  }),
  submitSteamStatsGuardCode: strict({
    code: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]+$/iu)
      .transform((code) => code.toUpperCase()),
  }),
  cancelSteamStatsSignIn: emptySchema,
  signOutSteamStats: emptySchema,
  generateSteamSettings: idRequestSchema,
  refreshGoldberg: idRequestSchema,
  getGoldbergIni: idRequestSchema,
  saveGoldbergIni: strict({
    appId: steamIdSchema,
    path: goldbergIniPathSchema,
    revision: z.hash('sha256'),
    edits: z.array(goldbergIniEditSchema).min(1),
  }),
  getColdClientDependencies: emptySchema,
  checkColdClientDependencyUpdates: emptySchema,
  removeColdClientDependency: strict({
    dependencyId: coldClientDependencyIdSchema,
  }),
  updateColdClientDependencies: strict({
    dependencyIds: z
      .array(coldClientDependencyIdSchema)
      .min(1)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        'Dependencies must be unique',
      ),
  }),
  inspectColdClientSetup: idRequestSchema,
  getColdClientStatus: idRequestSchema,
  configureColdClient: coldClientSetupRequestSchema,
  updateColdClientCore: idRequestSchema,
  removeColdClient: idRequestSchema,
  getColdClientOperation: emptySchema,
  cancelColdClientOperation: idRequestSchema,
  addLibraryEntry: idRequestSchema,
  removeLibraryEntry: idRequestSchema,
  setDepotPinned: strict({
    appId: steamIdSchema,
    depotId: steamIdSchema,
    pinned: z.boolean(),
  }),
  getInstallDirectory: idRequestSchema,
  selectInstallDirectory: idRequestSchema,
  forgetMissingInstallation: strict({
    appId: steamIdSchema,
    installPath: z.string().min(1),
  }),
  startDownload: strict({
    appId: steamIdSchema,
    installPath: z.string(),
    depotIds: uniqueSteamIdsSchema.min(1),
    ...depotTargetsFields,
  }),
  queueDepotUpdate: strict({
    ...operationRequestFields,
    priority: z.boolean().optional(),
  }),
  previewApplicationOperation: strict({
    ...operationRequestFields,
  }),
  repairApplication: idRequestSchema,
  acquireManifest: strict({
    appId: steamIdSchema,
    parentAppId: steamIdSchema.optional(),
    depotId: steamIdSchema,
    manifestId: manifestIdSchema,
    approveLowQuotaHubcap: z.boolean().optional(),
  }),
  acquireDepotKeys: strict({
    appId: steamIdSchema,
    depotIds: uniqueSteamIdsSchema,
    approveLowQuotaHubcap: z.boolean().optional(),
    automatic: z.boolean().optional(),
  }),
  cancelOperation: emptySchema,
  pauseOperation: emptySchema,
  resumeOperation: emptySchema,
  getDownloadQueue: emptySchema,
  getBackgroundDownloads: emptySchema,
  getDownloadHistory: emptySchema,
  clearDownloadHistory: emptySchema,
  dismissDownloadHistory: strict({ id: z.string().min(1) }),
  retryBackgroundDownload: strict({ id: z.string().uuid() }),
  dismissBackgroundDownload: strict({ id: z.string().uuid() }),
  removeQueuedOperation: strict({ id: z.string().min(1) }),
  prioritizeQueuedOperation: strict({ id: z.string().min(1) }),
}

export const rpcResponseSchemas = {
  getBuildHistory: buildHistorySchema,
  refreshBuildHistory: buildHistorySchema,
  importBuildHistory: buildHistorySchema.nullable(),
  importBuildHistoryFromSteamDb: buildHistorySchema.nullable(),
  searchApps: z.array(
    strict({
      appId: steamIdSchema,
      name: z.string().min(1),
      thumbnailUrl: z.url({ protocol: /^https$/u }).nullable(),
    }),
  ),
  getAppSummary: appSummarySchema,
  getAppDetails: appDetailsSchema,
  getAppDetailsBatch: z.array(appDetailsSchema),
  checkAvailableUpdate: availableUpdateResultSchema,
  checkAvailableUpdates: z.array(availableUpdateResultSchema),
  openInstallDirectory: z.void(),
  getLibrary: z.array(libraryEntrySchema),
  getSettings: appSettingsSchema,
  updateSettings: appSettingsSchema,
  checkApplicationUpdate: applicationUpdateStatusSchema,
  refreshApplicationUpdate: applicationUpdateStatusSchema,
  installApplicationUpdate: z.void(),
  getHubcapUsage: hubcapUsageResultSchema,
  openUserDataFolder: z.void(),
  openExternalUrl: z.void(),
  getSteamStatsSignIn: steamStatsSignInSchema,
  startSteamStatsSignIn: z.void(),
  submitSteamStatsGuardCode: z.void(),
  cancelSteamStatsSignIn: z.void(),
  signOutSteamStats: z.void(),
  generateSteamSettings: strict({
    steamSettingsDirectory: z.string(),
    stats: z.enum(['generated', 'retained', 'unavailable']),
    warnings: z.array(z.string()),
  }),
  refreshGoldberg: z.void(),
  getGoldbergIni: z.array(goldbergIniFileSchema),
  saveGoldbergIni: goldbergIniFileSchema,
  getColdClientDependencies: coldClientDependencyStatusSchema,
  checkColdClientDependencyUpdates: coldClientDependencyStatusSchema,
  removeColdClientDependency: coldClientDependencyStatusSchema,
  updateColdClientDependencies: coldClientDependencyStatusSchema,
  inspectColdClientSetup: coldClientSetupDraftSchema,
  getColdClientStatus: coldClientStatusSchema,
  configureColdClient: coldClientStatusSchema,
  updateColdClientCore: coldClientStatusSchema,
  removeColdClient: coldClientStatusSchema,
  getColdClientOperation: coldClientOperationSnapshotSchema,
  cancelColdClientOperation: z.discriminatedUnion('accepted', [
    acceptedResultSchema,
    strict({
      accepted: z.literal(false),
      reason: z.enum(['no-active-operation', 'replacement-in-progress']),
    }),
  ]),
  addLibraryEntry: libraryEntrySchema,
  removeLibraryEntry: z.void(),
  setDepotPinned: z.void(),
  getInstallDirectory: z.string().nullable(),
  selectInstallDirectory: z.string().nullable(),
  forgetMissingInstallation: z.void(),
  startDownload: downloadQueueSnapshotSchema,
  queueDepotUpdate: downloadQueueSnapshotSchema,
  previewApplicationOperation: strict({
    build: strict({
      currentId: manifestIdSchema.nullable(),
      targetId: manifestIdSchema.nullable(),
    }).optional(),
    overlaps: z.array(
      strict({
        depotId: steamIdSchema,
        overriddenByDepotIds: z.array(steamIdSchema),
        complete: z.boolean(),
      }),
    ),
    depots: z.array(
      strict({
        depotId: steamIdSchema,
        action: z.enum(['install', 'remove', 'update']),
        currentManifestId: manifestIdSchema.nullable(),
        targetManifestId: manifestIdSchema.nullable(),
        currentSizeBytes: manifestIdSchema,
        targetSizeBytes: manifestIdSchema,
        targetDownloadBytes: manifestIdSchema,
      }),
    ),
    counts: strict({
      install: z.number().int(),
      remove: z.number().int(),
      update: z.number().int(),
    }),
    fileCounts: strict({
      added: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
      changed: z.number().int().nonnegative(),
    }),
    logicalSizeDeltaBytes: z.string().regex(/^-?\d+$/u),
    estimatedDownloadBytes: manifestIdSchema,
    networkPayloadUpperBoundBytes: manifestIdSchema.nullable(),
    estimatedStagingBytes: manifestIdSchema,
    stagingLogicalUpperBoundBytes: manifestIdSchema,
  }),
  repairApplication: downloadQueueSnapshotSchema,
  acquireManifest: strict({
    manifest: acquiredManifestSchema.nullable(),
    hubcap: hubcapManifestOutcomeSchema.optional(),
  }),
  acquireDepotKeys: strict({
    acquiredDepotIds: z.array(steamIdSchema),
    missingDepotIds: z.array(steamIdSchema),
    hubcap: hubcapDepotKeyOutcomeSchema.optional(),
  }),
  cancelOperation: z.discriminatedUnion('accepted', [
    acceptedResultSchema,
    strict({
      accepted: z.literal(false),
      reason: z.enum(['no-active-operation', 'commit-in-progress']),
    }),
  ]),
  pauseOperation: z.discriminatedUnion('accepted', [
    acceptedResultSchema,
    strict({
      accepted: z.literal(false),
      reason: z.enum(['no-active-operation', 'invalid-phase']),
    }),
  ]),
  resumeOperation: z.discriminatedUnion('accepted', [
    acceptedResultSchema,
    strict({
      accepted: z.literal(false),
      reason: z.literal('no-resumable-operation'),
    }),
  ]),
  getDownloadQueue: downloadQueueSnapshotSchema,
  getBackgroundDownloads: backgroundDownloadsSnapshotSchema,
  getDownloadHistory: downloadHistorySchema,
  clearDownloadHistory: z.void(),
  dismissDownloadHistory: z.void(),
  retryBackgroundDownload: z.string().uuid(),
  dismissBackgroundDownload: z.boolean(),
  removeQueuedOperation: downloadQueueSnapshotSchema,
  prioritizeQueuedOperation: downloadQueueSnapshotSchema,
} satisfies Record<keyof typeof rpcRequestSchemas, z.ZodType>

export type RpcRequests = {
  [K in keyof typeof rpcRequestSchemas]: {
    params: z.output<(typeof rpcRequestSchemas)[K]>
    response: z.output<(typeof rpcResponseSchemas)[K]>
  }
}

type Requests = RpcRequests
type RpcRequestInput = z.input<
  (typeof rpcRequestSchemas)[keyof typeof rpcRequestSchemas]
>
type RequestHandlers = {
  [K in keyof Requests]: (
    params: Requests[K]['params'],
  ) => Requests[K]['response'] | Promise<Requests[K]['response']>
}

export function parseRpcRequest<K extends keyof Requests>(
  method: K,
  value: RpcRequestInput,
): Requests[K]['params'] {
  // SAFETY: `method` indexes a schema declared against the same request contract.
  return rpcRequestSchemas[method].parse(value) as Requests[K]['params']
}

export function validatedRpcHandlers(
  handlers: RequestHandlers,
): RequestHandlers {
  // SAFETY: `RequestHandlers` requires every key. This assertion erases only the
  // correlated key/value relationship so one loop can generate the wrappers.
  const untypedHandlers = handlers as Record<
    keyof Requests,
    (
      params: Requests[keyof Requests]['params'],
    ) =>
      | Requests[keyof Requests]['response']
      | Promise<Requests[keyof Requests]['response']>
  >
  // SAFETY: each entry retains its original method and handler as a pair, and the
  // wrapper validates parameters with that method's schema before dispatching.
  return Object.fromEntries(
    Object.entries(untypedHandlers).map(([method, handler]) => [
      method,
      (value: Requests[keyof Requests]['params']) => {
        // SAFETY: `method` originates from the complete keyed handler record above.
        const requestMethod = method as keyof Requests
        return handler(parseRpcRequest(requestMethod, value))
      },
    ]),
  ) as RequestHandlers
}
