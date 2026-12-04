import type {
  ColdClientDependencyStatus,
  ColdClientOperationSnapshot,
} from './cold-client.ts'
import type { BackgroundDownloadsSnapshot } from './background-downloads.ts'
import type { RpcRequests } from './rpc-schemas.ts'
import type { DownloadHistoryEntry } from './download-history.ts'
import type { HistoricalDepot, PublicBuildSnapshot } from './build-history.ts'

export interface AppSummary {
  appId: number
  name: string
  developers: string[]
  publishers: string[]
  releaseDate: number | null
  iconUrls: string[]
  artworkUrl: string | null
}

export type DepotPlatform = 'windows' | 'macos' | 'linux'

export interface AppSettings {
  automaticManifestAcquisition: boolean
  hubcapApiKey: string
  hideRedistributables: boolean
  hideUnknownDepots: boolean
  hideUnusedDepots: boolean
  hideUnavailableDepots: boolean
  platforms: DepotPlatform[]
}

export interface ApplicationUpdateStatus {
  currentVersion: string
  availableVersion: string | null
  checking: boolean
  ready: boolean
  error: string | null
}

export type DepotGroup =
  | 'Base Game'
  | 'DLC'
  | 'Unknown'
  | 'Steamworks Common Redistributables'
  | 'Unused'
  | 'Unavailable'

interface AppDepotBase {
  depotId: number
  // Installed-only metadata cannot establish safe historical ownership/order.
  metadataSource?: 'public' | 'installed'
  metadataAppId?: number
  shared?: boolean
  mountIndex: number
  ownerAppId: number
  ownerAppName: string | null
  group: DepotGroup
  platform: string | null
  language: string | null
  manifestId: string | null
  installedManifestId?: string | null
  pinned?: boolean
  sizeBytes: string | null
  downloadBytes: string | null
}

export interface EligibleAppDepot extends AppDepotBase {
  eligible: true
  group: 'Base Game' | 'DLC'
  manifestStatus: 'ready' | 'missing' | 'outdated' | 'invalid'
  keyStatus: 'present' | 'missing' | 'invalid'
  installStatus: 'not-installed' | 'current' | 'outdated'
  selectable: boolean
}

export interface IneligibleAppDepot extends AppDepotBase {
  eligible: false
  group:
    | 'Unknown'
    | 'Steamworks Common Redistributables'
    | 'Unused'
    | 'Unavailable'
  manifestStatus: null
  keyStatus: null
  installStatus: null
  selectable: false
}

export type AppDepot = EligibleAppDepot | IneligibleAppDepot

export interface AppDetails extends AppSummary {
  inLibrary: boolean
  installPath: string | null
  installPathMissing?: true
  installedDepotIds: number[]
  depots: AppDepot[]
  currentPublicBuild?: PublicBuildSnapshot | null
}

export interface AvailableUpdateCandidate {
  app: AppSummary
  installedDepotIds: number[]
  outdatedDepots: Array<{
    depotId: number
    ownerAppId: number
    installedManifestId: string
    targetManifestId: string
    sizeBytes: string | null
    downloadBytes: string | null
  }>
  totalDownloadBytes: string | null
}

export type AvailableUpdateResult =
  | { status: 'current'; appId: number; checkedAt: number }
  | {
      status: 'available'
      candidate: AvailableUpdateCandidate
      checkedAt: number
    }
  | { status: 'error'; appId: number; message: string; checkedAt: number }

export interface LibraryEntry {
  appId: number
  installPath: string | null
  hasInstalledDepots: boolean
  createdAt: number
}

export interface StartDownloadRequest {
  appId: number
  installPath: string
  depotIds: number[]
  manifestTargets?: DepotManifestTarget[]
  historicalDepots?: HistoricalDepot[]
  historicalBuildId?: string
}

export interface QueueDepotUpdateRequest {
  appId: number
  desiredDepotIds: number[]
  manifestTargets?: DepotManifestTarget[]
  historicalDepots?: HistoricalDepot[]
  historicalBuildId?: string
  priority?: boolean
}

export interface PreviewApplicationOperationRequest {
  appId: number
  desiredDepotIds: number[]
  manifestTargets?: DepotManifestTarget[]
  historicalDepots?: HistoricalDepot[]
  historicalBuildId?: string
}

export interface DepotManifestTarget {
  depotId: number
  manifestId: string
}

export interface ApplicationOperationPreview {
  build?: { currentId: string | null; targetId: string | null }
  overlaps: Array<{
    depotId: number
    overriddenByDepotIds: number[]
    complete: boolean
  }>
  depots: Array<{
    depotId: number
    action: 'install' | 'remove' | 'update'
    currentManifestId: string | null
    targetManifestId: string | null
    currentSizeBytes: string
    targetSizeBytes: string
    targetDownloadBytes: string
  }>
  counts: {
    install: number
    remove: number
    update: number
  }
  fileCounts: {
    added: number
    removed: number
    changed: number
  }
  logicalSizeDeltaBytes: string
  estimatedDownloadBytes: string
  networkPayloadUpperBoundBytes: string | null
  estimatedStagingBytes: string
  stagingLogicalUpperBoundBytes: string
}

export interface RepairApplicationRequest {
  appId: number
}

export interface AcquireManifestRequest {
  appId: number
  // Keeps DLC-owned CDN requests grouped under the game shown in app details.
  parentAppId?: number
  depotId: number
  manifestId: string
  approveLowQuotaHubcap?: boolean
}

