import * as vscode from 'vscode'

import { StackProvider } from '../providers'
import { ClipboardOps } from '../utils'

export class StackerStatusBar implements vscode.Disposable {
  private item: vscode.StatusBarItem
  private provider: StackProvider
  private _disposables: vscode.Disposable[] = []

  private _throttleTimer: NodeJS.Timeout | undefined
  private _feedbackTimer: NodeJS.Timeout | undefined
  private _isSuccessState: boolean = false
  private readonly UPDATE_THROTTLE_MS = 500
  private readonly FEEDBACK_DURATION_MS = 2000

  constructor(extensionContext: vscode.ExtensionContext, contextStackProvider: StackProvider) {
    this.provider = contextStackProvider

    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
    this.item.command = 'aiContextStacker.copyAll'
    this.item.tooltip = 'Click to Copy Stack to Clipboard'

    const treeListener = contextStackProvider.onDidChangeTreeData(() => this.scheduleUpdate())
    const analysisListener = contextStackProvider.analysisEngine.onDidStatusChange(() => this.scheduleUpdate())
    const configListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aiContextStacker.copyMode')) {
        this.scheduleUpdate()
      }
    })

    const successCommand = vscode.commands.registerCommand('aiContextStacker.statusBar.showSuccess', () =>
      this.showSuccess(),
    )

    this._disposables.push(this.item, treeListener, analysisListener, configListener, successCommand)
    extensionContext.subscriptions.push(this.item)

    this.update()
  }

  public showSuccess(): void {
    this._isSuccessState = true

    if (this._throttleTimer) {
      clearTimeout(this._throttleTimer)
      this._throttleTimer = undefined
    }
    if (this._feedbackTimer) {
      clearTimeout(this._feedbackTimer)
    }

    this.item.text = `$(check) Copied!`
    this.item.tooltip = 'Successfully copied content to clipboard'
    this.item.show()

    this._feedbackTimer = setTimeout(() => {
      this._isSuccessState = false
      this._feedbackTimer = undefined
      this.update()
    }, this.FEEDBACK_DURATION_MS)
  }

  private scheduleUpdate(): void {
    if (this._throttleTimer || this._isSuccessState) return

    this._throttleTimer = setTimeout(() => {
      this._throttleTimer = undefined
      this.update()
    }, this.UPDATE_THROTTLE_MS)
  }

  private update() {
    if (this._isSuccessState) return

    const files = this.provider.getFiles()

    if (files.length === 0) {
      this.item.hide()
      return
    }

    const trackName = this.provider.getActiveTrackName()
    const estimationEnabled = this.provider.analysisEngine.isTokenEstimationEnabled
    const isAnalyzing = this.provider.analysisEngine.isAnalyzing
    const isTxtFileMode = ClipboardOps.getDefaultCopyMode() === 'txtFile'
    const modeSuffix = isTxtFileMode ? ' [txt]' : ''
    const copyActionLine = isTxtFileMode ? `$(file-text) Click to Copy Stack as .txt File` : `$(copy) Click to Copy All`

    // ⚠️ INVARIANT: Keep tooltip untrusted (isTrusted = false) and emit trackName via
    // appendText() so untrusted .vscode/stackr.json or imported JSON names cannot inject
    // Markdown or VS Code command URIs. Theme icons only require supportThemeIcons = true.
    const tooltip = new vscode.MarkdownString('', true)
    tooltip.appendMarkdown('**Active Track:** ')
    tooltip.appendText(trackName)

    if (!estimationEnabled) {
      this.item.text = `$(layers) ${trackName} (${files.length} ${files.length === 1 ? 'file' : 'files'})${modeSuffix}`
      tooltip.appendMarkdown(
        `\n\n**Status:** Ready\n` +
          `**Files:** ${files.length} staged\n` +
          `**Tokens:** Disabled\n` +
          `**Copy Mode:** ${isTxtFileMode ? '.txt File' : 'Plain Text'}\n\n` +
          `${copyActionLine}\n` +
          `$(layers) Use View Title icons to Switch Track`,
      )
    } else {
      const totalTokens = this.provider.getTotalTokens()
      const formattedTokens = this.provider.formatTokenCount(totalTokens)

      if (isAnalyzing) {
        this.item.text = `$(sync~spin) Analyzing... ${trackName} (${formattedTokens})${modeSuffix}`
      } else {
        this.item.text = `$(layers) ${trackName} (${formattedTokens})${modeSuffix}`
      }

      tooltip.appendMarkdown(
        `\n\n**Status:** ${isAnalyzing ? 'Analyzing...' : 'Ready'}\n` +
          `**Files:** ${files.length} staged\n` +
          `**Tokens:** ${formattedTokens}\n` +
          `**Copy Mode:** ${isTxtFileMode ? '.txt File' : 'Plain Text'}\n\n` +
          `${copyActionLine}\n` +
          `$(layers) Use View Title icons to Switch Track`,
      )
    }

    this.item.tooltip = tooltip
    this.item.show()
  }

  public dispose() {
    if (this._throttleTimer) {
      clearTimeout(this._throttleTimer)
      this._throttleTimer = undefined
    }
    if (this._feedbackTimer) {
      clearTimeout(this._feedbackTimer)
      this._feedbackTimer = undefined
    }
    this._disposables.forEach((d) => d.dispose())
  }
}
