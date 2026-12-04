import { z } from 'zod'

export const goldbergIniPathSchema = z.string().regex(
  // oxlint-disable-next-line eslint/no-control-regex -- Windows filenames reject control characters.
  /^(?:ColdClientLoader\.ini|steam_settings\/[^/\\:<>?"|*\u0000-\u001f]+\.[iI][nN][iI])$/u,
)

const iniValueSchema = z.string().regex(/^[^\r\n\0]*$/u)

const iniValueEditSchema = z.strictObject({
  line: z.int().nonnegative(),
  value: iniValueSchema,
})

export const goldbergDlcIdSchema = z.string().regex(/^\d+$/u)
const dlcEditSchema = z.strictObject({
  appId: goldbergDlcIdSchema,
  enabled: z.boolean(),
})
export const goldbergIniEditSchema = z.union([
  iniValueEditSchema,
  dlcEditSchema,
])

export const goldbergIniFileSchema = z.strictObject({
  path: goldbergIniPathSchema,
  revision: z.hash('sha256'),
  dlcs: z.array(dlcEditSchema.extend({ name: iniValueSchema })),
  sections: z.array(
    z.strictObject({
      name: z.string(),
      comments: z.array(z.string()),
      fields: z.array(
        iniValueEditSchema.extend({
          key: z.string(),
          comments: z.array(z.string()),
        }),
      ),
    }),
  ),
})

export type GoldbergIniFile = z.infer<typeof goldbergIniFileSchema>
export type GoldbergIniEdit = z.infer<typeof goldbergIniEditSchema>
