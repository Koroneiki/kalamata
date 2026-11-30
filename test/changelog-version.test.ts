import { expect, test } from 'bun:test'
import { claimChangelogVersion } from '../src/utils/changelog-version.ts'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem(key: string) {
      return values.get(key) ?? null
    },
    setItem(key: string, value: string) {
      values.set(key, value)
    },
  }
}

test('opens the changelog once per newer release after recording a baseline', () => {
  const storage = memoryStorage()
  expect(claimChangelogVersion('1.9.0', storage)).toBe(false)
  expect(claimChangelogVersion('1.9.0', storage)).toBe(false)
  expect(claimChangelogVersion('1.10.0', storage)).toBe(true)
  expect(claimChangelogVersion('1.10.0', storage)).toBe(false)
  expect(claimChangelogVersion('1.9.0', storage)).toBe(false)
  expect(claimChangelogVersion('1.10.0', storage)).toBe(false)
  expect(claimChangelogVersion('2.0.0', storage)).toBe(true)
})

test('keeps the changelog closed when the launch version cannot be saved', () => {
  const storage = memoryStorage()
  claimChangelogVersion('1.9.0', storage)
  const unavailableStorage = {
    ...storage,
    setItem() {
      throw new Error('Storage is unavailable')
    },
  }

  expect(claimChangelogVersion('1.10.0', unavailableStorage)).toBe(false)
  expect(claimChangelogVersion('1.10.0', storage)).toBe(true)
  expect(claimChangelogVersion('1.10.0', storage)).toBe(false)
})
