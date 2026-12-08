import { getAccessToken, invalidateToken } from './auth.ts'
import type { AuthConfig } from './auth.ts'
import { fetchWithTimeout, HttpStatusError } from '../util.ts'
import type { FetchLike } from '../util.ts'
import { sleep } from '../util.ts'
import { logger } from '../logger.ts'

const API_BASE = 'https://api.spotify.com/v1'
const API_TIMEOUT_MS = 10_000
// R8: 429 → one retry honoring Retry-After, but never wait longer than this
const MAX_RETRY_AFTER_MS = 5_000

export interface SpotifyDeps {
  fetch: FetchLike
  /** injectable for tests (429 retry timing) */
  sleep?: (ms: number) => Promise<void>
}

export interface SpotifyApiConfig extends AuthConfig {
  // explicit market for /v1/search (from_token is dead — 403, 2025 API change)
  market: string
}

export interface SpotifyDevice {
  id: string
  is_active: boolean
  name: string
  type: string
}

export interface SearchResults {
  tracks?: { items?: SearchItem[] }
  artists?: { items?: SearchItem[] }
  playlists?: { items?: SearchItem[] }
  albums?: { items?: SearchItem[] }
}

export interface SearchItem {
  uri: string
  name: string
  artists?: Array<{ name: string }>
  // track search hits carry the album (used to play the track IN the album
  // context so next/previous walk the album instead of stopping — see buildPlayBody)
  album?: { uri?: string | null }
}

export interface CurrentPlayback {
  is_playing: boolean
  device?: { id?: string; name?: string }
  item?: { name?: string; artists?: Array<{ name: string }> } | null
}

export interface SpotifyResponse<T = unknown> {
  status: number
  body: T | undefined
}

/**
 * Single request helper (02-implement.md §4.3):
 * - Authorization: Bearer … (headers are NEVER logged);
 * - 401 → invalidate token, one retry (refresh_token exchange happens inside getAccessToken);
 * - 429 → one retry honoring Retry-After (≤5 s, otherwise refuse immediately, R8);
 * - network errors/timeout propagate (dispatch translates them to human text).
 *
 * `path` includes the /v1 prefix, e.g. '/me/player/devices'.
 */
export async function spotifyRequest<T = unknown> (
  deps: SpotifyDeps,
  config: SpotifyApiConfig,
  method: 'DELETE' | 'GET' | 'POST' | 'PUT',
  path: string,
  options: { query?: Record<string, string>; body?: object } = {}
): Promise<SpotifyResponse<T>> {
  const doRequest = async (): Promise<Response> => {
    const token = await getAccessToken(deps, config)
    const url = new URL(`${API_BASE}${path}`)
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value)
    }
    return await fetchWithTimeout(deps.fetch, url.toString(), {
      timeoutMs: API_TIMEOUT_MS,
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    })
  }

  let response = await doRequest()

  if (response.status === 401) {
    // token expired/revoked mid-flight — one retry with a fresh token
    invalidateToken()
    response = await doRequest()
  }

  if (response.status === 429) {
    const retryAfterHeader = response.headers.get('retry-after')
    const retryAfterSec = retryAfterHeader === null ? Number.NaN : Number.parseInt(retryAfterHeader, 10)
    if (Number.isFinite(retryAfterSec) && retryAfterSec * 1000 <= MAX_RETRY_AFTER_MS) {
      await (deps.sleep ?? sleep)(retryAfterSec * 1000)
      response = await doRequest()
    }
    // otherwise fall through: caller turns the 429 into a human-readable refusal
  }

  // typed errors first (401/403/429 classes), then any other non-OK status
  throwOnHttpError(response.status, path)

  const isJson = response.headers.get('content-type')?.includes('application/json') ?? false
  const body = isJson && response.status !== 204
    ? (await response.json()) as T
    : undefined
  return { status: response.status, body }
}

function throwOnHttpError (status: number, path: string): void {
  if (status === 401) throw new Error(`Spotify auth failed for ${path} after token refresh`)
  if (status === 403) throw new PremiumRequiredError()
  if (status === 429) throw new RateLimitError(path)
}

/** 403 — playback endpoints require a Premium account (D2 guard). */
export class PremiumRequiredError extends Error {
  constructor () {
    super('Spotify playback requires a Premium account')
    this.name = 'PremiumRequiredError'
  }
}

