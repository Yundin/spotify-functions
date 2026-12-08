import { getCurrentPlayback } from './spotify/api.ts'
import type { SpotifyApiConfig, SpotifyDeps } from './spotify/api.ts'
import type { ConfigFile } from './config.ts'

export interface StateContext {
  file: ConfigFile
  deps: SpotifyDeps
  api: SpotifyApiConfig
}

export interface StateEntry {
  description: string
  value: string
}

export const MUSIC_NOW_DESCRIPTION = 'Что играет'

interface CachedState {
  value: string
  expiresAt: number
}

// Module-level TTL cache (R4): getState arrives on EVERY phrase of BOTH
// speakers; without the cache that is one Spotify call per phrase.
let cache: CachedState | undefined

/** Test hook. */
export function resetStateCacheForTests (): void {
  cache = undefined
}

function describePlayback (playback: { is_playing: boolean; item?: { name?: string; artists?: Array<{ name: string }> } | null }): string {
  const name = playback.item?.name
  const artist = (playback.item?.artists ?? []).map(entry => entry.name).filter(entry => entry.length > 0).join(', ')
  const track = name === undefined || name.length === 0
    ? undefined
    : (artist.length > 0 ? `${name} — ${artist}` : name)
  const prefix = playback.is_playing ? 'Играет' : 'Пауза'
  return track !== undefined ? `${prefix}: ${track}` : `${prefix} (неизвестно что).`
}

/**
 * music_now state (02-implement.md §4.6, D7 — no location in the value):
 * `Играет: <трек> — <artist>` / `Пауза: …` / `Ничего не играет`.
 * TTL from config; on an API error the PREVIOUS value is returned, and with
 * nothing cached — `{}` (never feed garbage into the prompt).
 */
export async function buildMusicState (context: StateContext): Promise<Record<string, StateEntry>> {
  if (cache !== undefined && cache.expiresAt > Date.now()) {
    return { music_now: { description: MUSIC_NOW_DESCRIPTION, value: cache.value } }
  }

  let value: string
  try {
    const playback = await getCurrentPlayback(context.deps, context.api)
    value = playback === undefined ? 'Ничего не играет' : describePlayback(playback)
  } catch {
    // degrade to the previous value; without one — empty state (no noise in prompt)
    if (cache === undefined) return {}
    return { music_now: { description: MUSIC_NOW_DESCRIPTION, value: cache.value } }
  }

  cache = { value, expiresAt: Date.now() + context.file.spotify.stateTtlSec * 1000 }
  return { music_now: { description: MUSIC_NOW_DESCRIPTION, value } }
}

/** Degrade fast path: `/state` must answer `{}` with no network calls (R2). */
export function emptyState (): Record<string, StateEntry> {
  return {}
}
