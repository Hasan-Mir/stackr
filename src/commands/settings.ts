import * as vscode from 'vscode'

import { CopyMode, Logger } from '../utils'
import { Command, CommandDependencies } from './types'

export function getOpenSettingsCommands(_deps: CommandDependencies): Command[] {
  return [
    {
      id: 'aiContextStacker.openSettings',
      execute: async () => {
        try {
          await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:erclx.ai-context-stacker')
        } catch (error) {
          Logger.error('Failed to open settings UI', error)
        }
      },
    },
    {
      id: 'aiContextStacker.toggleTokenEstimation',
      execute: async () => {
        const config = vscode.workspace.getConfiguration('aiContextStacker')
        const current = config.get<boolean>('enableTokenEstimation', true)
        const next = !current
        const target = vscode.workspace.workspaceFolders?.length
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global

        await config.update('enableTokenEstimation', next, target)
        void vscode.window.showInformationMessage(
          next ? 'Stackr: Token estimation enabled.' : 'Stackr: Token estimation disabled (Context Map mode).',
        )
      },
    },
    {
      id: 'aiContextStacker.toggleSkipLockfiles',
      execute: async () => {
        const config = vscode.workspace.getConfiguration('aiContextStacker')
        const current = config.get<boolean>('export.skipLockfiles', true)
        const next = !current
        const target = vscode.workspace.workspaceFolders?.length
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global

        await config.update('export.skipLockfiles', next, target)
        void vscode.window.showInformationMessage(
          next
            ? 'Stackr: Lockfiles will be skipped during text export.'
            : 'Stackr: Lockfiles will be included during text export.',
        )
      },
    },
    {
      id: 'aiContextStacker.toggleCopyMode',
      execute: async () => {
        const config = vscode.workspace.getConfiguration('aiContextStacker')
        const current = config.get<CopyMode>('copyMode', 'text')
        const next: CopyMode = current === 'txtFile' ? 'text' : 'txtFile'
        const target = vscode.workspace.workspaceFolders?.length
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global

        await config.update('copyMode', next, target)
        void vscode.window.showInformationMessage(
          next === 'txtFile'
            ? 'Stackr: Copy actions will now copy a uniquely named temporary .txt file to the OS clipboard.'
            : 'Stackr: Copy actions will now copy plain text to the clipboard.',
        )
      },
    },
  ]
}
