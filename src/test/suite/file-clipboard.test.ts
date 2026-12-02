import * as assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import {
  buildOsClipboardCommands,
  buildUniqueTxtFileName,
  copyFilesToOsClipboard,
  FileClipboardError,
  getDefaultTempClipboardDir,
  pruneTempTxtFiles,
  sanitizeClipboardFileStem,
  SpawnCommandSpec,
  writeTempTxtFiles,
} from '../../utils'

suite('File Clipboard (.txt) Test Suite', () => {
  suite('Filename Sanitization & Uniqueness', () => {
    test('sanitizeClipboardFileStem normalizes spaces, invalid chars, and reserved Windows names', () => {
      assert.strictEqual(sanitizeClipboardFileStem('Auth Refactor #12'), 'auth-refactor-#12')
      assert.strictEqual(sanitizeClipboardFileStem('  My: Bad/Track*Name?  '), 'my-bad-track-name')
      assert.strictEqual(sanitizeClipboardFileStem('...leading---dots...'), 'leading-dots')
      assert.strictEqual(sanitizeClipboardFileStem(''), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('   '), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('CON'), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('CON.v2'), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('aux.service'), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('nul'), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('nul.test'), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('COM1'), 'stackr-context')
      assert.strictEqual(sanitizeClipboardFileStem('lpt9'), 'stackr-context')

      const longStem = sanitizeClipboardFileStem('a'.repeat(100))
      assert.ok(longStem.length <= 48, `Expected stem <= 48 chars, got ${longStem.length}`)

      const dottedTrunc = sanitizeClipboardFileStem(`${'a'.repeat(47)}.b`)
      assert.ok(!dottedTrunc.endsWith('.'), `Expected no trailing dot after truncation, got "${dottedTrunc}"`)
    })

    test('buildUniqueTxtFileName formats single and multi-part names deterministically', () => {
      const fixedDate = new Date(2026, 11, 2, 9, 5, 7) // 2026-12-02 09:05:07 local
      const single = buildUniqueTxtFileName('Feature Auth', { now: fixedDate, randomSuffix: 'a1b2c3' })
      assert.strictEqual(single, 'feature-auth-20261202-090507-a1b2c3.txt')

      const part = buildUniqueTxtFileName('Feature Auth', {
        now: fixedDate,
        randomSuffix: 'a1b2c3',
        partNumber: 2,
        totalParts: 3,
      })
      assert.strictEqual(part, 'feature-auth-20261202-090507-a1b2c3-part2-of-3.txt')

      const paddedPart = buildUniqueTxtFileName('Feature Auth', {
        now: fixedDate,
        randomSuffix: 'a1b2c3',
        partNumber: 2,
        totalParts: 12,
      })
      assert.strictEqual(paddedPart, 'feature-auth-20261202-090507-a1b2c3-part02-of-12.txt')
    })

    test('buildUniqueTxtFileName produces distinct names across repeated calls at same timestamp', () => {
      const fixedDate = new Date(2026, 11, 2, 9, 5, 7)
      const seen = new Set<string>()
      for (let i = 0; i < 20; i++) {
        seen.add(buildUniqueTxtFileName('Main', { now: fixedDate }))
      }
      assert.strictEqual(seen.size, 20)
    })

    test('getDefaultTempClipboardDir scopes subdir per UID on POSIX', () => {
      const dir = getDefaultTempClipboardDir()
      if (typeof process.getuid === 'function') {
        assert.ok(
          dir.endsWith(`stackr-clipboard-${process.getuid()}`),
          `Expected UID-scoped dir on POSIX, got "${dir}"`,
        )
      } else {
        assert.ok(dir.endsWith('stackr-clipboard'))
      }
    })
  })

  suite('Temp File Writing & Retention Pruning', () => {
    let tempDir: string

    setup(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stackr-clip-test-'))
    })

    teardown(async () => {
      await fs.rm(tempDir, { recursive: true, force: true })
    })

    test('writeTempTxtFiles creates unique UTF-8 .txt files on repeated invocations', async () => {
      const fixedDate = new Date(2026, 11, 2, 10, 0, 0)
      const first = await writeTempTxtFiles([{ content: 'hello فارسی\n' }], {
        trackName: 'Main Track',
        tempDir,
        now: fixedDate,
        skipPrune: true,
      })
      const second = await writeTempTxtFiles([{ content: 'second copy\n' }], {
        trackName: 'Main Track',
        tempDir,
        now: fixedDate,
        skipPrune: true,
      })

      assert.strictEqual(first.length, 1)
      assert.strictEqual(second.length, 1)
      assert.notStrictEqual(first[0], second[0], 'Each copy must create a brand-new filename')
      assert.strictEqual(await fs.readFile(first[0], 'utf8'), 'hello فارسی\n')
      assert.strictEqual(await fs.readFile(second[0], 'utf8'), 'second copy\n')
    })

    test('writeTempTxtFiles rejects a symlinked tempDir', async () => {
      const realTarget = path.join(tempDir, 'real')
      const linkDir = path.join(tempDir, 'link')
      await fs.mkdir(realTarget)
      try {
        await fs.symlink(realTarget, linkDir)
      } catch {
        // Symlink creation may require elevated privileges on some Windows setups.
        return
      }

      await assert.rejects(() => writeTempTxtFiles([{ content: 'x' }], { tempDir: linkDir, skipPrune: true }))
    })

    test('writeTempTxtFiles tightens overly permissive POSIX tempDir mode to 0700', async () => {
      if (typeof process.getuid !== 'function') {
        return
      }
      const subDir = path.join(tempDir, 'permissive')
      await fs.mkdir(subDir, { mode: 0o755 })
      await fs.chmod(subDir, 0o755)

      const [written] = await writeTempTxtFiles([{ content: 'secret' }], { tempDir: subDir, skipPrune: true })
      const dirStat = await fs.lstat(subDir)
      const fileStat = await fs.lstat(written)
      assert.strictEqual(dirStat.mode & 0o777, 0o700)
      assert.strictEqual(fileStat.mode & 0o777, 0o600)
    })

    test('writeTempTxtFiles retries cleanly on EEXIST collision without leaving partial batch files', async () => {
      const fixedDate = new Date(2026, 11, 2, 10, 0, 0)
      const collidingName = buildUniqueTxtFileName('Batch', {
        now: fixedDate,
        randomSuffix: 'dup001',
        partNumber: 2,
        totalParts: 2,
      })
      await fs.writeFile(path.join(tempDir, collidingName), 'existing', 'utf8')

      const suffixes = ['dup001', 'fresh2']
      let idx = 0
      const paths = await writeTempTxtFiles(
        [
          { content: 'part 1', partNumber: 1, totalParts: 2 },
          { content: 'part 2', partNumber: 2, totalParts: 2 },
        ],
        {
          trackName: 'Batch',
          tempDir,
          now: fixedDate,
          randomHex: () => suffixes[idx++] ?? 'fallback',
          skipPrune: true,
        },
      )

      assert.strictEqual(paths.length, 2)
      assert.ok(paths[0].includes('fresh2-part1-of-2.txt'))
      assert.ok(paths[1].includes('fresh2-part2-of-2.txt'))

      // Ensure the aborted part 1 from the colliding attempt was cleaned up
      const dirFiles = await fs.readdir(tempDir)
      assert.ok(!dirFiles.some((f) => f.includes('dup001-part1-of-2.txt')))
    })

    test('writeTempTxtFiles throws EMPTY_PATHS when given no entries', async () => {
      await assert.rejects(
        () => writeTempTxtFiles([], { tempDir }),
        (err: unknown) => err instanceof FileClipboardError && err.code === 'EMPTY_PATHS',
      )
    })

    test(
      'pruneTempTxtFiles removes expired and excess .txt files while preserving keepPaths and non-txt files',
      async () => {
        const nowMs = Date.now()
        const oldFile = path.join(tempDir, 'old.txt')
        const midFile = path.join(tempDir, 'mid.txt')
        const recentFile = path.join(tempDir, 'recent.txt')
        const keepOldFile = path.join(tempDir, 'keep-old.txt')
        const nonTxtFile = path.join(tempDir, 'notes.md')

        await fs.writeFile(oldFile, 'old', 'utf8')
        await fs.writeFile(midFile, 'mid', 'utf8')
        await fs.writeFile(recentFile, 'recent', 'utf8')
        await fs.writeFile(keepOldFile, 'keep', 'utf8')
        await fs.writeFile(nonTxtFile, 'markdown', 'utf8')

        const twoDaysAgo = new Date(nowMs - 48 * 60 * 60 * 1000)
        const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000)
        const oneMinuteAgo = new Date(nowMs - 60 * 1000)

        await fs.utimes(oldFile, twoDaysAgo, twoDaysAgo)
        await fs.utimes(keepOldFile, twoDaysAgo, twoDaysAgo)
        await fs.utimes(midFile, twoHoursAgo, twoHoursAgo)
        await fs.utimes(recentFile, oneMinuteAgo, oneMinuteAgo)

        const deleted = await pruneTempTxtFiles(tempDir, {
          maxAgeMs: 24 * 60 * 60 * 1000,
          maxFiles: 1,
          keepPaths: [keepOldFile],
          nowMs,
        })

        assert.strictEqual(deleted, 2, 'Should delete old.txt (expired) and mid.txt (over maxFiles)')
        const remaining = (await fs.readdir(tempDir)).sort()
        assert.deepStrictEqual(remaining, ['keep-old.txt', 'notes.md', 'recent.txt'])
      },
    )

    test('pruneTempTxtFiles ignores symlinks and handles missing directories safely', async () => {
      const targetFile = path.join(tempDir, 'outside.txt')
      await fs.writeFile(targetFile, 'important', 'utf8')
      const subDir = path.join(tempDir, 'sub')
      await fs.mkdir(subDir)
      const linkPath = path.join(subDir, 'link.txt')
      try {
        await fs.symlink(targetFile, linkPath)
        const deleted = await pruneTempTxtFiles(subDir, { maxAgeMs: 0, maxFiles: 0, nowMs: Date.now() + 10_000 })
        assert.strictEqual(deleted, 0)
        assert.strictEqual(await fs.readFile(targetFile, 'utf8'), 'important')
      } catch {
        // Symlink creation may require elevated privileges on some Windows setups; skip symlink assertion there.
      }

      const missingDeleted = await pruneTempTxtFiles(path.join(tempDir, 'does-not-exist'))
      assert.strictEqual(missingDeleted, 0)
    })
  })

  suite('Cross-Platform OS File Clipboard Commands', () => {
    test('builds Windows PowerShell -STA SetFileDropList command with JSON env paths', () => {
      const specs = buildOsClipboardCommands(['C:\\temp\\my file [1].txt'], 'win32', { PATH: 'C:\\Windows' })
      assert.strictEqual(specs.length, 1)
      assert.strictEqual(specs[0].command, 'powershell.exe')
      assert.ok(specs[0].args.includes('-STA'))
      assert.ok(specs[0].args.includes('-NoProfile'))
      assert.ok(specs[0].args.includes('-NonInteractive'))
      assert.ok(specs[0].args.some((a) => a.includes('SetFileDropList') && a.includes('@($paths)')))
      const parsed = JSON.parse(specs[0].env?.STACKR_CLIPBOARD_PATHS ?? '[]') as string[]
      assert.strictEqual(parsed.length, 1)
      assert.ok(parsed[0].endsWith('my file [1].txt'))
    })

    test('builds macOS osascript JXA NSPasteboard command with JSON env paths', () => {
      const specs = buildOsClipboardCommands(['/tmp/a b.txt', '/tmp/c.txt'], 'darwin', {})
      assert.strictEqual(specs.length, 1)
      assert.strictEqual(specs[0].command, 'osascript')
      assert.deepStrictEqual(specs[0].args.slice(0, 3), ['-l', 'JavaScript', '-e'])
      assert.ok(specs[0].args[3].includes('NSPasteboard'))
      assert.deepStrictEqual(JSON.parse(specs[0].env?.STACKR_CLIPBOARD_PATHS ?? '[]'), ['/tmp/a b.txt', '/tmp/c.txt'])
    })

    test('builds Linux Wayland + X11 fallback commands with encoded file:// URIs', () => {
      const specs = buildOsClipboardCommands(['/tmp/my file.txt'], 'linux', {
        WAYLAND_DISPLAY: 'wayland-0',
        DISPLAY: ':0',
        XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
      })
      assert.strictEqual(specs.length, 2)
      assert.strictEqual(specs[0].command, 'wl-copy')
      assert.strictEqual(specs[0].stdinText, 'file:///tmp/my%20file.txt\r\n')
      assert.strictEqual(specs[0].detachAfterExit, true)

      assert.strictEqual(specs[1].command, 'xclip')
      assert.ok(specs[1].args.includes('x-special/gnome-copied-files'))
      assert.strictEqual(specs[1].stdinText, 'copy\nfile:///tmp/my%20file.txt')
      assert.strictEqual(specs[1].detachAfterExit, true)
    })

    test('uses text/uri-list on non-GNOME Linux X11 desktops', () => {
      const specs = buildOsClipboardCommands(['/tmp/a.txt'], 'linux', {
        DISPLAY: ':0',
        XDG_CURRENT_DESKTOP: 'KDE',
      })
      assert.strictEqual(specs.length, 1)
      assert.strictEqual(specs[0].command, 'xclip')
      assert.ok(specs[0].args.includes('text/uri-list'))
      assert.strictEqual(specs[0].stdinText, 'file:///tmp/a.txt\r\n')
    })

    test('throws HEADLESS_OR_UNSUPPORTED on Linux without DISPLAY or WAYLAND_DISPLAY', () => {
      assert.throws(
        () => buildOsClipboardCommands(['/tmp/a.txt'], 'linux', {}),
        (err: unknown) => err instanceof FileClipboardError && err.code === 'HEADLESS_OR_UNSUPPORTED',
      )
    })

    test('copyFilesToOsClipboard falls back from missing wl-copy to xclip on Linux', async () => {
      const called: SpawnCommandSpec[] = []
      await copyFilesToOsClipboard(['/tmp/a.txt'], {
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0', XDG_CURRENT_DESKTOP: 'KDE' },
        runner: async (spec) => {
          called.push(spec)
          if (spec.command === 'wl-copy') {
            const err = new Error('spawn wl-copy ENOENT') as NodeJS.ErrnoException
            err.code = 'ENOENT'
            throw err
          }
        },
      })
      assert.deepStrictEqual(
        called.map((c) => c.command),
        ['wl-copy', 'xclip'],
      )
    })

    test('copyFilesToOsClipboard throws MISSING_TOOL when all helpers return ENOENT', async () => {
      await assert.rejects(
        () =>
          copyFilesToOsClipboard(['/tmp/a.txt'], {
            platform: 'linux',
            env: { DISPLAY: ':0' },
            runner: async () => {
              const err = new Error('ENOENT') as NodeJS.ErrnoException
              err.code = 'ENOENT'
              throw err
            },
          }),
        (err: unknown) => err instanceof FileClipboardError && err.code === 'MISSING_TOOL',
      )
    })

    test('copyFilesToOsClipboard wraps non-ENOENT failures as COMMAND_FAILED', async () => {
      await assert.rejects(
        () =>
          copyFilesToOsClipboard(['/tmp/a.txt'], {
            platform: 'win32',
            env: {},
            runner: async () => {
              throw new Error('Clipboard locked by another process')
            },
          }),
        (err: unknown) => err instanceof FileClipboardError && err.code === 'COMMAND_FAILED',
      )
    })
  })
})
