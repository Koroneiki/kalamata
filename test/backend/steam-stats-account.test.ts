import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { EAuthSessionGuardType, EResult } from 'steam-session'
import { SteamStatsAccount } from '../../src/backend/steam/steam-stats-account.ts'

function tokenWithExpiry(exp: number) {
  const claims = Buffer.from(
    JSON.stringify({
      iss: 'steam',
      aud: ['client'],
      sub: '76561198000000000',
      exp,
    }),
  ).toString('base64url')
  return `header.${claims}.signature`
}

const token = tokenWithExpiry(Math.floor(Date.now() / 1000) + 3600)

class TestLogin extends EventEmitter {
  readonly accountName = 'account'
  readonly refreshToken = token

  async startWithCredentials() {
    return {
      actionRequired: true,
      validActions: [
        { type: EAuthSessionGuardType.DeviceCode },
        { type: EAuthSessionGuardType.DeviceConfirmation },
      ],
    }
  }

  async submitSteamGuardCode(code: string) {
    if (code !== 'VALID')
      throw Object.assign(new Error('Invalid'), {
        eresult: EResult.TwoFactorCodeMismatch,
      })
    this.emit('authenticated')
  }

  cancelLoginAttempt() {
    return true
  }
}

function testStore() {
  let saved: string | null = null
  return {
    get: async () => saved,
    set: async (value: string) => {
      saved = value
    },
    delete: async () => {
      const hadValue = saved !== null
      saved = null
      return hadValue
    },
  }
}

test('Steam mobile approval saves a reusable session; sign-out removes it', async () => {
  const store = testStore()
  const login = new TestLogin()
  const account = new SteamStatsAccount(store, () => login)
  await account.start('account', 'one-time-password')
  expect(await account.status()).toEqual({
    status: 'guard',
    code: 'app',
    approval: 'app',
    error: null,
  })
  expect(await account.session()).toBeUndefined()
  login.emit('authenticated')
  await account.shutdown()
  expect(JSON.parse((await store.get())!)).toEqual({
    accountName: 'account',
    refreshToken: token,
  })

  const reopened = new SteamStatsAccount(store)
  expect(await reopened.status()).toEqual({
    status: 'signed-in',
    accountName: 'account',
  })
  const session = await reopened.session()
  expect(session?.refreshToken).toBe(token)
  await reopened.signOut()
  expect(session?.signal.aborted).toBe(true)
  expect(await new SteamStatsAccount(store).session()).toBeUndefined()
})

test('overlapping Steam Guard completion saves one session before shutdown', async () => {
  const store = testStore()
  const login = new TestLogin()
  const allowSave = Promise.withResolvers<void>()
  let saves = 0
  const account = new SteamStatsAccount(
    {
      ...store,
      set: async (value) => {
        saves++
        await allowSave.promise
        await store.set(value)
      },
    },
    () => login,
  )

  await account.start('account', 'one-time-password')
  login.emit('authenticated')
  login.emit('authenticated')
  const shutdown = account.shutdown()
  allowSave.resolve()
  await shutdown

  expect(saves).toBe(1)
  expect((await new SteamStatsAccount(store).session())?.refreshToken).toBe(
    token,
  )
})

test('Steam Guard can retry a code, and a cancelled attempt cannot save a late approval', async () => {
  const store = testStore()
  const firstLogin = new TestLogin()
  const secondLogin = new TestLogin()
  const logins = [firstLogin, secondLogin]
  const account = new SteamStatsAccount(store, () => logins.shift()!)
  await account.start('account', 'one-time-password')
  await account.submitCode('WRONG')
  expect(await account.status()).toMatchObject({
    status: 'guard',
    code: 'app',
    error: expect.stringContaining('rejected the code'),
  })
  account.cancel()
  firstLogin.emit('authenticated')
  expect(await store.get()).toBeNull()

  await account.start('account', 'one-time-password')
  await account.submitCode('VALID')
  await account.shutdown()
  expect(await store.get()).not.toBeNull()
})

test('a malformed saved sign-in can be replaced or removed', async () => {
  const store = testStore()
  await store.set('{')
  const login = new TestLogin()
  const account = new SteamStatsAccount(store, () => login)
  expect(await account.status()).toMatchObject({
    status: 'signed-out',
    error: expect.stringContaining('Sign in again'),
  })
  expect(await account.session()).toBeUndefined()
  await account.start('account', 'one-time-password')
  login.emit('authenticated')
  await account.shutdown()
  expect(await new SteamStatsAccount(store).session()).toMatchObject({
    refreshToken: token,
  })

  await store.set('{}')
  await new SteamStatsAccount(store).signOut()
  expect(await store.get()).toBeNull()
})

test('an expired saved sign-in is shown before generation and can be replaced directly', async () => {
  const store = testStore()
  await store.set(
    JSON.stringify({
      accountName: 'account',
      refreshToken: tokenWithExpiry(1),
    }),
  )
  const login = new TestLogin()
  const account = new SteamStatsAccount(store, () => login)

  expect(await account.status()).toMatchObject({
    status: 'expired',
    error: expect.stringContaining('Sign in again'),
  })
  await expect(account.session()).rejects.toThrow('expired')

  await account.start('account', 'one-time-password')
  login.emit('authenticated')
  await account.shutdown()
  expect((await new SteamStatsAccount(store).session())?.refreshToken).toBe(
    token,
  )
})
