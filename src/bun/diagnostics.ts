import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  initializeNetworkDiagnostics,
  type NetworkDiagnostic,
} from '../backend/shared/network-diagnostics.ts'
import type {
  OperationFailureContext,
  OperationLifecycleEvent,
} from '../backend/operations/download-queue.ts'

const MAX_LOG_SIZE_BYTES = 1024 * 1024

interface SerializedDiagnosticError {
  name: string
  message: string
  stack?: string
  cause?: SerializedDiagnosticError
}

type ProcessFailure = { toString(): string } | null | undefined

type InfoDiagnostic =
  | {
      event: 'app.started'
      version: string
      platform: NodeJS.Platform
      architecture: string
    }
  | {
      event: 'app.ready' | 'app.shutdown-started' | 'app.shutdown-completed'
    }
  | OperationLifecycleEvent

type ErrorDiagnostic =
  | { event: 'download-history.persistence-failed'; error: Error }
  | { event: 'depot-key-cache.initialization-failed'; error: Error }
  | { event: 'cold-client-dependencies.initialization-failed'; error: Error }
  | { event: 'cold-client-dependencies.cleanup-failed'; error: Error }
  | { event: 'cold-client-replacement.cleanup-failed'; error: Error }
  | { event: 'cold-client-operation.cleanup-failed'; error: Error }
  | { event: 'goldberg-refresh.failed'; appId: number; error: Error }
  | {
      event: 'cold-client-operation.failed'
      error: Error
      appId: number
      kind: string
    }
  | ({ event: 'operation.failed'; error: Error } & OperationFailureContext)
  | { event: 'app.shutdown-failed'; error: Error }
  | { event: 'window.icon-failed'; error: Error }
  | { event: 'window.taskbar-failed'; error: Error }
  | { event: 'recovery.failed'; error: Error; appId: number }
  | {
      event: 'process.uncaught-exception'
      error: Error
      origin: NodeJS.UncaughtExceptionOrigin
    }
  | { event: 'process.unhandled-rejection'; error: Error }
  | {
      event: 'product-info.package-discovery-failed'
      error: Error
      appIds: number[]
      countryCode: string
    }

export class Diagnostics {
  readonly path: string
  readonly networkPath: string
  private readonly applicationLog: RotatingLog
  private readonly networkLog: RotatingLog

  constructor(userDataDirectory: string) {
    const directory = join(userDataDirectory, 'log')
    mkdirSync(directory, { recursive: true })
    this.applicationLog = new RotatingLog(directory, 'kalamata')
    this.networkLog = new RotatingLog(directory, 'network')
    this.path = this.applicationLog.path
    this.networkPath = this.networkLog.path
  }

  info(diagnostic: InfoDiagnostic): void {
    this.applicationLog.append(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        ...diagnostic,
      }),
    )
  }

  network(diagnostic: NetworkDiagnostic): void {
    this.networkLog.append(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        ...diagnostic,
      }),
    )
  }

  error(diagnostic: ErrorDiagnostic): void {
    try {
      this.applicationLog.append(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          ...diagnostic,
          level: 'error',
          error: serializeError(diagnostic.error),
        }),
      )
    } catch (error) {
      reportFailure(error instanceof Error ? error : new Error(String(error)))
    }
  }
}

class RotatingLog {
  readonly path: string
  private readonly archivePath: string

  constructor(directory: string, name: string) {
    this.path = join(directory, `${name}.log`)
    this.archivePath = join(directory, `${name}.old.log`)
  }

  append(line: string): void {
    const entry = `${line}\n`
    this.rotateIfNeeded(Buffer.byteLength(entry))
    try {
      appendFileSync(this.path, entry)
    } catch (error) {
      reportFailure(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private rotateIfNeeded(entrySize: number): void {
    try {
      const current = statSync(this.path, { throwIfNoEntry: false })
      if (
        !current ||
        current.size === 0 ||
        current.size + entrySize <= MAX_LOG_SIZE_BYTES
      )
        return
      renameSync(this.path, this.archivePath)
    } catch (error) {
      reportFailure(error instanceof Error ? error : new Error(String(error)))
    }
  }
}

function reportFailure(error: Error): void {
  // Diagnostics must never prevent the application from running.
  console.error('Could not write Kalamata diagnostics', error)
}

let applicationDiagnostics: Diagnostics | undefined

export function initializeApplicationDiagnostics(
  userDataDirectory: string,
): Diagnostics {
  const diagnostics = new Diagnostics(userDataDirectory)
  registerProcessDiagnostics(diagnostics)
  applicationDiagnostics = diagnostics
  initializeNetworkDiagnostics((event) => diagnostics.network(event))
  return diagnostics
}

export function getApplicationDiagnostics(): Diagnostics {
  if (!applicationDiagnostics)
    throw new Error('Application diagnostics were not initialized')
  return applicationDiagnostics
}

export function registerProcessDiagnostics(
  diagnostics: Diagnostics,
): () => void {
  const handleUncaughtException = (
    error: ProcessFailure,
    origin: NodeJS.UncaughtExceptionOrigin,
  ) => {
    diagnostics.error({
      event: 'process.uncaught-exception',
      error: errorFromUnknown(error),
      origin,
    })
  }
  const handleUnhandledRejection = (reason: ProcessFailure) => {
    // Electrobun already owns rejection handling; mirror it to the durable log.
    diagnostics.error({
      event: 'process.unhandled-rejection',
      error: errorFromUnknown(reason),
    })
  }
  process.on('uncaughtExceptionMonitor', handleUncaughtException)
  process.on('unhandledRejection', handleUnhandledRejection)
  return () => {
    process.off('uncaughtExceptionMonitor', handleUncaughtException)
    process.off('unhandledRejection', handleUnhandledRejection)
  }
}

function errorFromUnknown(value: ProcessFailure): Error {
  if (value instanceof Error) return value
  try {
    return new Error(String(value))
  } catch {
    return new Error('Non-Error process failure could not be serialized')
  }
}

function serializeError(
  error: Error,
  seen = new Set<Error>(),
): SerializedDiagnosticError {
  if (seen.has(error))
    return { name: error.name, message: 'Circular error cause omitted' }
  seen.add(error)
  const serialized: SerializedDiagnosticError = {
    name: error.name,
    message: error.message,
  }
  if (error.stack) serialized.stack = error.stack
  if (error.cause instanceof Error)
    serialized.cause = serializeError(error.cause, seen)
  return serialized
}
