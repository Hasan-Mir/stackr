import * as assert from 'assert'
import * as vscode from 'vscode'

import { StagedFile } from '../../models'
import { formatMissingFilesSummary, partitionAccessibleFiles } from '../../utils'

function makeStagedFile(filePath: string, label: string, isPinned = false): StagedFile {
  return {
    type: 'file',
    uri: vscode.Uri.file(filePath),
    label,
    isPinned,
  }
}

suite('Missing & Deleted Files Handling Test Suite', () => {
  test('partitionAccessibleFiles separates existing files from missing entries and preserves order', async () => {
    const files = [
      makeStagedFile('/ws/a.ts', 'a.ts'),
      makeStagedFile('/ws/deleted.ts', 'deleted.ts'),
      makeStagedFile('/ws/b.ts', 'b.ts'),
      makeStagedFile('/ws/replaced-with-dir.ts', 'replaced-with-dir.ts'),
      makeStagedFile('/ws/c.ts', 'c.ts'),
    ]

    const result = await partitionAccessibleFiles(files, {
      concurrency: 2,
      statFn: async (uri) => {
        if (uri.fsPath.endsWith('deleted.ts')) {
          throw new Error('FileNotFound')
        }
        if (uri.fsPath.endsWith('replaced-with-dir.ts')) {
          return { type: vscode.FileType.Directory }
        }
        return { type: vscode.FileType.File }
      },
    })

    assert.deepStrictEqual(
      result.accessible.map((f) => f.label),
      ['a.ts', 'b.ts', 'c.ts'],
    )
    assert.deepStrictEqual(
      result.missing.map((f) => f.label),
      ['deleted.ts', 'replaced-with-dir.ts'],
    )
  })

  test('partitionAccessibleFiles returns empty partitions when cancelled', async () => {
    const files = [makeStagedFile('/ws/a.ts', 'a.ts'), makeStagedFile('/ws/b.ts', 'b.ts')]
    const cts = new vscode.CancellationTokenSource()
    cts.cancel()

    const result = await partitionAccessibleFiles(files, {
      token: cts.token,
      statFn: async () => ({ type: vscode.FileType.File }),
    })

    cts.dispose()
    assert.deepStrictEqual(result.accessible, [])
    assert.deepStrictEqual(result.missing, [])
  })

  test('partitionAccessibleFiles handles empty input without invoking statFn', async () => {
    let calls = 0
    const result = await partitionAccessibleFiles([], {
      statFn: async () => {
        calls++
        return { type: vscode.FileType.File }
      },
    })
    assert.strictEqual(calls, 0)
    assert.deepStrictEqual(result, { accessible: [], missing: [] })
  })

  test('formatMissingFilesSummary lists up to maxNames and summarizes overflow', () => {
    const one = [makeStagedFile('/ws/indexedDB.ts', 'indexedDB.ts')]
    assert.strictEqual(formatMissingFilesSummary(one), 'indexedDB.ts')

    const five = [
      makeStagedFile('/ws/a.ts', 'a.ts'),
      makeStagedFile('/ws/b.ts', 'b.ts'),
      makeStagedFile('/ws/c.ts', 'c.ts'),
      makeStagedFile('/ws/d.ts', 'd.ts'),
      makeStagedFile('/ws/e.ts', 'e.ts'),
    ]
    assert.strictEqual(formatMissingFilesSummary(five), 'a.ts, b.ts, c.ts (+2 more)')
  })
})
