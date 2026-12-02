import * as vscode from 'vscode'

import { StagedFile } from '../models'
import { StackProvider } from '../providers'
import {
  ClipboardOps,
  ContentFormatter,
  DEFAULT_MAX_CHUNK_BYTES,
  ErrorHandler,
  FormatOptions,
  LARGE_EXPORT_WARNING_BYTES,
  notifyMissingFiles,
  partitionAccessibleFiles,
  TokenEstimator,
} from '../utils'
import { Command, CommandDependencies } from './types'

export function getCopyAllCommands(deps: CommandDependencies): Command[] {
  return [
    {
      id: 'aiContextStacker.copyAll',
      execute: ErrorHandler.safeExecute('Copy All Files', async () => {
        await handleCopyAll(deps.services.stackProvider)
      }),
    },
    {
      id: 'aiContextStacker.copyAsTxtFile',
      execute: ErrorHandler.safeExecute('Copy Stack as .txt File', async () => {
        await handleCopyAsTxtFile(deps.services.stackProvider)
      }),
    },
    {
      id: 'aiContextStacker.copyAsSplitTxtFiles',
      execute: ErrorHandler.safeExecute('Copy Stack as Split .txt Files', async () => {
        await handleCopyAsSplitTxtFiles(deps.services.stackProvider)
      }),
    },
    {
      id: 'aiContextStacker.copyContextMap',
      execute: ErrorHandler.safeExecute('Copy Context Map', async () => {
        await handleCopyContextMap(deps.services.stackProvider)
      }),
    },
  ]
}

async function handleCopyAll(provider: StackProvider): Promise<void> {
  if (ClipboardOps.getDefaultCopyMode() === 'txtFile') {
    await handleCopyAsTxtFile(provider)
    return
  }

  const files = provider.getFiles() as StagedFile[]

  if (files.length === 0) {
    void vscode.window.showInformationMessage('Context stack is empty.')
    return
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Building AI Context...',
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

      const result = await generateContext(accessible, token)

      if (result !== undefined) {
        const copied = await ClipboardOps.copyText(result, `${accessible.length} files`, () => {
          void vscode.commands.executeCommand('aiContextStacker.statusBar.showSuccess')
        })
        if (copied) {
          notifyMissingFiles(missing, provider)
          notifyIfLargeContext(result)
        }
      }
    },
  )
}

async function handleCopyAsTxtFile(provider: StackProvider): Promise<void> {
  const files = provider.getFiles() as StagedFile[]

  if (files.length === 0) {
    void vscode.window.showInformationMessage('Context stack is empty.')
    return
  }

  const trackName = provider.getActiveTrackName()

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Building .txt Context File...',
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

      const result = await generateContext(accessible, token)

      if (result !== undefined) {
        const filePath = await ClipboardOps.copyAsTxtFile(result, {
          label: `${accessible.length} files`,
          trackName,
          onSuccess: () => {
            void vscode.commands.executeCommand('aiContextStacker.statusBar.showSuccess')
          },
        })
        if (filePath) {
          notifyMissingFiles(missing, provider)
          notifyIfLargeContext(result)
        }
      }
    },
  )
}

async function handleCopyAsSplitTxtFiles(provider: StackProvider): Promise<void> {
  const files = provider.getFiles() as StagedFile[]

  if (files.length === 0) {
    void vscode.window.showInformationMessage('Context stack is empty.')
    return
  }

  const trackName = provider.getActiveTrackName()
  const cfg = vscode.workspace.getConfiguration('aiContextStacker')
  const configuredMaxChunkBytes = cfg.get<number>('export.maxChunkBytes', DEFAULT_MAX_CHUNK_BYTES)
  const maxChunkBytes = configuredMaxChunkBytes > 0 ? configuredMaxChunkBytes : DEFAULT_MAX_CHUNK_BYTES

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Building Split .txt Context Files...',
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

      const result = await ContentFormatter.formatChunks(accessible, {
        token,
        preset: 'splitChunks',
        maxChunkBytes,
      })

      if (token.isCancellationRequested) {
        return
      }

      if (result.chunks.length === 0) {
        void vscode.window.showWarningMessage('No files matched for split .txt clipboard copy.')
        return
      }

      const filePaths = await ClipboardOps.copyChunksAsTxtFiles(result.chunks, {
        label: `${result.totalIncludedFiles} files`,
        trackName,
        onSuccess: () => {
          void vscode.commands.executeCommand('aiContextStacker.statusBar.showSuccess')
        },
      })
      if (filePaths) {
        notifyMissingFiles(missing, provider)
      }
    },
  )
}

function notifyIfLargeContext(content: string): void {
  const byteLength = Buffer.byteLength(content, 'utf8')
  if (byteLength <= LARGE_EXPORT_WARNING_BYTES) {
    return
  }

  const sizeKB = (byteLength / 1024).toFixed(1)
  const tokensLabel = TokenEstimator.format(TokenEstimator.measure(content))
  const copySplitAction = 'Copy as Split .txt Files'
  const splitAction = 'Export as Split Chunks...'
  const sourceOnlyAction = 'Export Source Only...'

  void vscode.window
    .showWarningMessage(
      `Copied context is ${sizeKB} KB (${tokensLabel}), which may be truncated by LLM single-file attachment limits (~150 KB).`,
      copySplitAction,
      splitAction,
      sourceOnlyAction,
    )
    .then((selection) => {
      if (selection === copySplitAction) {
        void vscode.commands.executeCommand('aiContextStacker.copyAsSplitTxtFiles')
      } else if (selection === splitAction) {
        void vscode.commands.executeCommand('aiContextStacker.exportStackText', 'splitChunks')
      } else if (selection === sourceOnlyAction) {
        void vscode.commands.executeCommand('aiContextStacker.exportStackText', 'sourceOnly')
      }
    })
}

async function handleCopyContextMap(provider: StackProvider): Promise<void> {
  const files = provider.getFiles() as StagedFile[]

  if (files.length === 0) {
    void vscode.window.showInformationMessage('Context stack is empty.')
    return
  }

  const cts = new vscode.CancellationTokenSource()
  try {
    const { accessible, missing } = await partitionAccessibleFiles(files, { token: cts.token })
    if (cts.token.isCancellationRequested) {
      return
    }

    if (accessible.length === 0) {
      notifyMissingFiles(missing, provider, { allMissing: true })
      return
    }

    const result = await generateContext(accessible, cts.token, {
      forceTree: true,
      skipContents: true,
    })

    if (result !== undefined) {
      const copied = await ClipboardOps.copyText(
        result.trimEnd() + '\n',
        `Context Map (${accessible.length} files)`,
        () => {
          void vscode.commands.executeCommand('aiContextStacker.statusBar.showSuccess')
        },
      )
      if (copied) {
        notifyMissingFiles(missing, provider)
      }
    }
  } finally {
    cts.dispose()
  }
}

export async function generateContext(
  files: StagedFile[],
  token: vscode.CancellationToken,
  extraOpts: Omit<FormatOptions, 'token'> = {},
): Promise<string | undefined> {
  let finalOutput = ''

  for await (const chunk of ContentFormatter.formatStream(files, { ...extraOpts, token })) {
    if (token.isCancellationRequested) return undefined
    finalOutput += chunk
  }

  return token.isCancellationRequested ? undefined : finalOutput
}
