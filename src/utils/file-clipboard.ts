import { spawn } from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

export type CopyMode = 'text' | 'txtFile'

export type FileClipboardErrorCode =
  | 'EMPTY_PATHS'
  | 'UNSUPPORTED_PLATFORM'
  | 'HEADLESS_OR_UNSUPPORTED'
  | 'MISSING_TOOL'
  | 'COMMAND_FAILED'

export class FileClipboardError extends Error {
  constructor(
    public readonly code: FileClipboardErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'FileClipboardError'
  }
}

export interface TempTxtEntry {
  content: string
  partNumber?: number
  totalParts?: number
}

export interface WriteTempTxtOptions {
  trackName?: string
  tempDir?: string
  now?: Date
  randomHex?: () => string
  retentionMs?: number
  maxRetainedFiles?: number
  skipPrune?: boolean
}

export interface PruneTempTxtOptions {
  maxAgeMs?: number
  maxFiles?: number
  keepPaths?: Iterable<string>
  nowMs?: number
}

export interface SpawnCommandSpec {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
  stdinText?: string
  /**
   * True for Linux clipboard utilities (xclip, wl-copy) that fork a background
   * daemon inheriting stdio descriptors; waiting for 'close' would hang until
   * another app overwrites the clipboard.
   */
  detachAfterExit?: boolean
  timeoutMs?: number
}

export type CommandRunner = (spec: SpawnCommandSpec) => Promise<void>

export interface OsClipboardOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  runner?: CommandRunner
  timeoutMs?: number
}

export const DEFAULT_TEMP_CLIPBOARD_SUBDIR = 'stackr-clipboard'
export const DEFAULT_TEMP_RETENTION_HOURS = 24
export const DEFAULT_MAX_RETAINED_TEMP_FILES = 30
const MAX_STEM_LENGTH = 48
const MAX_UNIQUE_WRITE_ATTEMPTS = 5
const DEFAULT_CLIPBOARD_TIMEOUT_MS = 10_000

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
])

export function getDefaultTempClipboardDir(): string {
  // Scope the shared /tmp subdirectory per UID on POSIX so multiple local users
  // never collide on a 0700 directory.
  const subdir =
    typeof process.getuid === 'function'
      ? `${DEFAULT_TEMP_CLIPBOARD_SUBDIR}-${process.getuid()}`
      : DEFAULT_TEMP_CLIPBOARD_SUBDIR
  return path.join(os.tmpdir(), subdir)
}

/**
 * Normalizes a track or label name into a cross-platform safe filename stem
 * bounded to keep full temp paths well under Windows MAX_PATH.
 */
export function sanitizeClipboardFileStem(name: string | undefined): string {
  const cleaned = (name ?? '')
    .trim()
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .toLowerCase()
    .slice(0, MAX_STEM_LENGTH)
    .replace(/[.-]+$/g, '')

  // Win32 reserves DOS device names even when followed by a dot (e.g. CON.v2).
  const baseBeforeDot = cleaned.split('.')[0]
  if (!cleaned || WINDOWS_RESERVED_NAMES.has(baseBeforeDot)) {
    return 'stackr-context'
  }

  return cleaned
}

export function formatLocalTimestamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const y = date.getFullYear()
  const m = pad(date.getMonth() + 1)
  const d = pad(date.getDate())
  const hh = pad(date.getHours())
  const mm = pad(date.getMinutes())
  const ss = pad(date.getSeconds())
  return `${y}${m}${d}-${hh}${mm}${ss}`
}

/**
 * Generates a unique .txt filename stem combining the track name, local
 * timestamp, and random hex token so repeated uploads to AI chats (e.g. Gemini)
 * never collide with or overwrite earlier attachments.
 */
export function buildUniqueTxtFileName(
  trackName: string | undefined,
  options: {
    now?: Date
    randomSuffix?: string
    partNumber?: number
    totalParts?: number
  } = {},
): string {
  const stem = sanitizeClipboardFileStem(trackName)
  const timestamp = formatLocalTimestamp(options.now ?? new Date())
  const suffix = options.randomSuffix ?? crypto.randomBytes(3).toString('hex')
  const totalParts = options.totalParts ?? 1

  if (totalParts > 1 && options.partNumber !== undefined) {
    const padWidth = String(totalParts).length
    const partLabel = String(options.partNumber).padStart(padWidth, '0')
    const totalLabel = String(totalParts).padStart(padWidth, '0')
    return `${stem}-${timestamp}-${suffix}-part${partLabel}-of-${totalLabel}.txt`
  }

  return `${stem}-${timestamp}-${suffix}.txt`
}

