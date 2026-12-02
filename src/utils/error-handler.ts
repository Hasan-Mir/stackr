import * as vscode from 'vscode'

import { Logger } from './logger'

export class ErrorHandler {
  public static safeExecute<TArgs extends unknown[], TResult>(
    commandName: string,
    action: (...args: TArgs) => Promise<TResult>,
  ): (...args: TArgs) => Promise<TResult | void> {
    return async (...args: TArgs) => {
      try {
        return await action(...args)
      } catch (error: unknown) {
        this.logAndNotify(commandName, error)
      }
    }
  }

  public static handle(error: unknown, context: string): void {
    this.logAndNotify(context, error)
  }

  private static logAndNotify(context: string, error: unknown): void {
    if (error instanceof vscode.CancellationError) {
      Logger.info(`Command canceled: ${context}`)
      return
    }

    Logger.error(`Command failed: ${context}`, error, true)
  }
}
