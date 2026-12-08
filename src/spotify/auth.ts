import type { FetchLike } from '../util.ts'
import { fetchWithTimeout, HttpStatusError, TimeoutError } from '../util.ts'

const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const TOKEN_TIMEOUT_MS = 15_000

export interface AuthDeps {
  fetch: FetchLike
}

export interface AuthConfig {
  clientId: string
  clientSecret: string
  refreshToken: string
}

interface CachedToken {
  accessToken: string
  expiresAt: number
}

// Module-level token cache (02-implement.md §4.2): one refresh_token exchange
// per ~55 min regardless of how many phrases/requests arrive.
let cached: CachedToken | undefined

/** Test hook: drop the module cache. */
export function resetTokenCacheForTests (): void {
  cached = undefined
}

/**
 * 401 handling (§4.3): drop the cached token so the next getAccessToken
 * exchanges the refresh_token again.
 */
export function invalidateToken (): void {
  cached = undefined
}

/**
 * Access token via grant_type=refresh_token; cached until expires_in − 60 s.
 * Throws HttpStatusError/TimeoutError — callers translate to human text (R8).
 */
export async function getAccessToken (deps: AuthDeps, config: AuthConfig): Promise<string> {
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.accessToken

  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')
  const response = await fetchWithTimeout(deps.fetch, TOKEN_URL, {
    timeoutMs: TOKEN_TIMEOUT_MS,
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: config.refreshToken
    }).toString()
  })
  if (!response.ok) throw new HttpStatusError(TOKEN_URL, response.status)
  const payload = (await response.json()) as { access_token?: unknown; expires_in?: unknown }
  if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
    throw new Error('token endpoint returned no access_token')
  }
  const expiresIn = typeof payload.expires_in === 'number' ? payload.expires_in : 3600
  cached = {
    accessToken: payload.access_token,
    // small safety margin so an in-flight call never uses a dying token
    expiresAt: Date.now() + (expiresIn - 60) * 1000
  }
  return cached.accessToken
}
