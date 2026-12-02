import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineConfig } from '@vscode/test-cli'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const vscodeTestDir = path.join(rootDir, '.vscode-test')

function getExecutableCandidates() {
  if (process.platform === 'win32') {
    return ['Code.exe', 'Code - Insiders.exe']
  }
  if (process.platform === 'darwin') {
    return [
      path.join('Visual Studio Code.app', 'Contents', 'MacOS', 'Electron'),
      path.join('Visual Studio Code - Insiders.app', 'Contents', 'MacOS', 'Electron'),
    ]
  }
  return ['code', 'code-insiders']
}

function findCachedVSCodeExecutable() {
  if (!fs.existsSync(vscodeTestDir)) {
    return undefined
  }

  const entries = fs
    .readdirSync(vscodeTestDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('vscode-'))
    .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))

  const executableCandidates = getExecutableCandidates()

  for (const entry of entries) {
    const dir = path.join(vscodeTestDir, entry.name)
    if (!fs.existsSync(path.join(dir, 'is-complete'))) {
      continue
    }

    for (const relExec of executableCandidates) {
      const execPath = path.join(dir, relExec)
      if (fs.existsSync(execPath)) {
        return execPath
      }
    }
  }

  return undefined
}

const envExecutablePath = process.env.VSCODE_EXECUTABLE_PATH?.trim()
const envVersion = process.env.VSCODE_VERSION?.trim()
const cachedExecutablePath = !envExecutablePath && !envVersion ? findCachedVSCodeExecutable() : undefined

const executablePath = envExecutablePath || cachedExecutablePath

export default defineConfig({
  files: 'out/test/**/*.test.js',
  ...(envVersion ? { version: envVersion } : {}),
  ...(executablePath ? { useInstallation: { fromPath: executablePath } } : {}),
})
