import { CFunction, dlopen, ptr, read, type Pointer } from 'bun:ffi'
import { dirname, join } from 'node:path'

// GUIDs in their Win32 in-memory byte order.
const propertyStoreInterface = Buffer.from(
  'eb8e6d88f28c46448d02cdba1dbdcf99',
  'hex',
)
const appUserModelPropertySet = Buffer.from(
  '55284c9f799f394ba8d0e1d42de1d5f3',
  'hex',
)

const relaunchCommand = 2
const relaunchIconResource = 3
const relaunchDisplayName = 4
const appUserModelId = 5

type TaskbarProperty = readonly [id: number, value: string | undefined]

export function setWindowsTaskbarIdentity(
  window: Pointer,
  name: string,
  channel: 'stable' | 'canary' | 'dev',
) {
  const launcher = join(dirname(process.execPath), 'launcher.exe')
  const identity = {
    stable: 'Koroneiki.Kalamata',
    canary: 'Koroneiki.Kalamata.Canary',
    dev: 'Koroneiki.Kalamata.Dev',
  }[channel]

  // Explorer reads the relaunch metadata when the window gets its identity.
  const properties: TaskbarProperty[] = [
    [relaunchCommand, `"${launcher}"`],
    [relaunchIconResource, `${launcher},-1`],
    [relaunchDisplayName, name],
    [appUserModelId, identity],
  ]
  const clear = () =>
    writeWindowProperties(
      window,
      properties.map(([id]) => [id, undefined]),
    )

  try {
    writeWindowProperties(window, properties)
  } catch (error) {
    try {
      clear()
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Setting the taskbar identity and rolling it back failed',
      )
    }
    throw error
  }
  return clear
}

function writeWindowProperties(window: Pointer, properties: TaskbarProperty[]) {
  const ole32 = dlopen('ole32.dll', {
    CoInitializeEx: { args: ['ptr', 'u32'], returns: 'i32' },
    CoUninitialize: { args: [], returns: 'void' },
  })
  try {
    const initialized = ole32.symbols.CoInitializeEx(null, 2)
    // An existing apartment with a different threading mode can still use COM.
    if (initialized !== (0x80010106 | 0))
      checkResult(initialized, 'CoInitializeEx')
    try {
      const shell32 = dlopen('shell32.dll', {
        SHGetPropertyStoreForWindow: {
          args: ['ptr', 'buffer', 'buffer'],
          returns: 'i32',
        },
      })
      try {
        const output = Buffer.alloc(8)
        checkResult(
          shell32.symbols.SHGetPropertyStoreForWindow(
            window,
            propertyStoreInterface,
            output,
          ),
          'SHGetPropertyStoreForWindow',
        )
        setProperties(output.readBigUInt64LE(), properties)
      } finally {
        shell32.close()
      }
    } finally {
      if (initialized >= 0) ole32.symbols.CoUninitialize()
    }
  } finally {
    ole32.close()
  }
}

function setProperties(store: bigint, properties: TaskbarProperty[]) {
  const vtable = read.ptr(store)
  const release = CFunction({
    // SAFETY: The live IPropertyStore inherits IUnknown::Release at slot 2.
    ptr: read.ptr(vtable, 2 * 8) as Pointer,
    args: ['ptr'],
    returns: 'u32',
  })
  try {
    const setValue = CFunction({
      // SAFETY: Slot 6 of the IPropertyStore vtable is SetValue.
      ptr: read.ptr(vtable, 6 * 8) as Pointer,
      args: ['ptr', 'buffer', 'buffer'],
      returns: 'i32',
    })
    try {
      const key = Buffer.alloc(20)
      appUserModelPropertySet.copy(key)
      for (const [id, value] of properties) {
        key.writeUInt32LE(id, 16)
        // A Win64 PROPVARIANT is 24 bytes. Keep its UTF-16 string in the
        // same buffer so the pointer stays valid throughout SetValue.
        const textSize = value === undefined ? 0 : (value.length + 1) * 2
        const variant = Buffer.alloc(24 + textSize)
        if (value !== undefined) {
          variant.writeUInt16LE(31) // VT_LPWSTR; zero is VT_EMPTY.
          variant.write(value, 24, 'utf16le')
          variant.writeBigUInt64LE(BigInt(ptr(variant, 24)), 8)
        }
        checkResult(
          setValue(store, key, variant),
          `IPropertyStore::SetValue(${id})`,
        )
      }
    } finally {
      setValue.close()
    }
  } finally {
    release(store)
    release.close()
  }
}

function checkResult(result: number, operation: string) {
  if (result < 0)
    throw new Error(
      `${operation} failed: HRESULT 0x${(result >>> 0).toString(16)}`,
    )
}
