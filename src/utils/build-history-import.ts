import type { GameBuild } from '../types/build-history'

export function buildHistoryImportOutcome(builds: GameBuild[]) {
  const resolved = builds.filter((build) => build.configuration !== null).length
  const unresolved = builds.length - resolved
  if (resolved === 0)
    return {
      variant: 'warning',
      message: 'Public builds could not be resolved.',
    } as const
  if (unresolved === 0)
    return {
      variant: 'success',
      message: 'All public builds resolved.',
    } as const
  return {
    variant: 'warning',
    message: `${resolved} public builds resolved, ${unresolved} not resolved.`,
  } as const
}
