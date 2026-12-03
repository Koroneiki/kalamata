import { afterEach, expect, test } from 'bun:test'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkpointJournal,
  completeChunk,
  readJournal,
} from '../../../../../src/backend/depot/install/transaction/journal.ts'
import type {
  JournalContext,
  TransactionJournal,
} from '../../../../../src/backend/depot/install/transaction/types.ts'

let directory: string | undefined

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

test('parses and normalizes a valid transaction journal', async () => {
  const path = await writeTestJournal(validJournal())

  const journal = await readJournal(path)

  expect(journal.source[0]?.pinned).toBe(false)
  expect(journal.desired[0]?.pinned).toBe(false)
  expect(journal.estimatedDownloadBytes).toBe('7')
})

test('rejects a structurally unsafe transaction journal', async () => {
  const journal = {
    ...validJournal(),
    obsoleteDirectories: ['../outside'],
  }
  const path = await writeTestJournal(journal)

  await expect(readJournal(path)).rejects.toMatchObject({
    kind: 'recovery',
    message: `Malformed journal ${path}`,
  })
})

test('rejects depot records that cannot be reconciled', async () => {
  const journal = validJournal()
  journal.desired = [
    { depotId: 10, manifestId: '20', mountIndex: 0 },
    { depotId: 11, manifestId: '21', mountIndex: 0 },
  ]
  const path = await writeTestJournal(journal)

  await expect(readJournal(path)).rejects.toMatchObject({
    kind: 'recovery',
    message: `Malformed journal ${path}`,
  })
})

test('rejects incomplete file install actions before recovery', async () => {
  const journal = {
    ...validJournal(),
    phase: 'ready',
    installs: [{ path: 'game.bin', directory: false }],
  }
  const path = await writeTestJournal(journal)

  await expect(readJournal(path)).rejects.toMatchObject({
    kind: 'recovery',
    message: `Malformed journal ${path}`,
  })
})

test('checkpointing survives a torn completion tail and resumes from a compacted snapshot', async () => {
  const journal = validJournal()
  const path = await writeTestJournal(journal)
  const snapshot = await readFile(path, 'utf8')
  const local = `${'a'.repeat(40)}:4`
  const downloaded = `${'b'.repeat(40)}:3`
  const context: JournalContext = {
    path,
    journal,
    write: Promise.resolve(),
    resumed: false,
  }
  await completeChunk(context, local, 'local', 0, '3')
  expect(await readFile(path, 'utf8')).toBe(snapshot)
  await appendFile(
    join(directory!, 'completed-chunks.jsonl'),
    '{"key":"incomplete',
  )

  const restored = await readJournal(path)
  expect(restored.completedChunks).toEqual({
    [local]: { source: 'local', networkBytes: '0' },
  })
  expect(restored.estimatedDownloadBytes).toBe('3')
  const resumed = { ...context, journal: restored, resumed: true }
  await checkpointJournal(resumed)
  await completeChunk(resumed, downloaded, 'network', 3)
  expect(await readJournal(path)).toMatchObject({
    completedChunks: {
      [local]: { source: 'local', networkBytes: '0' },
      [downloaded]: { source: 'network', networkBytes: '3' },
    },
    estimatedDownloadBytes: '3',
  })
})

function validJournal(): TransactionJournal {
  const depot = { depotId: 10, manifestId: '20', mountIndex: 0 }
  return {
    version: 2,
    id: 'transaction',
    generation: 'generation',
    appId: 30,
    kind: 'download',
    installPath: '/install',
    paused: false,
    phase: 'staging',
    source: [depot],
    desired: [depot],
    stagedFiles: [],
    completedChunks: {},
    logicalInstalledTotal: '0',
    estimatedDownloadBytes: '7',
    retainedBytes: '0',
    oldMoves: [],
    installs: [],
    obsoleteDirectories: [],
  }
}

async function writeTestJournal(journal: unknown) {
  directory = await mkdtemp(join(tmpdir(), 'transaction-journal-'))
  const path = join(directory, 'journal.json')
  await writeFile(path, JSON.stringify(journal))
  return path
}
