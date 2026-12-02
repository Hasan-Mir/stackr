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
  const files = provider.getFiles()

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

      // Only clear the stack after the clipboard operation succeeds so a
      // failed or empty copy never causes accidental loss of staged files.
      if (copyMode === 'txtFile') {
        const copiedPath = await ClipboardOps.copyAsTxtFile(content, {
          label: `${accessible.length} file(s)`,
          trackName,
        })
        if (copiedPath) {
          provider.clear()
          notifyRemainingMissingAfterClear(missing, provider)
        }
        return
      }

      if (!vscode.env.clipboard) {
        throw new Error('Clipboard API unavailable in this environment')
      }

      await vscode.env.clipboard.writeText(content)
      provider.clear()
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
  // Unpinned missing files were already cleared by provider.clear(); only
  // offer "Remove from Stack" if pinned missing files remain in the track.
  const pinnedMissing = missing.filter((f) => f.isPinned)
  if (pinnedMissing.length > 0) {
    notifyMissingFiles(pinnedMissing, provider, { offerRemove: true })
  } else {
    notifyMissingFiles(missing, provider, { offerRemove: false })
  }
}