/**
 * Writes one or more temporary UTF-8 .txt files using exclusive file creation
 * (`flag: 'wx'`) so every invocation is guaranteed to produce brand-new paths,
 * then prunes expired temp files on a best-effort basis.
 */
export async function writeTempTxtFiles(entries: TempTxtEntry[], options: WriteTempTxtOptions = {}): Promise<string[]> {
  if (entries.length === 0) {
    throw new FileClipboardError('EMPTY_PATHS', 'No text entries provided to write.')
  }

  const tempDir = options.tempDir ?? getDefaultTempClipboardDir()
  // Restrict directory and file permissions on POSIX so staged source code in
  // shared /tmp is readable only by the current user, and reject symlinks.
  await fs.mkdir(tempDir, { recursive: true, mode: 0o700 })
  const dirStat = await fs.lstat(tempDir)
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('Temporary clipboard directory path must be a real directory, not a symbolic link.')
  }
  if (typeof process.getuid === 'function') {
    if (dirStat.uid !== process.getuid()) {
      throw new Error('Temporary clipboard directory is not owned by the current user.')
    }
    if ((dirStat.mode & 0o077) !== 0) {
      await fs.chmod(tempDir, 0o700)
    }
  }

  const now = options.now ?? new Date()
  const nextRandom = options.randomHex ?? (() => crypto.randomBytes(3).toString('hex'))

  let writtenPaths: string[] = []

  for (let attempt = 0; attempt < MAX_UNIQUE_WRITE_ATTEMPTS; attempt++) {
    const batchSuffix = nextRandom()
    const attemptPaths: string[] = []
    let collided = false

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const fileName = buildUniqueTxtFileName(options.trackName, {
        now,
        randomSuffix: batchSuffix,
        partNumber: entry.partNumber ?? (entries.length > 1 ? i + 1 : undefined),
        totalParts: entry.totalParts ?? entries.length,
      })
      const targetPath = path.join(tempDir, fileName)

      try {
        await fs.writeFile(targetPath, entry.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        attemptPaths.push(targetPath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EEXIST') {
          collided = true
          await cleanupFilesSilently(attemptPaths)
          break
        }
        await cleanupFilesSilently(attemptPaths)
        throw err
      }
    }

    if (!collided) {
      writtenPaths = attemptPaths
      break
    }
  }

  if (writtenPaths.length === 0) {
    throw new Error('Failed to allocate a unique temporary .txt filename after multiple attempts.')
  }

  if (!options.skipPrune) {
    try {
      await pruneTempTxtFiles(tempDir, {
        maxAgeMs: options.retentionMs ?? DEFAULT_TEMP_RETENTION_HOURS * 60 * 60 * 1000,
        maxFiles: options.maxRetainedFiles ?? DEFAULT_MAX_RETAINED_TEMP_FILES,
        keepPaths: writtenPaths,
      })
    } catch {
      // Pruning is best-effort; never fail a clipboard write due to locked old files.
    }
  }

  return writtenPaths
}

/**
 * Deletes stale temporary .txt files inside the dedicated clipboard directory
 * while keeping newly created files and ignoring non-.txt or symlink entries.
 */
