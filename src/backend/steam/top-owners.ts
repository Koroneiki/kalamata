import { windowsSystemExecutable } from '../shared/windows-environment.ts'

const topOwnersUrl = 'https://steamladder.com/ladder/games/'
const topOwnersUserAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/123.0.0.0 Safari/537.36'

export function parseTopOwnerIds(html: string): string[] {
  const owners = new Set<string>()
  for (const match of html.matchAll(/\/profile\/(\d{17})\//g)) {
    owners.add(match[1]!)
    if (owners.size === 250) break
  }
  return [...owners]
}

export async function loadTopOwners(signal: AbortSignal): Promise<string> {
  const curl =
    process.platform === 'win32' ? windowsSystemExecutable('curl.exe') : 'curl'
  // SteamLadder serves a challenge to Bun's HTTP client, including with a browser user agent.
  const request = Bun.spawn({
    cmd: [
      curl,
      '--http1.1',
      '--silent',
      '--show-error',
      '--fail',
      '--location',
      '--header',
      'Accept-Encoding: identity',
      '--header',
      'Connection: close',
      '--user-agent',
      topOwnersUserAgent,
      topOwnersUrl,
    ],
    signal,
    timeout: 30_000,
    windowsHide: true,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const [exitCode, html] = await Promise.all([
    request.exited,
    request.stdout.text(),
  ])
  signal.throwIfAborted()
  if (exitCode !== 0)
    throw new Error(`SteamLadder request exited with ${exitCode}`)
  return html
}
