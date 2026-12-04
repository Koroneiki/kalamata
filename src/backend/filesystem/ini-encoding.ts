type IniEncoding = 'utf8' | 'utf8-bom' | 'utf16le'

interface DecodedIni {
  text: string
  encoding: IniEncoding
}

export function decodeIni(source: Buffer): DecodedIni {
  if (source[0] === 0xff && source[1] === 0xfe) {
    const text = new TextDecoder('utf-16le', { fatal: true }).decode(
      source.subarray(2),
    )
    return { text, encoding: 'utf16le' }
  }
  if (source[0] === 0xfe && source[1] === 0xff)
    throw new Error('Big-endian INI is not supported')
  const hasBom = source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf
  const text = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(hasBom ? source.subarray(3) : source)
  return { text, encoding: hasBom ? 'utf8-bom' : 'utf8' }
}

export function encodeIni(text: string, encoding: IniEncoding): Buffer {
  if (encoding === 'utf16le') {
    return Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(text, 'utf16le'),
    ])
  }
  const body = Buffer.from(text, 'utf8')
  return encoding === 'utf8-bom'
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body])
    : body
}
