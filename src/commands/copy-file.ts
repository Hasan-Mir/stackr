import * as path from 'path'
import * as vscode from 'vscode'

import { StackTreeItem, StagedFile } from '../models'
import { IgnoreManager, StackProvider } from '../providers'
import { ClipboardOps, Logger, notifyMissingFiles, partitionAccessibleFiles, SelectionResolver } from '../utils'
import { resolveTargets } from './add-file-context-menu'
import { generateContext } from './copy-all'
import { Command, CommandDependencies } from './types'

export function getCopyFileCommands(deps: CommandDependencies): Command[] {
  const { stackProvider, ignoreManager } = deps.services
  const { filesView } = deps.views
  return [
    {
      id: 'aiContextStacker.copyFile',
      execute: async (item?: StackTreeItem, nodes?: StackTreeItem[]) => {
        try {
          await executeStackCopy(item, nodes, stackProvider, filesView, ClipboardOps.getDefaultCopyMode() === 'txtFile')
        } catch (error) {
          Logger.error('Copy failed', error, true)
        }
      },
    },
    {
      id: 'aiContextStacker.copyFileAsTxtFile',
      execute: async (item?: StackTreeItem, nodes?: StackTreeItem[]) => {
        try {
          await executeStackCopy(item, nodes, stackProvider, filesView, true)
        } catch (error) {
          Logger.error('Copy as .txt file failed', error, true)
        }
      },
    },
    {
      id: 'aiContextStacker.copyExplorerContent',
      execute: async (clickedUri?: vscode.Uri, selectedUris?: vscode.Uri[]) => {
        try {
          await executeExplorerCopy(clickedUri, selectedUris, ignoreManager)
        } catch (error) {
          Logger.error('Explorer copy failed', error, true)
        }
      },
    },
  ]
}

async function executeStackCopy(
  item: StackTreeItem | undefined,
  nodes: StackTreeItem[] | undefined,
  provider: StackProvider,
  view: vscode.TreeView<StackTreeItem>,
  asTxtFile: boolean,
): Promise<void> {
  const files = SelectionResolver.resolve(item, nodes, view, provider)

  if (files.length === 0) {
    vscode.window.showInformationMessage('Context stack is empty.')
    return
  }

  const trackName = provider.getActiveTrackName()

  const copied = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: asTxtFile ? 'Building .txt file...' : 'Copying files...',
      cancellable: true,
    },
    async (_, token) => {
      const { accessible, missing } = await partitionAccessibleFiles(files, { token })
      if (token.isCancellationRequested) {
        return false
      }

      if (accessible.length === 0) {
        notifyMissingFiles(missing, provider, { allMissing: true })
        return false
      }

      const label = SelectionResolver.getFeedbackLabel(accessible, provider.getFiles().length)
      const content = await generateContext(accessible, token)
      if (content === undefined || token.isCancellationRequested) {
        return false
      }

      const ok = asTxtFile
        ? Boolean(await ClipboardOps.copyAsTxtFile(content, { label, trackName }))
        : await ClipboardOps.copyText(content, label)

      if (ok) {
        notifyMissingFiles(missing, provider)
      }
      return ok
    },
  )

  if (copied) {
    checkImplicitSelection(item, nodes, view)
  }
}

async function executeExplorerCopy(
  clickedUri: vscode.Uri | undefined,
  selectedUris: vscode.Uri[] | undefined,
  ignoreManager: IgnoreManager,
): Promise<void> {
  const targets = resolveTargets(clickedUri, selectedUris)
  if (targets.length === 0) {
    vscode.window.showWarningMessage('No selection found.')
    return
  }

  // Use IgnoreManager so Explorer folder copies respect .gitignore and normalized user excludes.
  const excludePattern = await ignoreManager.getExcludePatterns()

  const isMultiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Gathering files...',
      cancellable: true,
    },
    async (progress, token) => {
      const collectedFiles: StagedFile[] = []
      const seenUris = new Set<string>()
      const addUniqueFile = (uri: vscode.Uri): void => {
        const key = uri.toString()
        if (!seenUris.has(key)) {
          seenUris.add(key)
          collectedFiles.push(createStagedFile(uri, isMultiRoot))
        }
      }
      let processedCount = 0

      for (const target of targets) {
        if (token.isCancellationRequested) return

        if (processedCount % 5 === 0) {
          await new Promise((resolve) => setImmediate(resolve))
        }

        try {
          const stat = await vscode.workspace.fs.stat(target)

          if ((stat.type & vscode.FileType.Directory) !== 0) {
            progress.report({ message: `Scanning ${path.basename(target.fsPath)}...` })
            const folderFiles = await findFilesInFolder(target, excludePattern, token)

            for (const uri of folderFiles) {
              addUniqueFile(uri)
            }
          } else {
            addUniqueFile(target)
          }
        } catch (error) {
          Logger.warn(`Failed to access ${target.fsPath}: ${error}`)
        }

        processedCount++
      }

      if (token.isCancellationRequested) {
        return
      }

      if (collectedFiles.length === 0) {
        vscode.window.showWarningMessage('No files found to copy.')
        return
      }

      progress.report({ message: `Formatting ${collectedFiles.length} files...` })

      const content = await generateContext(collectedFiles, token)
      if (content === undefined || token.isCancellationRequested) {
        return
      }

      const label = `${collectedFiles.length} files from Explorer`
      if (ClipboardOps.getDefaultCopyMode() === 'txtFile') {
        const stem = targets.length === 1 ? path.basename(targets[0].fsPath) : 'explorer-selection'
        await ClipboardOps.copyAsTxtFile(content, { label, trackName: stem })
      } else {
        await ClipboardOps.copyText(content, label)
      }
    },
  )
}

function createStagedFile(uri: vscode.Uri, isMultiRoot: boolean): StagedFile {
  const relativePath = vscode.workspace.asRelativePath(uri, isMultiRoot)
  const segments = relativePath.split(/[/\\]/)

  return {
    type: 'file',
    uri: uri,
    label: path.basename(uri.fsPath),
    pathSegments: segments,
    isBinary: false,
    isPinned: false,
  }
}

async function findFilesInFolder(
  folder: vscode.Uri,
  excludePattern: string,
  token: vscode.CancellationToken,
): Promise<vscode.Uri[]> {
  const pattern = new vscode.RelativePattern(folder, '**/*')
  return await vscode.workspace.findFiles(pattern, excludePattern, undefined, token)
}

function checkImplicitSelection(
  item: StackTreeItem | undefined,
  nodes: StackTreeItem[] | undefined,
  view: vscode.TreeView<StackTreeItem>,
): void {
  const isImplicit = !item && (!nodes || nodes.length === 0) && view.selection.length === 0

  if (isImplicit) {
    vscode.window.setStatusBarMessage('Nothing selected. Copied entire stack.', 3000)
  }
}
