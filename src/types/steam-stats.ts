import { z } from 'zod'

const guardMethod = z.enum(['email', 'app']).nullable()

export const steamStatsSignInSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('signed-out'), error: z.string().nullable() }),
  z.object({ status: z.literal('expired'), error: z.string() }),
  z.object({ status: z.literal('starting') }),
  z.object({
    status: z.literal('guard'),
    code: guardMethod,
    approval: guardMethod,
    error: z.string().nullable(),
  }),
  z.object({ status: z.literal('saving') }),
  z.object({ status: z.literal('signed-in'), accountName: z.string() }),
])

export type SteamStatsSignIn = z.infer<typeof steamStatsSignInSchema>
