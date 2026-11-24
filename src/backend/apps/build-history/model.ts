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
    'empty-record',
    'config/oslist',
    'config/language',
    'dlcappid',
    'depotfromapp',
    'sharedinstall',
    'unsupported',
    'invalid',
  ]),
  operation: z.enum(['add', 'change', 'remove']),
  old: z.string().nullable(),
  value: z.string().nullable(),
  sourceKey: z.string().optional(),
})

const historyChangeSchema = z.strictObject({
  changeId: manifestIdSchema,
  date: z.number().int().nonnegative(),
  baseline: z.boolean(),
  operations: z.array(changeOperationSchema),
  legacyParser: z.literal(true).optional(),
})

const historyAnchorSchema = z.strictObject({
  changeId: manifestIdSchema,
  eventId: z.string().regex(/^\d+@\d+$/u),
  buildId: manifestIdSchema,
  depots: z.array(
    historicalDepotSchema.extend({ manifestId: manifestIdSchema.nullable() }),
  ),
})

const currentHistoryFileSchema = z.strictObject({
  version: z.literal(3),
  appId: steamIdSchema,
  changes: z.array(historyChangeSchema),
  // Each saved page supplies an ordered, continuous slice, not a numeric range.
  slices: z.array(z.array(z.string().regex(/^\d+@\d+$/u)).min(1)),
  builds: z.array(gameBuildSchema),
  // Optional for files written before snapshot-assisted reconstruction.
  anchors: z.array(historyAnchorSchema).default([]),
})

const legacyHistoryFileSchema = currentHistoryFileSchema.extend({
  version: z.literal(1),
  slices: z.array(z.array(manifestIdSchema).min(1)),
  anchors: z.array(historyAnchorSchema.omit({ eventId: true })).default([]),
})

export const historyFileSchema = z.union([
  currentHistoryFileSchema,
  currentHistoryFileSchema
    .extend({ version: z.literal(2) })
    .transform((file) => ({ ...file, version: 3 as const })),
  legacyHistoryFileSchema.transform((file, ctx) => {
    const ids = new Map(
      file.changes.map((change) => [change.changeId, historyEventId(change)]),
    )
    const references = [
      ...file.slices.flat(),
      ...file.anchors.map((anchor) => anchor.changeId),
    ]
    if (
      ids.size !== file.changes.length ||
      references.some((id) => !ids.has(id))
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Stored build history has ambiguous or invalid legacy coverage.',
      })
      return z.NEVER
    }
    return {
      ...file,
      version: 3 as const,
      changes: file.changes.map((change) => ({
        ...change,
        legacyParser: true as const,
      })),
      slices: file.slices.map((slice) => slice.map((id) => ids.get(id)!)),
      anchors: file.anchors.map((anchor) => ({
        changeId: anchor.changeId,
        eventId: ids.get(anchor.changeId)!,
        buildId: anchor.buildId,
        depots: anchor.depots,
      })),
    }
  }),
])

// SteamDB can reuse a changelist number for distinct dated panels.
export function historyEventId(
  change: Pick<HistoryChange, 'changeId' | 'date'>,
) {
  return `${change.changeId}@${change.date}`
}

export type HistoryOperation = z.infer<typeof changeOperationSchema>
export type HistoryOperationValues = Pick<HistoryOperation, 'old' | 'value'>
export type HistoryChange = z.infer<typeof historyChangeSchema>
export type HistoryFile = z.infer<typeof historyFileSchema>
export type HistoryAnchor = z.infer<typeof historyAnchorSchema>
