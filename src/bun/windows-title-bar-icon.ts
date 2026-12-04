import { dlopen, type Pointer } from 'bun:ffi'

const appIconResourceId = 1n
const wmSetIcon = 0x0080
const iconSmall = 0n

export function setWindowsTitleBarIcon(window: Pointer | null) {
  if (!window) return

  const kernel32 = dlopen('kernel32.dll', {
    GetModuleHandleW: { args: ['ptr'], returns: 'ptr' },
  })
  try {
    const user32 = dlopen('user32.dll', {
      LoadIconW: { args: ['ptr', 'usize'], returns: 'ptr' },
      SendMessageW: { args: ['ptr', 'u32', 'usize', 'ptr'], returns: 'i64' },
    })
    try {
      // Hutch embeds the configured icon as resource 1 in the packaged Bun EXE.
      // LoadIconW returns a shared handle that remains valid for the window.
      const executable = kernel32.symbols.GetModuleHandleW(null)
      const icon = user32.symbols.LoadIconW(executable, appIconResourceId)
      if (icon) user32.symbols.SendMessageW(window, wmSetIcon, iconSmall, icon)
    } finally {
      user32.close()
    }
  } finally {
    kernel32.close()
  }
}
