import * as vscode from 'vscode'

import { StackProvider } from '../providers'
import { ClipboardOps, ErrorHandler, notifyMissingFiles, partitionAccessibleFiles } from '../utils'
import { generateContext } from './copy-all'
import { Command, CommandDependencies } from './types'

export function getCopyAndClearCommands(deps: CommandDependencies): Command[] {
  return [
    {
      id: 'aiContextStacker.copyAndClear',
      execute: ErrorHandler.safeExecute('Copy and Clear', async () => {
        await handleCopyAndClear(deps.services.stackProvider)
      }),
    },
  ]
}

async function handleCopyAndClear(provider: StackProvider): Promise<void> {
  // Refuse clearing while Pinned Only filter is active so hidden unpinned files that were
  // never included in the copied context are not silently deleted.
  if (provider.hasActiveFilters) {
    void vscode.window.showWarningMessage(
      'Disable the "Pinned Only" filter before using Copy and Clear, or use Copy Stack instead.',
    )
    return
  }

  const files = [...provider.getFiles()]

  if (files.length === 0) {
    void vscode.window.showInformationMessage('Context stack is empty.')
    return
  }

  const copyMode = ClipboardOps.getDefaultCopyMode()
  const trackName = provider.getActiveTrackName()

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Copying & Clearing Stack...',
      cancellable: true,
    },
    async (_, token) => {
      const { accessible, missing } = await partitionAccessibleFiles(files, { token })
      if (token.isCancellationRequested) {
        return
      }

      if (accessible.length === 0) {
        notifyMissingFiles(missing, provider, { allMissing: true })
        return
      }

      const content = await generateContext(accessible, token)

      if (content === undefined) {
        return
      }

      if (content.trim().length === 0) {
        void vscode.window.showWarningMessage('Selected content is empty.')
        return
      }

      // Only remove unpinned files from the snapshotted list after the clipboard operation
      // succeeds so a failed copy or concurrently staged files are never lost.
      const unpinnedToClear = files.filter((f) => !f.isPinned)

      if (copyMode === 'txtFile') {
        const copiedPath = await ClipboardOps.copyAsTxtFile(content, {
          label: `${accessible.length} file(s)`,
          trackName,
        })
        if (copiedPath) {
          if (unpinnedToClear.length > 0) {
            await provider.removeFiles(unpinnedToClear)
          }
          notifyRemainingMissingAfterClear(missing, provider)
        }
        return
      }

      if (!vscode.env.clipboard) {
        throw new Error('Clipboard API unavailable in this environment')
      }

      await vscode.env.clipboard.writeText(content)
      if (unpinnedToClear.length > 0) {
        await provider.removeFiles(unpinnedToClear)
      }
      void vscode.window.showInformationMessage(`Copied and cleared ${accessible.length} file(s)`)
      notifyRemainingMissingAfterClear(missing, provider)
    },
  )
}

function notifyRemainingMissingAfterClear(
  missing: ReturnType<StackProvider['getFiles']>,
  provider: StackProvider,
): void {
  if (missing.length === 0) {
    return
  }
  // Unpinned missing files were already removed by provider.removeFiles(unpinnedToClear);
  // only offer "Remove from Stack" if pinned missing files remain in the track.
  const pinnedMissing = missing.filter((f) => f.isPinned)
  if (pinnedMissing.length > 0) {
    notifyMissingFiles(pinnedMissing, provider, { offerRemove: true })
  } else {
    notifyMissingFiles(missing, provider, { offerRemove: false })
  }
}
