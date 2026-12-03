export function filenameKey(name: string) {
  return name.toLowerCase().normalize('NFC')
}

export function safeActionSetName(name: string) {
  // The filename must fit on macOS and avoid Windows device names.
  return (
    name &&
    Buffer.byteLength(`${name}.txt`) <= 255 &&
    !/[<>:"/\\|?*\p{Cc}]|[. ]$/u.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(
      name,
    )
  )
}
