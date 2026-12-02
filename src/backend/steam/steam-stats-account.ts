import {
  EAuthSessionGuardType,
  EAuthTokenPlatformType,
  EResult,
  LoginSession,
} from 'steam-session'
import { z } from 'zod'
import type { SteamStatsSignIn } from '../../types/steam-stats.ts'

const credentialSchema = z.object({
  accountName: z.string().min(1),
  refreshToken: z.string().regex(/^[\w-]+\.[\w-]+\.[\w-]+$/u),
})
type Credential = z.infer<typeof credentialSchema>
const clientTokenClaims = z.object({
  iss: z.literal('steam'),
  aud: z.array(z.string()).refine((audience) => audience.includes('client')),
  sub: z.string().regex(/^\d{17}$/u),
  exp: z.int().positive(),
})
const steamError = z.object({ eresult: z.number() })
const expiredSession = 'The saved Steam session expired. Sign in again.'

type SteamLogin = Pick<
  LoginSession,
  | 'startWithCredentials'
  | 'submitSteamGuardCode'
  | 'cancelLoginAttempt'
  | 'accountName'
  | 'refreshToken'
> & {
  once(event: 'authenticated', listener: () => void): void
  on(event: 'timeout' | 'error', listener: () => void): void
}

interface LoginAttempt {
  login: SteamLogin
  codePending: boolean
}

export function steamStatsTokenStore(channel: string) {
  const key = {
    service: `com.koroneiki.kalamata.${channel}`,
    name: 'steam-stats-session',
  }
  return {
    get: () => Bun.secrets.get(key),
    set: (value: string) => Bun.secrets.set({ ...key, value }),
    delete: () => Bun.secrets.delete(key),
  }
}

export class SteamStatsAccount {
  #status: SteamStatsSignIn = { status: 'signed-out', error: null }
  #attempt: LoginAttempt | undefined
  #restored: Promise<void> | undefined
  #credential: (Credential & { expiresAt: number }) | undefined
  #saving: Promise<void> | undefined
  #signingOut = false
  #shuttingDown = false
  #session = new AbortController()

  constructor(
    private readonly store: ReturnType<typeof steamStatsTokenStore>,
    private readonly createLogin: () => LoginAttempt['login'] = () => {
      const login = new LoginSession(EAuthTokenPlatformType.SteamClient, {
        machineFriendlyName: 'Kalamata',
      })
      // The dependency's DEBUG logger includes Steam Guard codes and refresh tokens.
      login.removeAllListeners('debug')
      return login
    },
  ) {}

  async status(): Promise<SteamStatsSignIn> {
    await this.#restore()
    const status = this.#status
    if (this.#credentialExpired()) {
      if (status.status === 'signed-in')
        return { status: 'expired', error: expiredSession }
      if (status.status === 'signed-out')
        return { status: 'expired', error: status.error ?? expiredSession }
    }
    return status
  }

