import { createRequire } from 'node:module'
import type { DepotManifest } from '../../src/backend/depot/manifests/types.ts'

export function encodeManifest(manifest: DepotManifest): Buffer {
  const require = createRequire(import.meta.url)
  // SAFETY: steam-user's generated loader exposes these protobuf types but has no declarations.
  const schema =
    require('steam-user/protobufs/generated/_load.js') as ManifestSchema
  const payload = schema.ContentManifestPayload.encode({
    mappings: manifest.files.map((file) => ({
      ...file,
      sha_content: Buffer.from(file.sha_content, 'hex'),
      chunks: file.chunks.map((chunk) => ({
        ...chunk,
        sha: Buffer.from(chunk.sha, 'hex'),
      })),
    })),
  }).finish()
  const metadata = schema.ContentManifestMetadata.encode(manifest).finish()
  return Buffer.concat([
    manifestSection(0x71f617d0, payload),
    manifestSection(0x1f4812be, metadata),
    Buffer.from([0xab, 0x15, 0xc4, 0x32]),
  ])
}

function manifestSection(magic: number, contents: Uint8Array): Buffer {
  const header = Buffer.alloc(8)
  header.writeUint32LE(magic, 0)
  header.writeUint32LE(contents.length, 4)
  return Buffer.concat([header, contents])
}

interface ManifestSchema {
  ContentManifestPayload: ProtobufType
  ContentManifestMetadata: ProtobufType
}

interface ProtobufType {
  encode(value: DepotManifest | ManifestPayload): { finish(): Uint8Array }
}

interface ManifestPayload {
  mappings: Array<
    Omit<DepotManifest['files'][number], 'sha_content' | 'chunks'> & {
      sha_content: Buffer
      chunks: Array<
        Omit<DepotManifest['files'][number]['chunks'][number], 'sha'> & {
          sha: Buffer
        }
      >
    }
  >
}
