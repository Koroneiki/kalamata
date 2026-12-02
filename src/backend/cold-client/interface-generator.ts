import { copyFile, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

interface InterfaceProcessRunner {
  (
    executable: string,
    steamApiPath: string,
    workingDirectory: string,
    signal: AbortSignal,
  ): Promise<{ exitCode: number; stderr: string }>
}

export class ColdClientInterfaceGenerator {
  constructor(
    private readonly runProcess: InterfaceProcessRunner = defaultRunProcess,
  ) {}

  async generate(
    executable: string,
    steamApiPath: string,
    temporaryRoot: string,
    destination: string,
    signal: AbortSignal,
  ): Promise<void> {
    await mkdir(temporaryRoot, { recursive: true })
    const workingDirectory = await mkdtemp(join(temporaryRoot, 'interfaces-'))
    try {
      signal.throwIfAborted()
      // The Windows GBE tool can crash when its DLL argument contains non-ASCII
      // characters. Keep the argument ASCII even when the working path isn't.
      const inputName = 'input.dll'
      await copyFile(steamApiPath, join(workingDirectory, inputName))
      signal.throwIfAborted()
      const { exitCode, stderr } = await this.runProcess(
        executable,
        inputName,
        workingDirectory,
        signal,
      )
      signal.throwIfAborted()
      if (exitCode !== 0) {
        const detail = stderr.trim() || `exit code ${exitCode}`
        throw new Error(`Could not generate Steam interfaces: ${detail}`)
      }
      const output = join(workingDirectory, 'steam_interfaces.txt')
      const metadata = await lstat(output, { throwIfNoEntry: false })
      if (!metadata?.isFile() || metadata.size === 0) {
        throw new Error(
          'Interface generator did not create steam_interfaces.txt',
        )
      }
      await mkdir(dirname(destination), { recursive: true })
      await rename(output, destination)
    } finally {
      await rm(workingDirectory, { recursive: true, force: true })
    }
  }
}

async function defaultRunProcess(
  executable: string,
  steamApiPath: string,
  workingDirectory: string,
  signal: AbortSignal,
): ReturnType<InterfaceProcessRunner> {
  signal.throwIfAborted()
  const subprocess = Bun.spawn([executable, steamApiPath], {
    cwd: workingDirectory,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
    windowsHide: true,
  })
  const abort = () => subprocess.kill()
  signal.addEventListener('abort', abort, { once: true })
  try {
    const [exitCode, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stderr).text(),
    ])
    signal.throwIfAborted()
    return { exitCode, stderr }
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