export async function pruneTempTxtFiles(tempDir: string, options: PruneTempTxtOptions = {}): Promise<number> {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_TEMP_RETENTION_HOURS * 60 * 60 * 1000
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_RETAINED_TEMP_FILES
  const nowMs = options.nowMs ?? Date.now()
  const keepSet = new Set(Array.from(options.keepPaths ?? [], (p) => path.resolve(p)))

  let dirEntries: import('fs').Dirent[]
  try {
    dirEntries = await fs.readdir(tempDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    throw err
  }

  const candidates: Array<{ fullPath: string; mtimeMs: number }> = []

  for (const entry of dirEntries) {
    // Only touch regular .txt files; never follow symlinks in shared temp dirs.
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.toLowerCase().endsWith('.txt')) {
      continue
    }

    const fullPath = path.resolve(tempDir, entry.name)
    try {
      const stat = await fs.lstat(fullPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        continue
      }
      candidates.push({ fullPath, mtimeMs: stat.mtimeMs })
    } catch {
      // Ignore files deleted concurrently.
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

  let deletedCount = 0
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i]
    if (keepSet.has(item.fullPath)) {
      continue
    }

    const isExpired = nowMs - item.mtimeMs > maxAgeMs
    const exceedsMaxCount = i >= maxFiles

    if (isExpired || exceedsMaxCount) {
      try {
        await fs.unlink(item.fullPath)
        deletedCount++
      } catch {
        // Ignore locked files (e.g. currently open in another app on Windows).
      }
    }
  }

  return deletedCount
}

/**
 * Builds the OS-specific command plan(s) to place file references onto the
 * native system clipboard (CF_HDROP on Windows, NSPasteboard file URLs on
 * macOS, text/uri-list or x-special/gnome-copied-files on Linux).
 */
export function buildOsClipboardCommands(
  filePaths: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
): SpawnCommandSpec[] {
  if (filePaths.length === 0) {
    throw new FileClipboardError('EMPTY_PATHS', 'At least one file path is required to copy to clipboard.')
  }

  // Resolve with target-platform path semantics so cross-platform command
  // builders remain deterministic regardless of the host OS running unit tests.
  const resolvedPaths = filePaths.map((p) => (platform === 'win32' ? path.win32.resolve(p) : path.posix.resolve(p)))

  if (platform === 'win32') {
    // ⚠️ INVARIANT: Clipboard.SetFileDropList requires -STA for OLE access.
    // Pass paths as UTF-16 JSON via environment variable rather than inline
    // PowerShell literals to prevent wildcard expansion, quote injection, and
    // OEM stdin codepage corruption on Unicode paths. Wrapping in @($paths)
    // prevents PowerShell 5.1 ConvertFrom-Json from unwrapping 1-item arrays.
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.Windows.Forms',
      '$list = New-Object System.Collections.Specialized.StringCollection',
      '$paths = $env:STACKR_CLIPBOARD_PATHS | ConvertFrom-Json',
      'foreach ($p in @($paths)) { [void]$list.Add([string]$p) }',
      '[System.Windows.Forms.Clipboard]::SetFileDropList($list)',
    ].join('; ')

    return [
      {
        command: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
        env: { ...env, STACKR_CLIPBOARD_PATHS: JSON.stringify(resolvedPaths) },
        timeoutMs,
      },
    ]
  }

  if (platform === 'darwin') {
    // Use AppKit NSPasteboard.writeObjects via JXA so both single and multiple
    // file URLs paste cleanly into Finder, Chrome, and Gemini without AppleScript
    // string escaping hazards.
    const jxaScript = [
      "ObjC.import('AppKit');",
      "const raw = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('STACKR_CLIPBOARD_PATHS'));",
      'const paths = JSON.parse(raw);',
      'const urls = $.NSMutableArray.alloc.init;',
      'for (const p of paths) { urls.addObject($.NSURL.fileURLWithPath(p)); }',
      'const pb = $.NSPasteboard.generalPasteboard;',
      'pb.clearContents;',
      "if (!pb.writeObjects(urls)) { throw new Error('NSPasteboard.writeObjects returned false'); }",
    ].join(' ')

    return [
      {
        command: 'osascript',
        args: ['-l', 'JavaScript', '-e', jxaScript],
        env: { ...env, STACKR_CLIPBOARD_PATHS: JSON.stringify(resolvedPaths) },
        timeoutMs,
      },
    ]
  }

  if (platform === 'linux') {
    const hasWayland = Boolean(env.WAYLAND_DISPLAY)
    const hasX11 = Boolean(env.DISPLAY)

    if (!hasWayland && !hasX11) {
      throw new FileClipboardError(
        'HEADLESS_OR_UNSUPPORTED',
        'No graphical display server (WAYLAND_DISPLAY or DISPLAY) detected.',
      )
    }

    const uris = resolvedPaths.map((p) => toPosixFileUrl(p))
    const uriListPayload = `${uris.join('\r\n')}\r\n`
    const commands: SpawnCommandSpec[] = []

    if (hasWayland) {
      commands.push({
        command: 'wl-copy',
        args: ['--type', 'text/uri-list'],
        env,
        stdinText: uriListPayload,
        detachAfterExit: true,
        timeoutMs,
      })
    }

    if (hasX11) {
      const desktop = (env.XDG_CURRENT_DESKTOP ?? '').toLowerCase()
      const useGnomeFormat = /gnome|cinnamon|xfce|mate/.test(desktop)
      commands.push({
        command: 'xclip',
        args: ['-selection', 'clipboard', '-t', useGnomeFormat ? 'x-special/gnome-copied-files' : 'text/uri-list'],
        env,
        stdinText: useGnomeFormat ? `copy\n${uris.join('\n')}` : uriListPayload,
        detachAfterExit: true,
        timeoutMs,
      })
    }

    return commands
  }

  throw new FileClipboardError('UNSUPPORTED_PLATFORM', `OS file clipboard is not supported on platform "${platform}".`)
}

