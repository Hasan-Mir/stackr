import * as os from 'os'

import { ContextTrack, SerializedState, StagedFile } from '../models'
import { Logger } from '../utils'
import { PersistenceService } from './persistence-service'
import { StateMapper } from './state-mapper'

export interface HydrationResult {
  tracks: Map<string, ContextTrack>
  activeTrackId: string
  trackOrder: string[]
}

export class HydrationService {
  constructor(private persistence: PersistenceService) {}

  public async hydrate(): Promise<HydrationResult | null> {
    const startTime = Date.now()

    try {
      const raw = await this.persistence.load()
      if (!raw) {
        return null
      }

      const result = await this.restoreStateInChunks(raw)
      Logger.debug(`Hydration service completed in ${Date.now() - startTime}ms`)
      return result
    } catch (error) {
      Logger.error('Hydration failed', error as Error)
      return null
    }
  }

  private async restoreStateInChunks(rawState: SerializedState): Promise<HydrationResult> {
    const activeTrackId =
      typeof rawState.activeTrackId === 'string' && rawState.activeTrackId ? rawState.activeTrackId : 'default'
    const trackOrder = Array.isArray(rawState.trackOrder)
      ? rawState.trackOrder.filter((id): id is string => typeof id === 'string')
      : []
    const tracks = new Map<string, ContextTrack>()

    const trackEntries = Object.entries(rawState.tracks || {})
    const CHUNK_SIZE = 3

    for (let i = 0; i < trackEntries.length; i += CHUNK_SIZE) {
      await this.yieldToEventLoop()

      const chunk = trackEntries.slice(i, i + CHUNK_SIZE)

      await Promise.all(
        chunk.map(async ([id, serializedTrack]) => {
          try {
            const track = await this.deserializeTrackAsync(id, serializedTrack)
            if (track) {
              tracks.set(id, track)
            }
          } catch (error) {
            Logger.error(`Failed to deserialize track ${id}`, error as Error)
          }
        }),
      )
    }

    return { tracks, activeTrackId, trackOrder }
  }

  private async deserializeTrackAsync(trackKey: string, trackData: unknown): Promise<ContextTrack | null> {
    if (!trackData || typeof trackData !== 'object') {
      return null
    }

    const files: StagedFile[] = []
    const data = trackData as {
      id?: unknown
      name?: unknown
      items?: unknown
    }

    if (Array.isArray(data.items)) {
      const VALIDATION_CONCURRENCY = Math.max(4, os.cpus().length)
      const queue = [...data.items]

      while (queue.length > 0) {
        const batch = queue.splice(0, VALIDATION_CONCURRENCY)

        await Promise.all(
          batch.map(async (rawItem) => {
            if (!rawItem || typeof rawItem !== 'object') {
              return
            }
            const item = rawItem as { uri?: unknown; isPinned?: unknown; isFromFolderAddition?: unknown }
            if (typeof item.uri !== 'string' || !item.uri) {
              return
            }
            try {
              const validatedUri = await StateMapper.resolveValidUri(item.uri)
              if (validatedUri) {
                files.push({
                  type: 'file',
                  uri: validatedUri,
                  label: StateMapper.extractLabel(validatedUri),
                  isPinned: !!item.isPinned,
                  isFromFolderAddition: !!item.isFromFolderAddition,
                })
              }
            } catch (error) {
              Logger.warn(`Skipped invalid URI during hydration: ${item.uri}`)
            }
          }),
        )
      }
    }

    // Normalize track.id to the map key so tracks.get(track.id) stays consistent even if
    // a hand-edited .vscode/stackr.json omitted or mismatched the inner id field.
    const name = typeof data.name === 'string' && data.name.trim().length > 0 ? data.name : trackKey
    return {
      id: trackKey,
      name,
      files,
    }
  }

  private yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }
}
