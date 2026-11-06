import { z } from 'zod'
import {
  gameBuildSchema,
  historicalDepotSchema,
} from '../../../types/build-history.ts'
import { manifestIdSchema, steamIdSchema } from '../../../types/schemas.ts'

const changeOperationSchema = z.strictObject({
  branch: z.string().nullable(),
  depotId: steamIdSchema.nullable(),
  key: z.enum([
    'branch',
    'buildid',
    'gid',
    'membership',
    'config/oslist',
    'config/language',
    'dlcappid',
    'depotfromapp',
    'sharedinstall',
    'unsupported',
  ]),
  operation: z.enum(['add', 'change', 'remove']),
  old: z.string().nullable(),
  value: z.string().nullable(),
})

const historyChangeSchema = z.strictObject({
  changeId: manifestIdSchema,
  date: z.number().int().nonnegative(),
  baseline: z.boolean(),
  operations: z.array(changeOperationSchema),
})

const historyAnchorSchema = z.strictObject({
  changeId: manifestIdSchema,
  buildId: manifestIdSchema,
  depots: z.array(
    historicalDepotSchema.extend({ manifestId: manifestIdSchema.nullable() }),
  ),
})

export const historyFileSchema = z.strictObject({
  version: z.literal(1),
  appId: steamIdSchema,
  changes: z.array(historyChangeSchema),
  // Each saved page supplies an ordered, continuous slice, not a numeric range.
  slices: z.array(z.array(manifestIdSchema).min(1)),
  builds: z.array(gameBuildSchema),
  // Optional for files written before snapshot-assisted reconstruction.
  anchors: z.array(historyAnchorSchema).default([]),
})

export type HistoryOperation = z.infer<typeof changeOperationSchema>
export type HistoryChange = z.infer<typeof historyChangeSchema>
export type HistoryFile = z.infer<typeof historyFileSchema>
export type HistoryAnchor = z.infer<typeof historyAnchorSchema>