/**
 * Copies one or more existing files onto the OS file clipboard so the user can
 * paste them directly into File Explorer, Finder, Desktop, or AI web chats.
 */
export async function copyFilesToOsClipboard(filePaths: string[], options: OsClipboardOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const runner = options.runner ?? runSpawnCommand
  const commands = buildOsClipboardCommands(filePaths, platform, env, options.timeoutMs)

  let lastError: unknown
  let missingToolCount = 0

  for (const spec of commands) {
    try {
      await runner(spec)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        missingToolCount++
        continue
      }
      if (error instanceof FileClipboardError) {
        throw error
      }
      throw new FileClipboardError(
        'COMMAND_FAILED',
        `Clipboard helper "${spec.command}" failed: ${error instanceof Error ? error.message : String(error)}`,
        error,
      )
    }
  }

  if (missingToolCount === commands.length) {
    const names = commands.map((c) => c.command).join(' or ')
    throw new FileClipboardError('MISSING_TOOL', `Required OS clipboard tool not found (${names}).`, lastError)
  }

  throw new FileClipboardError(
    'COMMAND_FAILED',
    `Failed to copy file(s) to OS clipboard: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    lastError,
  )
}

function runSpawnCommand(spec: SpawnCommandSpec): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeoutMs = spec.timeoutMs ?? DEFAULT_CLIPBOARD_TIMEOUT_MS
    let settled = false
    let stderrOutput = ''

    const child = spawn(spec.command, spec.args, {
      env: spec.env,
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    })

    const finish = (err?: unknown): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (spec.detachAfterExit) {
        // Detach stderr so background clipboard daemons (xclip/wl-copy) do not
        // keep the VS Code extension host event loop waiting.
        child.stderr?.destroy()
        child.unref()
      }
      if (err) {
        reject(err)
      } else {
        resolve()
      }
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      finish(new Error(`Timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrOutput += chunk.toString()
    })

    child.on('error', (err) => {
      finish(err)
    })

    // Listen to 'exit' when detachAfterExit is true because xclip/wl-copy fork
    // a daemon that keeps stderr open indefinitely; 'exit' fires as soon as
    // the parent process finishes handing off the clipboard selection.
    const completionEvent = spec.detachAfterExit ? 'exit' : 'close'
    child.on(completionEvent, (code) => {
      if (code === 0) {
        finish()
      } else {
        const detail = stderrOutput.trim()
        finish(new Error(detail || `Exited with code ${code ?? 'unknown'}`))
      }
    })

    if (spec.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Swallow EPIPE if child exited early; exit/error handler will report it.
      })
      child.stdin.end(spec.stdinText, 'utf8')
    } else {
      child.stdin?.end()
    }
  })
}

async function cleanupFilesSilently(filePaths: string[]): Promise<void> {
  await Promise.all(
    filePaths.map(async (p) => {
      try {
        await fs.unlink(p)
      } catch {
        // Ignore cleanup errors.
      }
    }),
  )
}

function toPosixFileUrl(posixAbsPath: string): string {
  const normalized = posixAbsPath.startsWith('/') ? posixAbsPath : `/${posixAbsPath}`
  return `file://${normalized.split('/').map(encodeURIComponent).join('/')}`
}
