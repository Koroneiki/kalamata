import { steamIdStringSchema } from '../../types/schemas.ts'

export function parseSteamIds(values: Iterable<string>): number[] {
  const ids: number[] = []
  for (const value of values) {
    const parsed = steamIdStringSchema.safeParse(value)
    if (parsed.success) ids.push(parsed.data)
  }
  return ids
}
