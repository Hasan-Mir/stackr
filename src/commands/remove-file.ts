import * as vscode from 'vscode'

import { StackTreeItem, StagedFile } from '../models'
import { getDescendantFiles } from '../services'
import { ErrorHandler, formatMissingFilesSummary, partitionAccessibleFiles } from '../utils'
import { Command, CommandDependencies } from './types'

export function getRemoveFileCommands(deps: CommandDependencies): Command[] {
  return [
    {
      id: 'aiContextStacker.removeFile',
      execute: (item?: StackTreeItem, selectedItems?: StackTreeItem[]) => {
        let targets: StackTreeItem[] = []

        if (selectedItems && selectedItems.length > 0) {
          targets = selectedItems
        } else if (item) {
          targets = [item]
        } else {
          targets = [...deps.views.filesView.selection]
        }

        if (targets.length === 0) {
          if (!item) vscode.window.showWarningMessage('Please select files to remove.')
          return
        }

        const filesToRemove = resolveFilesToRemove(targets)
        if (filesToRemove.length === 0) {
          return
        }

        deps.services.stackProvider.removeFiles(filesToRemove)
        vscode.window.setStatusBarMessage(`Removed ${filesToRemove.length} files.`, 2000)
      },
    },
    {
      id: 'aiContextStacker.removeMissingFiles',
      execute: ErrorHandler.safeExecute('Remove Missing Files', async () => {
        const { stackProvider: provider, trackManager } = deps.services
        // Inspect the full active track (not filtered getFiles()) so deleted unpinned files
        // are still detected and cleaned up while Pinned Only mode is active.
        const targetTrack = trackManager.getActiveTrack()
        const targetTrackId = targetTrack.id
        const files = [...targetTrack.files]
        if (files.length === 0) {
          void vscode.window.showInformationMessage('Context stack is empty.')
          return
        }

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Checking for missing files...',
            cancellable: true,
          },
          async (_, token) => {
            const { missing } = await partitionAccessibleFiles(files, { token })
            if (token.isCancellationRequested || trackManager.getActiveTrack().id !== targetTrackId) {
              return
            }

            if (missing.length === 0) {
              void vscode.window.showInformationMessage('No missing or deleted files found in the active stack.')
              return
            }

            await provider.removeFiles(missing)
            const noun = missing.length === 1 ? 'file' : 'files'
            const summary = formatMissingFilesSummary(missing)
            void vscode.window.showInformationMessage(
              `Removed ${missing.length} missing ${noun} from stack (${summary}).`,
            )
          },
        )
      }),
    },
  ]
}

function resolveFilesToRemove(items: StackTreeItem[]): StagedFile[] {
  const fileMap = new Map<string, StagedFile>()

  for (const item of items) {
    const descendants = getDescendantFiles(item)
    descendants.forEach((f) => {
      if (f.uri.scheme !== 'ai-stack') {
        fileMap.set(f.uri.toString(), f)
      }
    })
  }

  return Array.from(fileMap.values())
}
