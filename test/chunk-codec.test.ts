import { describe, expect, test } from 'bun:test'
import { lzma } from '@napi-rs/lzma'
import { createCipheriv, createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { processChunkData } from '../src/backend/depot/transfer/chunk-codec.ts'
import { SteamContentClient } from '../src/backend/depot/transfer/steam-content-client.ts'
import { ChunkNetworkDiagnostics } from '../src/backend/shared/chunk-network-diagnostics.ts'

const require = createRequire(import.meta.url)
const AdmZip = require('adm-zip') as new () => {
  addFile(name: string, contents: Buffer): void
  toBuffer(): Buffer
}
const key = Buffer.alloc(32, 0x42)
describe('Steam chunk decoding', () => {
  test('decrypts, decompresses, and validates ZIP chunks', async () => {
    const expected = Buffer.from('ZIP chunk')
    const encrypted = encryptedZip(expected)

    expect(await processChunkData(encrypted, key, sha1(expected))).toEqual(
      expected,
    )
  })

  test("repeatedly decompresses Steam ZSTD chunks with Bun's native decoder", async () => {
    const expected = Array.from({ length: 4 }, (_, index) =>
      Buffer.alloc(256 * 1024, index),
    )

    for (const contents of expected) {
      expect(
        await processChunkData(encryptedZstd(contents), key, sha1(contents)),
      ).toEqual(contents)
    }
  })

  test('repeatedly decompresses Steam VZip chunks with the native decoder', async () => {
    const expected = [
      Buffer.from('first legacy chunk'),
      Buffer.from('second legacy chunk'),
    ]

    for (const contents of expected) {
      expect(
        await processChunkData(encryptedVzip(contents), key, sha1(contents)),
      ).toEqual(contents)
    }
  })

  test('rejects a VZip chunk with a malformed footer', async () => {
    const expected = Buffer.from('valid contents')

    await expect(
      processChunkData(
        encryptedVzip(expected, (payload) =>
          payload.write('xx', payload.length - 2),
        ),
        key,
        sha1(expected),
      ),
    ).rejects.toThrow("Didn't see expected footer")
  })

  test('rejects a VZip size that disagrees with the manifest', async () => {
    const expected = Buffer.from('valid contents')

    await expect(
      processChunkData(
        encryptedVzip(expected),
        key,
        sha1(expected),
        expected.length + 1,
      ),
    ).rejects.toThrow('does not match the manifest')
  })

  test('rejects a VZip chunk with a CRC mismatch', async () => {
    const expected = Buffer.from('valid contents')

    await expect(
      processChunkData(
        encryptedVzip(expected, (payload) =>
          payload.writeUInt32LE(0, payload.length - 10),
        ),
        key,
        sha1(expected),
      ),
    ).rejects.toThrow('CRC check failed')
  })

  test('decodes concurrent chunks with different depot keys', async () => {
    const expected = Array.from({ length: 6 }, (_, index) =>
      Buffer.alloc(64 * 1024, index),
    )

    const actual = await Promise.all(
      expected.map((contents, index) =>
        processChunkData(
          encryptedZip(contents, Buffer.alloc(32, index)),
          Buffer.alloc(32, index),
          sha1(contents),
        ),
      ),
    )

    expect(actual).toEqual(expected)
  })

  test('rejects contents that do not match the manifest SHA-1', async () => {
    const expected = Buffer.from('valid contents')

    await expect(
      processChunkData(encryptedZip(expected), key, '0'.repeat(40)),
    ).rejects.toThrow('SHA1 mismatch')
  })

  test('rejects a container size that disagrees with the manifest', async () => {
    const expected = Buffer.from('valid contents')
    await expect(
      processChunkData(
        encryptedZip(expected),
        key,
        sha1(expected),
        expected.length + 1,
      ),
    ).rejects.toThrow('does not match the manifest')
  })

  test('discards a decode result when its operation is aborted', async () => {
    const contents = Buffer.alloc(1024 * 1024, 0x2a)
    const controller = new AbortController()
    const encrypted = encryptedZstd(contents)
    const processing = processChunkData(
      encrypted,
      key,
      sha1(contents),
      contents.length,
      controller.signal,
    )
    const reason = new Error('Operation paused')
    controller.abort(reason)
    await expect(processing).rejects.toBe(reason)
  })

  test('rejects a Zstd frame whose output exceeds the container size', async () => {
    const contents = Buffer.alloc(1024, 0x2a)
    await expect(
      processChunkData(
        encryptedZstd(contents, contents.length - 1),
        key,
        sha1(contents),
        contents.length - 1,
      ),
    ).rejects.toMatchObject({ code: 'ERR_BUFFER_TOO_LARGE' })
  })
})

test('later CDN requests use the current authorization token', async () => {
  const contents = Buffer.from('cdn chunk')
  const encrypted = encryptedZip(contents)
  let currentToken = '?token=initial'
  let expiredRequests = 0
  const client = new SteamContentClient(
    {
      getContentServers: async () => ({ servers: [] }),
      getCDNAuthToken: async () => ({ token: currentToken }),
    },
    key,
    new ChunkNetworkDiagnostics(undefined, undefined, async (input) => {
      if (new URL(String(input)).search === currentToken)
        return new Response(Uint8Array.from(encrypted))
      expiredRequests++
      return new Response(null, { status: 403 })
    }),
  )
  const server = { Host: 'cdn.example.test', usetokenauth: 1 }
  try {
    await client.downloadChunk(
      1,
      2,
      sha1(contents),
      server,
      undefined,
      contents.length,
    )
    currentToken = '?token=renewed'
    await client.downloadChunk(
      1,
      2,
      sha1(contents),
      server,
      undefined,
      contents.length,
    )
    expect(expiredRequests).toBe(0)
  } finally {
    client.dispose()
  }
})

function encryptedZip(contents: Buffer, depotKey = key): Buffer {
  const zip = new AdmZip()
  zip.addFile('chunk', contents)
  return symmetricEncrypt(zip.toBuffer(), depotKey, Buffer.alloc(16, 0x24))
}

function symmetricEncrypt(input: Buffer, key: Buffer, iv: Buffer): Buffer {
  const ivCipher = createCipheriv('aes-256-ecb', key, null)
  ivCipher.setAutoPadding(false)
  const encryptedIv = Buffer.concat([ivCipher.update(iv), ivCipher.final()])
  const dataCipher = createCipheriv('aes-256-cbc', key, iv)
  return Buffer.concat([
    encryptedIv,
    dataCipher.update(input),
    dataCipher.final(),
  ])
}

function encryptedZstd(
  contents: Buffer,
  declaredSize = contents.length,
): Buffer {
  const header = Buffer.alloc(8)
  header.write('VSZa')
  const footer = Buffer.alloc(15)
  footer.writeUInt32LE(Bun.hash.crc32(contents) >>> 0, 0)
  footer.writeUInt32LE(declaredSize, 4)
  footer.write('zsv', 12)
  return symmetricEncrypt(
    Buffer.concat([header, Bun.zstdCompressSync(contents), footer]),
    key,
    Buffer.alloc(16, 0x24),
  )
}

function encryptedVzip(
  contents: Buffer,
  mutate?: (payload: Buffer) => void,
): Buffer {
  const compressed = lzma.compressSync(contents)
  // Convert LZMA-alone output into Steam VZip by removing its 8-byte size field
  // and surrounding the remaining properties/payload with Steam's header/footer.
  const footer = Buffer.alloc(10)
  footer.writeUInt32LE(Bun.hash.crc32(contents) >>> 0, 0)
  footer.writeUInt32LE(contents.length, 4)
  footer.write('zv', 8)
  const payload = Buffer.concat([
    Buffer.from('VZa'),
    Buffer.alloc(4),
    compressed.subarray(0, 5),
    compressed.subarray(13),
    footer,
  ])
  mutate?.(payload)
  return symmetricEncrypt(payload, key, Buffer.alloc(16, 0x24))
}

function sha1(contents: Buffer): string {
  return createHash('sha1').update(contents).digest('hex')
}
