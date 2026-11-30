const storageKey = 'kalamata.changelog.version'
// Release tags and their matching package versions use numeric major.minor.patch.
const releaseVersion = /^\d+\.\d+\.\d+$/u

export function claimChangelogVersion(
  version: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): boolean {
  if (!releaseVersion.test(version)) return false

  try {
    const preferences = storage ?? globalThis.localStorage
    const previous = preferences.getItem(storageKey)
    const hasPrevious = previous !== null && releaseVersion.test(previous)
    if (
      hasPrevious &&
      version.localeCompare(previous, 'en', { numeric: true }) <= 0
    )
      return false

    // Record the version before showing the modal so the next launch stays quiet.
    preferences.setItem(storageKey, version)
    return hasPrevious
  } catch {
    return false
  }
}
