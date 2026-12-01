import { Database } from 'bun:sqlite'
import { z } from 'zod'

const sqliteLockErrorSchema = z.object({
  code: z.string().optional(),
  errno: z.number().int().optional(),
})

// Keep the lock file in place: the OS releases its lock when the process exits.
export function acquireFileLock(
  path: string,
  busyError: (cause: Error) => Error,
): () => Promise<void> {
  let database: Database | undefined
  try {
    database = new Database(path, { create: true })
    database.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;')
  } catch (error) {
    database?.close(false)
    if (error instanceof Error && isSqliteLockContention(error))
      throw busyError(error)
    throw error
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    try {
      database.exec('COMMIT')
    } finally {
      database.close(false)
    }
  }
}

function isSqliteLockContention(error: Error): boolean {
  const parsed = sqliteLockErrorSchema.safeParse(error)
  if (!parsed.success) return false
  const { code, errno } = parsed.data
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true
  // SQLite extended result codes retain the primary result in the low byte.
  if (errno === undefined) return false
  const primaryCode = errno & 0xff
  return primaryCode === 5 || primaryCode === 6
}
