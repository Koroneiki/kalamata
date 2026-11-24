import type { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type {
  BrowserView,
  BrowserWindow,
  WindowOptionsType,
} from 'electrobun/main'
import { z } from 'zod'
import { steamIdSchema } from '../types/schemas.ts'
import { steamDbHistoryCaptureScript } from './steamdb-history-capture.ts'

type ImportWindow = Pick<
  BrowserWindow,
  'id' | 'webviewId' | 'close' | 'activate'
> & {
  webview: Pick<BrowserView, 'loadURL'>
}

type HostMessageEvent = { data: { detail: unknown } }

export class SteamDbHistoryImporter {
  private readonly pending = new Map<
    number,
    {
      window: ImportWindow
      promise: Promise<string | null>
      cancel: () => void
    }
  >()
  private stopped = false

  constructor(
    private readonly createWindow: (
      options: Partial<WindowOptionsType>,
    ) => ImportWindow,
    private readonly events: Pick<EventEmitter, 'on' | 'off'>,
  ) {}

  open(appId: number): Promise<string | null> {
    steamIdSchema.parse(appId)
    if (this.stopped) throw new Error('The application is shutting down.')
    const existing = this.pending.get(appId)
    if (existing) {
      existing.window.activate()
      return existing.promise
    }
    const url = `https://steamdb.info/app/${appId}/history/?filterkey=2`
    const captureToken = randomUUID()
    const window = this.createWindow({
      title:
        'Import SteamDB history — complete verification if shown; close to cancel',
      frame: { width: 1000, height: 800 },
      // Never expose app RPC or local filesystem URL schemes to the remote site.
      sandbox: true,
      allowedProtocols: { views: false, appData: false },
      navigationRules: JSON.stringify([
        '^*',
        'https://steamdb.info/*',
        'https://steamcommunity.com/openid/*',
        'https://challenges.cloudflare.com/*',
      ]),
      preload: steamDbHistoryCaptureScript(appId, captureToken),
    })
    const { promise, resolve, reject } = Promise.withResolvers<string | null>()
    const messageSchema = z.object({
      data: z.object({
        detail: z.strictObject({
          type: z.literal('steamdb-history'),
          url: z.literal(url),
          // The URL in a host message is not native sender metadata.
          captureToken: z.literal(captureToken),
          html: z.string().min(1),
        }),
      }),
    })
    // Use scoped SDK events: BrowserView.on's type omits host-message and has no off().
    const messageEvent = `host-message-${window.webviewId}`
    const closeEvent = `close-${window.id}`
    const cleanup = () => {
      this.pending.delete(appId)
      this.events.off(messageEvent, onMessage)
      this.events.off(closeEvent, onClose)
    }
    const finish = (
      html: string | null,
      close: boolean,
      failure?: { error: unknown },
    ) => {
      cleanup()
      try {
        if (close) window.close()
        if (failure) reject(failure.error)
        else resolve(html)
      } catch (error) {
        reject(error)
      }
    }
    const onMessage = (event: HostMessageEvent) => {
      const result = messageSchema.safeParse(event)
      if (result.success) finish(result.data.data.detail.html, true)
    }
    const onClose = () => finish(null, false)
    this.pending.set(appId, {
      window,
      promise,
      cancel: () => finish(null, true),
    })
    this.events.on(messageEvent, onMessage)
    this.events.on(closeEvent, onClose)
    try {
      // Register listeners before navigation so fast/cached loads cannot be missed.
      window.webview.loadURL(url)
    } catch (error) {
      finish(null, true, { error })
    }
    return promise
  }

  dispose() {
    this.stopped = true
    for (const entry of this.pending.values()) entry.cancel()
  }
}
