import * as assert from 'assert'
import * as sinon from 'sinon'
import * as vscode from 'vscode'

import { ContextTrack, isStagedFolder, SerializedState, StagedFile } from '../../models'
import { TrackManager } from '../../providers/track-manager'
import { HydrationService, PersistenceService, StateMapper, TreeBuilder } from '../../services'
import { ErrorHandler, isChildOf, renderAsciiTreeFromPaths, SelectionResolver } from '../../utils'

suite('Hardening Regressions Suite', () => {
  let sandbox: sinon.SinonSandbox

  setup(() => {
    sandbox = sinon.createSandbox()
  })

  teardown(() => {
    sandbox.restore()
  })

  test('ErrorHandler.safeExecute forwards arguments to wrapped async handlers', async () => {
    let received: [string, number] | undefined
    const wrapped = ErrorHandler.safeExecute('Test Command', async (preset: string, count: number) => {
      received = [preset, count]
      return `${preset}:${count}`
    })

    const result = await wrapped('splitChunks', 3)
    assert.deepStrictEqual(received, ['splitChunks', 3])
    assert.strictEqual(result, 'splitChunks:3')
  })

  test('renderAsciiTreeFromPaths handles Object.prototype keys without pollution', () => {
    const output = renderAsciiTreeFromPaths(['test/__proto__/payload.json', 'src/constructor/index.ts'])

    assert.ok(output.includes('__proto__'), 'Output should render __proto__ directory')
    assert.ok(output.includes('payload.json'), 'Output should render file inside __proto__')
    assert.ok(output.includes('constructor'), 'Output should render constructor directory')
    assert.ok(output.includes('index.ts'), 'Output should render file inside constructor')
    assert.strictEqual(Object.prototype.hasOwnProperty.call(Object.prototype, 'payload.json'), false)
  })

  test('SelectionResolver.flattenSelection collects nested subfolder files and skips placeholders', async () => {
    const builder = new TreeBuilder()
    const fileA: StagedFile = {
      type: 'file',
      uri: vscode.Uri.file('/ws/src/commands/copy.ts'),
      label: 'copy.ts',
      pathSegments: ['src', 'commands', 'copy.ts'],
    }
    const fileB: StagedFile = {
      type: 'file',
      uri: vscode.Uri.file('/ws/src/utils/logger.ts'),
      label: 'logger.ts',
      pathSegments: ['src', 'utils', 'logger.ts'],
    }
    const placeholder: StagedFile = {
      type: 'file',
      uri: vscode.Uri.parse('ai-stack:empty-drop-target'),
      label: 'Drag or click here to add files...',
    }

    const roots = await builder.buildAsync([fileA, fileB])
    const srcFolder = roots.find((item) => isStagedFolder(item) && item.label === 'src')
    assert.ok(srcFolder && isStagedFolder(srcFolder))

    const flattened = SelectionResolver.flattenSelection([srcFolder, placeholder])
    assert.strictEqual(flattened.length, 2)
    assert.deepStrictEqual(flattened.map((f) => f.label).sort(), ['copy.ts', 'logger.ts'])
  })

  test('isChildOf allows double-dot prefixed child names and enforces authority matching', () => {
    const parent = vscode.Uri.file('/repo/src')
    const dotCache = vscode.Uri.file('/repo/src/..cache')
    const outside = vscode.Uri.file('/repo/other')

    assert.strictEqual(isChildOf(parent, dotCache), true)
    assert.strictEqual(isChildOf(parent, outside), false)

    const remoteA = vscode.Uri.parse('vscode-remote://ssh-remote+hostA/workspace')
    const remoteAChild = vscode.Uri.parse('vscode-remote://ssh-remote+hostA/workspace/src/app.ts')
    const remoteBChild = vscode.Uri.parse('vscode-remote://ssh-remote+hostB/workspace/src/app.ts')

    assert.strictEqual(isChildOf(remoteA, remoteAChild), true)
    assert.strictEqual(isChildOf(remoteA, remoteBChild), false)
  })

  test('TreeBuilder.createFolderNode does not duplicate workspace root name in multi-root workspaces', async () => {
    const rootA = vscode.Uri.file('/workspace/app-a')
    const rootB = vscode.Uri.file('/workspace/app-b')
    const folderA: vscode.WorkspaceFolder = { uri: rootA, name: 'app-a', index: 0 }
    const folderB: vscode.WorkspaceFolder = { uri: rootB, name: 'app-b', index: 1 }

    sandbox.stub(vscode.workspace, 'workspaceFolders').value([folderA, folderB])
    sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake((uri) => {
      return uri.path.startsWith(rootA.path) ? folderA : folderB
    })
    sandbox.stub(vscode.workspace, 'asRelativePath').callsFake((uri) => {
      const target = uri instanceof vscode.Uri ? uri : vscode.Uri.file(uri)
      if (target.path.startsWith(rootA.path)) {
        return `app-a${target.path.slice(rootA.path.length)}`
      }
      return `app-b${target.path.slice(rootB.path.length)}`
    })

    const builder = new TreeBuilder()
    const file: StagedFile = {
      type: 'file',
      uri: vscode.Uri.joinPath(rootA, 'src', 'index.ts'),
      label: 'index.ts',
    }

    const roots = await builder.buildAsync([file])
    const appFolder = roots.find((item) => isStagedFolder(item) && item.label === 'app-a')
    assert.ok(appFolder && isStagedFolder(appFolder))
    assert.strictEqual(appFolder.resourceUri.path, rootA.path)

    const srcFolder = appFolder.children.find((item) => isStagedFolder(item) && item.label === 'src')
    assert.ok(srcFolder && isStagedFolder(srcFolder))
    assert.strictEqual(srcFolder.resourceUri.path, vscode.Uri.joinPath(rootA, 'src').path)
  })

  test('StateMapper.toSerialized defines __proto__ track ID as own property without prototype mutation', () => {
    const tracks = new Map<string, ContextTrack>()
    tracks.set('__proto__', { id: '__proto__', name: 'Special', files: [] })

    const serialized = StateMapper.toSerialized(tracks, '__proto__', ['__proto__'])
    assert.strictEqual(Object.prototype.hasOwnProperty.call(serialized.tracks, '__proto__'), true)
    assert.strictEqual(Object.getPrototypeOf(serialized.tracks), Object.prototype)
  })

  test('TrackManager defers persistence before hydration and merges pre-hydration additions', async () => {
    const persistenceMock = {
      saveImmediate: sandbox.stub().resolves(),
      requestSave: sandbox.stub(),
      clear: sandbox.stub().resolves(),
    }
    let resolveHydration!: (value: {
      tracks: Map<string, ContextTrack>
      activeTrackId: string
      trackOrder: string[]
    }) => void
    const hydrationPromise = new Promise<{
      tracks: Map<string, ContextTrack>
      activeTrackId: string
      trackOrder: string[]
    }>((resolve) => {
      resolveHydration = resolve
    })
    const hydrationMock = {
      hydrate: sandbox.stub().returns(hydrationPromise),
    }
    const contextMock = {
      workspaceState: { get: sandbox.stub(), update: sandbox.stub().resolves() },
      subscriptions: [],
    }

    const manager = new TrackManager(
      contextMock as unknown as vscode.ExtensionContext,
      persistenceMock as unknown as PersistenceService,
      hydrationMock as unknown as HydrationService,
    )

    try {
      const earlyFile = vscode.Uri.file('/ws/early.ts')
      manager.addFilesToActive([earlyFile])
      const earlyTrackId = manager.createTrack('Early', true)

      assert.strictEqual(persistenceMock.requestSave.called, false, 'Must not schedule save before hydration')
      assert.strictEqual(persistenceMock.saveImmediate.called, false, 'Must not saveImmediate before hydration')

      const savedTracks = new Map<string, ContextTrack>()
      savedTracks.set('default', {
        id: 'default',
        name: 'Main',
        files: [{ type: 'file', uri: vscode.Uri.file('/ws/saved.ts'), label: 'saved.ts' }],
      })
      resolveHydration({
        tracks: savedTracks,
        activeTrackId: 'default',
        trackOrder: ['default'],
      })

      await new Promise((resolve) => setTimeout(resolve, 40))

      const mainFiles = manager.getTrackById('default')?.files.map((f) => f.label) ?? []
      assert.ok(mainFiles.includes('saved.ts'), 'Hydrated file must be preserved')
      assert.ok(mainFiles.includes('early.ts'), 'Pre-hydration file must be merged')
      assert.ok(manager.getTrackById(earlyTrackId), 'Pre-hydration created track must be merged')
      assert.strictEqual(persistenceMock.requestSave.called, true, 'Merged state should schedule persistence')
    } finally {
      manager.dispose()
    }
  })

  test('TrackManager deduplicates URIs in filterNewFiles and replaceUri', () => {
    const persistenceMock = {
      saveImmediate: sandbox.stub().resolves(),
      requestSave: sandbox.stub(),
      clear: sandbox.stub().resolves(),
    }
    const hydrationMock = {
      hydrate: sandbox.stub().resolves(null),
    }
    const contextMock = {
      workspaceState: { get: sandbox.stub(), update: sandbox.stub().resolves() },
      subscriptions: [],
    }

    const manager = new TrackManager(
      contextMock as unknown as vscode.ExtensionContext,
      persistenceMock as unknown as PersistenceService,
      hydrationMock as unknown as HydrationService,
    )

    try {
      const uriA = vscode.Uri.file('/ws/a.ts')
      const uriB = vscode.Uri.file('/ws/b.ts')

      const added = manager.addFilesToActive([uriA, uriA, uriB])
      assert.strictEqual(added.length, 2, 'Duplicate URI in same batch must be deduplicated')

      manager.getActiveTrack().files[0].isPinned = true
      manager.replaceUri(uriA, uriB)

      const remaining = manager.getActiveTrack().files
      assert.strictEqual(remaining.length, 1, 'Renaming onto an already-staged URI must not duplicate')
      assert.strictEqual(remaining[0].uri.toString(), uriB.toString())
      assert.strictEqual(remaining[0].isPinned, true, 'Pin state should be preserved when merging duplicate rename')
    } finally {
      manager.dispose()
    }
  })

  test('PersistenceService.load survives malformed track entries without throwing', async () => {
    const malformedState = {
      activeTrackId: 'default',
      trackOrder: ['default', 123 as unknown as string],
      tracks: {
        default: { id: 'default', name: 'Main', items: [{ uri: 'src/a.ts', isPinned: false }] },
        brokenNull: null,
        missingId: { name: 'No ID', items: [null, { uri: 42 }] },
      },
    } as unknown as SerializedState

    const mementoStub = {
      get: sandbox.stub().returns(malformedState),
      update: sandbox.stub().resolves(),
      keys: sandbox.stub().returns([]),
    }
    const persistence = new PersistenceService({
      workspaceState: mementoStub as unknown as vscode.Memento,
    } as unknown as vscode.ExtensionContext)

    try {
      const loaded = await persistence.load()
      assert.ok(loaded, 'load() should return state instead of throwing on malformed entries')
    } finally {
      persistence.dispose()
    }
  })
})
