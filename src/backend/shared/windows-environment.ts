import { join } from 'node:path'

export function windowsEnvironmentValue(key: string): string | undefined {
  const name = key.toLowerCase()
  return Object.entries(process.env).find(
    ([candidate]) => candidate.toLowerCase() === name,
  )?.[1]
}

export function windowsSystemExecutable(...segments: string[]): string {
  const root = windowsEnvironmentValue('SystemRoot') ?? 'C:\\Windows'
  return join(root, 'System32', ...segments)
}
