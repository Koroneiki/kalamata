import type SteamUser from 'steam-user'

interface JobHeader {
  msg: number
  proto?: { eresult?: number; target_job_name?: string }
}

export class SteamJobTimeoutError extends Error {
  constructor() {
    super('Steam metadata request timed out')
  }
}

// steam-user 5.3 exposes job routing but doesn't register all metadata messages.
export function requestSteamJob<T>(
  client: SteamUser,
  request: {
    header: JobHeader
    payload: Uint8Array
    timeoutMs: number
    signal?: AbortSignal
  },
  readReply: (body: Buffer, header: JobHeader) => T,
): Promise<T> {
  const { header, payload, timeoutMs, signal } = request
  signal?.throwIfAborted()
  if (!('_send' in client) || !(client._send instanceof Function))
    throw new Error('Steam client does not support metadata requests')
  const send = client._send.bind(client)

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new SteamJobTimeoutError())
    }, timeoutMs)
    let settled = false
    function cleanup() {
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    function abort() {
      cleanup()
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      send(
        header,
        Buffer.from(payload),
        (body: { toBuffer(): Buffer }, reply: JobHeader) => {
          if (settled) return
          try {
            const value = readReply(body.toBuffer(), reply)
            cleanup()
            resolve(value)
          } catch (error) {
            cleanup()
            reject(error)
          }
        },
      )
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}
