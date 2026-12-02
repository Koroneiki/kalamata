import { join } from 'node:path'

const topOwnersUrl = 'https://steamladder.com/ladder/games/'
const topOwnersUserAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/123.0.0.0 Safari/537.36'

export function parseTopOwnerIds(html: string): string[] {
  return [
    ...new Set(
      [...html.matchAll(/\/profile\/(\d{17})\//g)].map((match) => match[1]!),
    ),
  ].slice(0, 250)
}

export async function loadTopOwners(signal: AbortSignal): Promise<string> {
  const curl =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'curl.exe')
      : 'curl'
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