export interface AcquiredManifest {
  depotId: number
  manifestId: string
  relativePath: string
}

export type HubcapManifestOutcome =
  | { status: 'approval-required'; usage: HubcapUsage }
  | { status: 'fetched'; usage: HubcapUsage }
  | { status: 'missing-key' }
  | { status: 'invalid-key' }
  | { status: 'quota-exhausted'; usage: HubcapUsage }
  | { status: 'stats-unavailable' }

export interface ManifestAcquisitionResult {
  manifest: AcquiredManifest | null
  hubcap?: HubcapManifestOutcome
}

export interface AcquireDepotKeysRequest {
  appId: number
  depotIds: number[]
  approveLowQuotaHubcap?: boolean
  automatic?: boolean
}

export interface HubcapUsage {
  dailyUsage: number
  dailyLimit: number
  remaining: number
  canMakeRequests: boolean
}

export type HubcapDepotKeyOutcome =
  | { status: 'approval-required'; usage: HubcapUsage }
  | {
      status: 'fetched'
      usage: HubcapUsage
      acquiredDepotIds: number[]
    }
  | { status: 'missing-key' }
  | { status: 'invalid-key' }
  | { status: 'quota-exhausted'; usage: HubcapUsage }
  | { status: 'stats-unavailable' }

export type HubcapUsageResult =
  | { status: 'available'; usage: HubcapUsage }
  | { status: 'missing-key' }
  | { status: 'invalid-key' }
  | { status: 'stats-unavailable' }

export interface AcquiredDepotKeys {
  acquiredDepotIds: number[]
  missingDepotIds: number[]
  hubcap?: HubcapDepotKeyOutcome
}

export type OperationKind = 'download' | 'reconcile' | 'repair'

export interface PendingDownload {
  id: string
  appId: number
  kind: OperationKind
  installPath: string
  desiredDepotIds: number[]
  createdAt: number
  error?: string
}

export type OperationPhase =
  | 'planning'
  | 'staging'
  | 'downloading'
  | 'verifying'
  | 'preparing-files'
  | 'committing'
  | 'reconciling'

export type OperationErrorKind =
  | 'planning'
  | 'historical-target'
  | 'unavailable-resource'
  | 'insufficient-space'
  | 'steam'
  | 'unavailable-content'
  | 'transfer-exhausted'
  | 'integrity'
  | 'filesystem'
  | 'cancellation'
  | 'recovery'
  | 'persistence'

export interface ActiveOperationState {
  status: 'active'
  operationId: string
  kind: OperationKind
  phase: OperationPhase
  appId: number
  installPath: string
  desiredDepotIds: number[]
  operationBytesCompleted: string
  operationBytesTotal: string
  reusedLocalBytes: string
  networkBytes: string
  estimatedDownloadBytes: string | null
  activeServerUrls?: string[]
}

export interface PausedOperationState extends Omit<
  ActiveOperationState,
  'status'
> {
  status: 'paused'
  /** Last known server URLs from before pausing. */
  activeServerUrls?: string[]
}

export interface ResumableOperationState extends Omit<
  ActiveOperationState,
  'status'
> {
  status: 'resumable'
  error: { kind: OperationErrorKind; message: string }
}

export type OperationState =
  | { status: 'idle' }
  | ActiveOperationState
  | PausedOperationState
  | ResumableOperationState
  | {
      status: 'completed'
      kind: OperationKind
      appId: number
      installPath: string
      desiredDepotIds: number[]
      installedBytes: string
      reusedLocalBytes: string
      networkBytes: string
      estimatedDownloadBytes: string
    }
  | {
      status: 'cancelled'
      kind: OperationKind
      appId: number
      installPath: string
      desiredDepotIds: number[]
      error: { kind: 'cancellation'; message: string }
    }
  | {
      status: 'failed'
      kind: OperationKind
      appId: number
      installPath: string
      desiredDepotIds: number[]
      error: { kind: OperationErrorKind; message: string }
    }
  | {
      status: 'repair-required'
      appId: number
      installPath: string
      error: { kind: 'recovery'; message: string }
    }

export interface DownloadQueueSnapshot {
  operation: OperationState
  pending: PendingDownload[]
  repairRequiredAppIds: number[]
  issues: DownloadIssue[]
}

export type DownloadIssue = Extract<
  OperationState,
  { status: 'failed' | 'repair-required' }
>

export type CancelOperationResult =
  | { accepted: true }
  | {
      accepted: false
      reason: 'no-active-operation' | 'commit-in-progress'
    }

export type PauseOperationResult =
  | { accepted: true }
  | {
      accepted: false
      reason: 'no-active-operation' | 'invalid-phase'
    }

export type ResumeOperationResult =
  | { accepted: true }
  | { accepted: false; reason: 'no-resumable-operation' }

export type AppRpc = {
  bun: {
    requests: RpcRequests
    messages: Record<never, never>
  }
  webview: {
    requests: Record<never, never>
    messages: {
      downloadQueueChanged: DownloadQueueSnapshot
      coldClientOperationChanged: ColdClientOperationSnapshot
      backgroundDownloadsChanged: BackgroundDownloadsSnapshot
      downloadHistoryChanged: DownloadHistoryEntry[]
      applicationUpdateChanged: ApplicationUpdateStatus
      coldClientDependenciesChanged: ColdClientDependencyStatus
    }
  }
}
