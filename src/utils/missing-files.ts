import * as path from 'path'
import * as vscode from 'vscode'

import { StagedFile } from '../models'
import { StackProvider } from '../providers'
import { Logger } from './logger'

export interface PartitionMissingOptions {
  token?: vscode.CancellationToken
  /** Injectable stat function for deterministic unit tests without disk I/O. */
  statFn?: (uri: vscode.Uri) => Promise<{ type: number }>
  concurrency?: number
}

export interface PartitionMissingResult {
  accessible: StagedFile[]
  missing: StagedFile[]
}

const DEFAULT_STAT_CONCURRENCY = 16

/**
 * Splits staged files into accessible regular files and missing/inaccessible
 * entries while preserving original ordering. Uses bounded concurrency so
 * large stacks stat quickly without exhausting OS file descriptors.
 */
export async function partitionAccessibleFiles(
  files: StagedFile[],
  options: PartitionMissingOptions = {},
): Promise<PartitionMissingResult> {
  if (files.length === 0) {
    return { accessible: [], missing: [] }
  }

  const statFn = options.statFn ?? ((uri: vscode.Uri) => vscode.workspace.fs.stat(uri))
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_STAT_CONCURRENCY)
  const flags = new Array<boolean>(files.length).fill(false)

  let nextIndex = 0
  const worker = async (): Promise<void> => {
    while (nextIndex < files.length) {
      if (options.token?.isCancellationRequested) {
        return
      }
      const idx = nextIndex++
      const file = files[idx]
      try {
        const stat = await statFn(file.uri)
        // A path deleted and recreated as a directory cannot be read as a file.
        flags[idx] = (stat.type & vscode.FileType.Directory) === 0
      } catch (error) {
        flags[idx] = false
        Logger.warn(`Missing or inaccessible staged file: ${file.uri.fsPath} (${(error as Error).message})`)
      }
    }
  }

  const workerCount = Math.min(concurrency, files.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  if (options.token?.isCancellationRequested) {
    return { accessible: [], missing: [] }
  }

  const accessible: StagedFile[] = []
  const missing: StagedFile[] = []

  for (let i = 0; i < files.length; i++) {
    if (flags[i]) {
      accessible.push(files[i])
    } else {
      missing.push(files[i])
    }
  }

  return { accessible, missing }
}

/**
 * Builds a concise human-readable list of missing filenames for notifications.
 */
export function formatMissingFilesSummary(missing: StagedFile[], maxNames = 3): string {
  const names = missing.slice(0, maxNames).map((f) => f.label || path.basename(f.uri.fsPath))
  const remaining = missing.length - names.length
  return remaining > 0 ? `${names.join(', ')} (+${remaining} more)` : names.join(', ')
}

/**
 * Displays a non-blocking warning listing deleted/missing staged files that
 * were skipped, with an optional one-click action to remove them from the stack
 * without silently destroying branch-switched tracks.
 */
export function notifyMissingFiles(
  missing: StagedFile[],
  provider?: StackProvider,
  options: { offerRemove?: boolean; allMissing?: boolean } = {},
): void {
  if (missing.length === 0) {
    return
  }

  const summary = formatMissingFilesSummary(missing)
  const noun = missing.length === 1 ? 'file' : 'files'
  const message = options.allMissing
    ? `All ${missing.length} staged ${noun} are missing or deleted (${summary}).`
    : `Skipped ${missing.length} missing/deleted ${noun} (${summary}).`

  const canOfferRemove = Boolean(provider) && options.offerRemove !== false
  if (!canOfferRemove || !provider) {
    void vscode.window.showWarningMessage(message)
    return
  }

  const removeAction = 'Remove from Stack'
  void vscode.window.showWarningMessage(message, removeAction).then(async (selection) => {
    if (selection === removeAction) {
      await provider.removeFiles(missing)
      vscode.window.setStatusBarMessage(`Removed ${missing.length} missing ${noun} from stack.`, 3000)
    }
  })
}
