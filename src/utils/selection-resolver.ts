import * as vscode from 'vscode'

import { isStagedFolder, StackTreeItem, StagedFile, StagedFolder } from '../models'
import { StackProvider } from '../providers'

export class SelectionResolver {
  public static resolve(
    clickedItem: StackTreeItem | undefined,
    selectedItems: StackTreeItem[] | undefined,
    treeView: vscode.TreeView<StackTreeItem>,
    stackProvider: StackProvider,
  ): StagedFile[] {
    const rawSelection = this.getRawSelection(clickedItem, selectedItems, treeView)

    if (rawSelection.length === 0) {
      return stackProvider.getFiles()
    }

    return this.flattenSelection(rawSelection)
  }

  public static flattenSelection(items: StackTreeItem[]): StagedFile[] {
    const uniqueFiles = new Map<string, StagedFile>()

    for (const item of items) {
      if (isStagedFolder(item)) {
        this.collectFolderFiles(item, uniqueFiles)
      } else if (item.uri.scheme !== 'ai-stack') {
        uniqueFiles.set(item.uri.toString(), item)
      }
    }

    return Array.from(uniqueFiles.values())
  }

  private static collectFolderFiles(folder: StagedFolder, uniqueFiles: Map<string, StagedFile>): void {
    // Traverse folder.children recursively because TreeBuilder only stores direct child
    // files in containedFiles; also check containedFiles for flat folder mocks.
    for (const child of folder.children) {
      if (isStagedFolder(child)) {
        this.collectFolderFiles(child, uniqueFiles)
      } else if (child.uri.scheme !== 'ai-stack') {
        uniqueFiles.set(child.uri.toString(), child)
      }
    }
    for (const file of folder.containedFiles) {
      if (file.uri.scheme !== 'ai-stack') {
        uniqueFiles.set(file.uri.toString(), file)
      }
    }
  }

  public static getFeedbackLabel(files: StagedFile[], totalStagedCount: number): string {
    if (files.length === totalStagedCount && totalStagedCount > 1) {
      return 'All Staged Files'
    }
    if (files.length === 1) {
      return files[0].label
    }
    return `${files.length} Files`
  }

  private static getRawSelection(
    clickedItem: StackTreeItem | undefined,
    selectedItems: StackTreeItem[] | undefined,
    treeView: vscode.TreeView<StackTreeItem>,
  ): StackTreeItem[] {
    if (selectedItems && selectedItems.length > 0) {
      return selectedItems
    }

    if (clickedItem) {
      return [clickedItem]
    }

    if (treeView.selection.length > 0) {
      return [...treeView.selection]
    }

    return []
  }
}
