import { execFile, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'

export interface ProcessResult {
  missing: boolean
  code: number
  stdout: string
  stderr: string
  error?: Error
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv
  track?: (child: ChildProcess | undefined) => void
}

export function runProcess(command: string, args: string[], options: RunOptions = {}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child: ChildProcess | undefined
    try {
      child = execFile(
        command,
        args,
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: options.env },
        (error, stdout, stderr) => {
          options.track?.(undefined)
          const failure = error as (Error & { code?: string | number }) | null
          if (failure !== null && failure.code === 'ENOENT') {
            resolve({ missing: true, code: -1, stdout: '', stderr: '' })
            return
          }
          resolve({
            missing: false,
            code: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : 1,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
            ...(failure === null ? {} : { error: failure }),
          })
        },
      )
      options.track?.(child)
    } catch (error) {
      options.track?.(undefined)
      resolve({ missing: false, code: 1, stdout: '', stderr: '', error: error instanceof Error ? error : new Error(String(error)) })
    }
  })
}

export function splitOutputLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/u)
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line.trim() !== '')
}

export function decodeBase64Lines(stdout: string): string[] {
  return splitOutputLines(stdout)
    .map((line) => {
      try {
        return Buffer.from(line, 'base64').toString('utf8')
      } catch {
        return ''
      }
    })
    .filter((line) => line !== '')
}

export function isMacCancel(result: ProcessResult): boolean {
  return result.code !== 0 && /\(-128\)|user canceled|user cancelled/iu.test(result.stderr)
}

export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function windowsPowerShellCandidates(): string[] {
  const root = process.env.SystemRoot || process.env.WINDIR
  if (root !== undefined && root !== '') {
    const full = `${root.replace(/\\+$/u, '')}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    if (existsSync(full)) return [full, 'pwsh.exe']
  }
  return ['powershell.exe', 'pwsh.exe']
}

/** Run an inline PowerShell dialog script through Windows PowerShell (or pwsh). */
export async function runPowerShellScript(
  script: string,
  env: NodeJS.ProcessEnv,
  track?: (child: ChildProcess | undefined) => void,
): Promise<ProcessResult> {
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-STA',
    '-WindowStyle',
    'Hidden',
    '-EncodedCommand',
    encodePowerShell(script),
  ]
  const candidates = windowsPowerShellCandidates()
  let result = await runProcess(candidates[0]!, args, { env, track })
  if (result.missing) result = await runProcess(candidates[1]!, args, { env, track })
  return result
}
