import { z } from 'zod'
import { manifestIdSchema, steamIdSchema } from './schemas.ts'

export const historicalDepotSchema = z.strictObject({
  depotId: steamIdSchema,
  manifestId: manifestIdSchema,
  platform: z.string().nullable(),
  language: z.string().nullable(),
  dlcAppId: steamIdSchema.nullable(),
  sharedAppId: steamIdSchema.nullable(),
  sharedInstall: z.boolean(),
})

export const historicalDepotsSchema = z.array(historicalDepotSchema).min(1)

export const publicBuildSnapshotSchema = z.strictObject({
  buildId: manifestIdSchema,
  changeId: manifestIdSchema,
  depots: historicalDepotsSchema,
})
export type PublicBuildSnapshot = z.infer<typeof publicBuildSnapshotSchema>

export const gameBuildSchema = z.strictObject({
  branch: z.literal('public'),
  buildId: manifestIdSchema,
  title: z.string().nullable(),
  date: z.number().int().nonnegative().nullable(),
  configuration: z
    .strictObject({
      changeId: manifestIdSchema,
      depots: z.array(historicalDepotSchema),
    })
    .nullable(),
  unresolvedReason: z.string().nullable(),
})

export const buildHistorySchema = z.array(gameBuildSchema)
export type GameBuild = z.infer<typeof gameBuildSchema>
export type HistoricalDepot = z.infer<typeof historicalDepotSchema>
