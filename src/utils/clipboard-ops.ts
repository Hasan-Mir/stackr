import * as path from 'path'
import * as vscode from 'vscode'

import { StagedFile } from '../models'
import { ContentFormatter } from './content-formatter'
import { PlannedChunk } from './export-planner'
import {
  copyFilesToOsClipboard,
  CopyMode,
  DEFAULT_TEMP_RETENTION_HOURS,
  FileClipboardError,
  writeTempTxtFiles,
} from './file-clipboard'
import { Logger } from './logger'
import { TokenEstimator } from './token-estimator'

export interface CopyAsTxtFileOptions {
  label: string
  trackName?: string
  onSuccess?: () => void
}

export class ClipboardOps {
  public static getDefaultCopyMode(): CopyMode {
    const mode = vscode.workspace.getConfiguration('aiContextStacker').get<string>('copyMode', 'text')
    return mode === 'txtFile' ? 'txtFile' : 'text'
  }

  public static async copy(files: StagedFile[], label: string, onSuccess?: () => void): Promise<boolean> {
    const content = await ContentFormatter.format(files)
    return await this.copyText(content, label, onSuccess)
  }

  public static async copyFilesAsTxtFile(
    files: StagedFile[],
    options: CopyAsTxtFileOptions,
  ): Promise<string | undefined> {
    const content = await ContentFormatter.format(files)
    return await this.copyAsTxtFile(content, options)
  }

  public static async copyText(content: string, label: string, onSuccess?: () => void): Promise<boolean> {
    if (!this.validatePayload(content)) return false

    try {
      if (!vscode.env.clipboard) {
        throw new Error('Clipboard API unavailable in this environment')
      }

      await vscode.env.clipboard.writeText(content)
      this.broadcastSuccess(content, label, onSuccess)
      return true
    } catch (error) {
      Logger.error('Clipboard write failed', error)
      void vscode.window.showErrorMessage('Failed to write to clipboard. See output for details.')
      return false
    }
  }

  public static async copyAsTxtFile(content: string, options: CopyAsTxtFileOptions): Promise<string | undefined> {
    if (!this.validatePayload(content)) return undefined

    let filePath: string
    try {
      const paths = await writeTempTxtFiles([{ content }], {
        trackName: options.trackName,
        retentionMs: this.getRetentionMs(),
      })
      filePath = paths[0]
    } catch (error) {
      Logger.error('Failed to create temporary .txt file', error)
      void vscode.window.showErrorMessage('Failed to create temporary .txt file. See output for details.')
      return undefined
    }

    try {
      await copyFilesToOsClipboard([filePath])
      const stats = TokenEstimator.measure(content)
      const statsString = TokenEstimator.format(stats)
      const fileName = path.basename(filePath)

      Logger.info(`Copied as .txt file: ${options.label} -> ${filePath}`)
      const revealAction = 'Reveal File'
      void vscode.window
        .showInformationMessage(`Copied ${options.label} as ${fileName}! (${statsString})`, revealAction)
        .then((selection) => {
          if (selection === revealAction) {
            void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(filePath))
          }
        })

      options.onSuccess?.()
      return filePath
    } catch (error) {
      Logger.error('OS file clipboard copy failed', error)
      this.offerFileClipboardFallback(error, filePath, content, options)
      return undefined
    }
  }

  public static async copyChunksAsTxtFiles(
    chunks: PlannedChunk[],
    options: CopyAsTxtFileOptions,
  ): Promise<string[] | undefined> {
    if (chunks.length === 0) {
      void vscode.window.showWarningMessage('Selected content is empty.')
      return undefined
    }

    let filePaths: string[]
    try {
      filePaths = await writeTempTxtFiles(
        chunks.map((c) => ({
          content: c.content,
          partNumber: c.partNumber,
          totalParts: c.totalParts,
        })),
        {
          trackName: options.trackName,
          retentionMs: this.getRetentionMs(),
        },
      )
    } catch (error) {
      Logger.error('Failed to create temporary split .txt files', error)
      void vscode.window.showErrorMessage('Failed to create temporary split .txt files. See output for details.')
      return undefined
    }

    try {
      await copyFilesToOsClipboard(filePaths)
      const totalKB = (chunks.reduce((sum, c) => sum + c.byteLength, 0) / 1024).toFixed(1)
      const firstName = path.basename(filePaths[0])
      const lastName = path.basename(filePaths[filePaths.length - 1])
      const oversizedFiles = chunks.flatMap((c) => c.oversizedFiles)
      const oversizedNote =
        oversizedFiles.length > 0
          ? ` Warning: ${oversizedFiles.length} single file(s) exceeded chunk limit (${oversizedFiles.join(', ')}).`
          : ''

      Logger.info(`Copied ${filePaths.length} split .txt file(s) to OS clipboard: ${filePaths.join(', ')}`)
      const revealAction = filePaths.length > 1 ? 'Reveal First File' : 'Reveal File'
      const summary =
        filePaths.length > 1
          ? `Copied ${filePaths.length} split .txt files (${totalKB} KB total): ${firstName} ... ${lastName}.${oversizedNote}`
          : `Copied ${options.label} as ${firstName}! (${totalKB} KB)${oversizedNote}`

      void vscode.window.showInformationMessage(summary, revealAction).then((selection) => {
        if (selection === revealAction) {
          void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(filePaths[0]))
        }
      })

      options.onSuccess?.()
      return filePaths
    } catch (error) {
      Logger.error('OS multi-file clipboard copy failed', error)
      const combined = chunks.map((c) => c.content).join('\n')
      this.offerFileClipboardFallback(error, filePaths[0], combined, options)
      return undefined
    }
  }

  private static getRetentionMs(): number {
    const rawHours = vscode.workspace
      .getConfiguration('aiContextStacker')
      .get<number>('tempClipboardRetentionHours', DEFAULT_TEMP_RETENTION_HOURS)
    const hours = Number.isFinite(rawHours) && rawHours >= 1 ? rawHours : DEFAULT_TEMP_RETENTION_HOURS
    return hours * 60 * 60 * 1000
  }

  private static offerFileClipboardFallback(
    error: unknown,
    filePath: string,
    fallbackText: string,
    options: CopyAsTxtFileOptions,
  ): void {
    const copyTextAction = 'Copy as Text'
    const revealAction = 'Reveal File'
    const hint =
      error instanceof FileClipboardError && error.code === 'MISSING_TOOL'
        ? ` ${error.message}`
        : error instanceof FileClipboardError && error.code === 'HEADLESS_OR_UNSUPPORTED'
          ? ' File clipboard requires a local desktop session.'
          : ''

    void vscode.window
      .showWarningMessage(
        `Could not copy .txt file to OS clipboard.${hint} Saved temp file: ${path.basename(filePath)}.`,
        copyTextAction,
        revealAction,
      )
      .then((selection) => {
        if (selection === copyTextAction) {
          void this.copyText(fallbackText, options.label, options.onSuccess)
        } else if (selection === revealAction) {
          void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(filePath))
        }
      })
  }

  private static validatePayload(content: string): boolean {
    if (!content || content.trim().length === 0) {
      void vscode.window.showWarningMessage('Selected content is empty.')
      return false
    }
    return true
  }

  private static broadcastSuccess(content: string, label: string, onSuccess?: () => void): void {
    const stats = TokenEstimator.measure(content)
    const statsString = TokenEstimator.format(stats)

    Logger.info(`Copied: ${label}`)
    void vscode.window.showInformationMessage(`Copied ${label}! (${statsString})`)

    if (onSuccess) {
      onSuccess()
    }
  }
}