  async start(accountName: string, password: string): Promise<void> {
    await this.#restore()
    if (this.#shuttingDown) throw new Error('Application is shutting down.')
    if (
      this.#attempt ||
      this.#signingOut ||
      (this.#credential && !this.#credentialExpired())
    )
      throw new Error('Cancel the current sign-in or sign out first.')
    if (this.#credential) {
      this.#session.abort()
      this.#session = new AbortController()
    }

    const login = this.createLogin()
    const attempt = { login, codePending: false }
    this.#attempt = attempt
    this.#status = { status: 'starting' }

    login.once('authenticated', () => {
      if (this.#attempt !== attempt) return
      this.#status = { status: 'saving' }
      this.#saving = this.#save(attempt)
    })
    login.on('timeout', () => {
      this.#fail(attempt, 'Steam sign-in timed out. Start again.')
    })
    login.on('error', () => {
      this.#fail(attempt, 'Steam sign-in failed. Try again.')
    })
    void this.#startLogin(attempt, accountName, password)
  }

  async submitCode(code: string): Promise<void> {
    const attempt = this.#attempt
    const status = this.#status
    if (!attempt || status.status !== 'guard' || !status.code)
      throw new Error('There is no Steam Guard code to submit.')
    if (attempt.codePending) return
    attempt.codePending = true
    let message: string | null = null
    try {
      await attempt.login.submitSteamGuardCode(code)
    } catch (error) {
      const result = steamError.safeParse(error).data?.eresult
      message =
        result === EResult.InvalidLoginAuthCode ||
        result === EResult.TwoFactorCodeMismatch
          ? 'Steam rejected the code. Enter a new code or use approval if available.'
          : 'Could not submit the Steam Guard code. Try again.'
    } finally {
      attempt.codePending = false
    }
    // Mobile approval or cancellation can replace the prompt while Steam checks the code.
    if (this.#status === status)
      this.#status = {
        ...status,
        code: message ? status.code : null,
        error: message,
      }
  }

  cancel(): void {
    if (this.#attempt && this.#status.status !== 'saving')
      this.#fail(this.#attempt, null)
  }

  async signOut(): Promise<void> {
    await this.#restore()
    if (this.#attempt || this.#signingOut)
      throw new Error('Steam sign-in is already changing.')
    this.#signingOut = true
    try {
      await this.store.delete()
      this.#session.abort()
      this.#session = new AbortController()
      this.#credential = undefined
      this.#status = { status: 'signed-out', error: null }
    } catch {
      throw new Error('Could not remove the Steam sign-in from secure storage.')
    } finally {
      this.#signingOut = false
    }
  }

  async session() {
    await this.#restore()
    if (!this.#credential || this.#signingOut || this.#shuttingDown) return
    if (this.#credentialExpired()) throw new Error(expiredSession)
    return {
      refreshToken: this.#credential.refreshToken,
      signal: this.#session.signal,
    }
  }

  async shutdown(): Promise<void> {
    this.#shuttingDown = true
    this.cancel()
    this.#session.abort()
    await this.#saving
  }

  async #restore(): Promise<void> {
    this.#restored ??= this.store
      .get()
      .then((value) => {
        if (value === null) return
        try {
          const credential = credentialSchema.parse(JSON.parse(value))
          this.#setCredential(
            credential,
            steamTokenExpiry(credential.refreshToken),
          )
        } catch {
          this.#status = {
            status: 'signed-out',
            error:
              'The saved Steam sign-in is invalid. Sign in again to replace it.',
          }
        }
      })
      .catch(() => {
        throw new Error('Could not read the Steam sign-in from secure storage.')
      })
    try {
      await this.#restored
    } catch (error) {
      this.#restored = undefined
      throw error
    }
  }

  async #startLogin(
    attempt: LoginAttempt,
    accountName: string,
    password: string,
  ) {
    try {
      const { actionRequired, validActions } =
        await attempt.login.startWithCredentials({ accountName, password })
      if (this.#attempt !== attempt) {
        // steam-session can start polling when a cancelled begin request returns.
        attempt.login.cancelLoginAttempt()
        return
      }
      if (this.#status.status !== 'starting' || !actionRequired) return
      const has = (type: EAuthSessionGuardType) =>
        validActions?.some((action) => action.type === type)
      const code = has(EAuthSessionGuardType.EmailCode)
        ? 'email'
        : has(EAuthSessionGuardType.DeviceCode)
          ? 'app'
          : null
      const approval = has(EAuthSessionGuardType.DeviceConfirmation)
        ? 'app'
        : has(EAuthSessionGuardType.EmailConfirmation)
          ? 'email'
          : null
      if (code || approval) {
        this.#status = { status: 'guard', code, approval, error: null }
      } else {
        this.#fail(
          attempt,
          'Steam did not offer a supported Steam Guard method.',
        )
      }
    } catch (error) {
      this.#fail(
        attempt,
        steamError.safeParse(error).data?.eresult === EResult.InvalidPassword
          ? 'Steam rejected the account name or password.'
          : 'Could not start Steam sign-in. Try again.',
      )
    }
  }

  #fail(attempt: LoginAttempt, error: string | null) {
    if (this.#attempt !== attempt || this.#status.status === 'saving') return
    this.#attempt = undefined
    attempt.login.cancelLoginAttempt()
    this.#status = { status: 'signed-out', error }
  }

  async #save(attempt: LoginAttempt): Promise<void> {
    try {
      const credential = credentialSchema.parse(attempt.login)
      const expiresAt = steamTokenExpiry(credential.refreshToken)
      await this.store.set(JSON.stringify(credential))
      this.#setCredential(credential, expiresAt)
    } catch {
      this.#status = {
        status: 'signed-out',
        error: 'Could not save the Steam sign-in to secure storage.',
      }
    } finally {
      this.#attempt = undefined
    }
  }

  #credentialExpired(): boolean {
    return (
      this.#credential !== undefined && this.#credential.expiresAt <= Date.now()
    )
  }

  #setCredential(credential: Credential, expiresAt: number) {
    this.#credential = { ...credential, expiresAt }
    this.#status = { status: 'signed-in', accountName: credential.accountName }
  }
}

function steamTokenExpiry(token: string): number {
  try {
    const payload = Buffer.from(token.split('.')[1]!, 'base64url').toString(
      'utf8',
    )
    return clientTokenClaims.parse(JSON.parse(payload)).exp * 1000
  } catch {
    throw new Error(
      'The saved Steam session is invalid. Sign out and sign in again.',
    )
  }
}