export class RateLimitError extends Error {
  constructor (path: string) {
    super(`Spotify rate limit exceeded for ${path}`)
    this.name = 'RateLimitError'
  }
}

/**
 * GET /v1/me/player/devices. Capsules register lazily (1–2 min after boot);
 * a powered-off capsule is simply absent from the list.
 */
export async function getDevices (deps: SpotifyDeps, config: SpotifyApiConfig): Promise<SpotifyDevice[]> {
  const { status, body } = await spotifyRequest<{ devices?: SpotifyDevice[] }>(deps, config, 'GET', '/me/player/devices')
  throwOnHttpError(status, '/me/player/devices')
  return body?.devices ?? []
}

/**
 * GET /v1/me/player — current playback of the (single) active player.
 * 204 → undefined = nothing playing anywhere (not an error!).
 */
export async function getCurrentPlayback (deps: SpotifyDeps, config: SpotifyApiConfig): Promise<CurrentPlayback | undefined> {
  const { status, body } = await spotifyRequest<CurrentPlayback>(deps, config, 'GET', '/me/player')
  throwOnHttpError(status, '/me/player')
  return body
}

/**
 * GET /v1/search with an explicit market (from_token is dead) and URLSearchParams
 * for the query (cyrillic-safe). types: 'track,artist,playlist' by default.
 */
export async function search (
  deps: SpotifyDeps,
  config: SpotifyApiConfig,
  query: string,
  types: string
): Promise<SearchResults | undefined> {
  const { status, body } = await spotifyRequest<SearchResults>(deps, config, 'GET', '/search', {
    query: {
      q: query,
      type: types,
      // актуальный диапазон API — 1–10 (было 1–50; limit>10 = 400 Invalid limit);
      // 10 вместо 5: null-позиции персонализированной выдачи Spotify перемешиваются
      // между запросами, при 5 первый валидный — монетка (кейс «classical music»)
      limit: '10',
      market: config.market
    }
  })
  if (status !== 200) {
    // malformed type/params or API trouble — never pretend it was «not found»
    logger.warn(`search failed: HTTP ${status} (q=${query}, type=${types})`)
    throw new HttpStatusError(`${API_BASE}/search`, status)
  }
  return body
}

async function playbackCommand (
  deps: SpotifyDeps,
  config: SpotifyApiConfig,
  method: 'POST' | 'PUT',
  path: string,
  deviceId: string,
  body?: object
): Promise<void> {
  const { status } = await spotifyRequest(deps, config, method, path, {
    query: { device_id: deviceId },
    ...(body !== undefined ? { body } : {})
  })
  if (status === 404) throw new DeviceNotVisibleError(deviceId)
  throwOnHttpError(status, path)
  // 204/200 — ok; anything else with a sane status is accepted (Spotify
  // sometimes returns 202 for commands queued on a cold device)
}

/** PUT /v1/me/player/play — track via uris, artist/album/playlist via context_uri;
 * track may carry album context + offset (see buildPlayBody). */
export function play (deps: SpotifyDeps, config: SpotifyApiConfig, deviceId: string,
  body: { uris?: string[]; context_uri?: string; offset?: { uri: string } }): Promise<void> {
  return playbackCommand(deps, config, 'PUT', '/me/player/play', deviceId, body)
}

export function pause (deps: SpotifyDeps, config: SpotifyApiConfig, deviceId: string): Promise<void> {
  return playbackCommand(deps, config, 'PUT', '/me/player/pause', deviceId)
}

/** next/previous are POST, play/pause are PUT — mixing them up = 405. */
export function next (deps: SpotifyDeps, config: SpotifyApiConfig, deviceId: string): Promise<void> {
  return playbackCommand(deps, config, 'POST', '/me/player/next', deviceId)
}

export function previous (deps: SpotifyDeps, config: SpotifyApiConfig, deviceId: string): Promise<void> {
  return playbackCommand(deps, config, 'POST', '/me/player/previous', deviceId)
}

/** 404 while commanding playback — the target device disappeared (went to sleep). */
export class DeviceNotVisibleError extends Error {
  constructor (public readonly deviceId: string) {
    super(`Spotify device ${deviceId} is not visible`)
    this.name = 'DeviceNotVisibleError'
  }
}
