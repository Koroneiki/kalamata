declare module 'binarykvparser' {
  export function parse(buffer: Buffer): object
  export function getByteLength(buffer: Buffer): number
}
