import { ok } from 'node:assert'

import { parseEnvironment, parseConfigFile } from '../src/config.ts'
import type { Config } from '../src/config.ts'
import { buildRegistry } from '../src/registry.ts'
import { resetTokenCacheForTests } from '../src/spotify/auth.ts'
import { resetStateCacheForTests } from '../src/state.ts'
import type { FetchLike } from '../src/util.ts'

export const SPEAKERS: unknown[] = [
  {
    // капсула #564 (real ids live in the glue config.yaml; tests use dummies)
    deviceId: ':c:d:capsula_mini:test-564',
    match: 'VK Capsula',
    spotifyDeviceId: 'spotify-device-564'
  },
  {
    // капсула #653
    deviceId: ':c:d:capsula_mini:test-653',
    match: 'VK Capsula',
    spotifyDeviceId: 'spotify-device-653'
  }
]

export const SECRETS: Record<string, string> = {
  SPOTIFY_CLIENT_ID: 'client-id',
  SPOTIFY_CLIENT_SECRET: 'client-secret',
  SPOTIFY_REFRESH_TOKEN: 'refresh-token'
}

/** speakers omitted → SPEAKERS; explicit null/[] → `speakers: []` (degraded). */
export function makeConfig (envOverrides: Record<string, string | undefined> = {}, speakers?: unknown[] | null): Config {
  return {
    env: parseEnvironment({ ...SECRETS, ...envOverrides }),
    file: parseConfigFile({
      speakers: speakers === undefined ? SPEAKERS : (speakers ?? []),
      spotify: { stateTtlSec: 5, market: 'RU' }
    })
  }
}

export interface RecordedRequest {
  url: string
  method?: string
  authorization?: string
  body?: string
}

export interface FakeRoute {
  match: (url: URL, method: string | undefined) => boolean
  respond: (url: URL, method: string | undefined, init?: RequestInit) => Response
}

const TOKEN_URL = 'https://accounts.spotify.com/api/token'

/**
 * Scripted fake fetch: routes by URL, records every request. The token
 * endpoint is served implicitly (spotifyRequest calls getAccessToken first);
 * explicit routes win when matched.
 */
export function makeFakeFetch (routes: FakeRoute[]): { fetch: FetchLike; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method
    requests.push({
      url: url.toString(),
      method,
      authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
      body: init?.body === undefined ? undefined : String(init.body)
    })
    for (const route of routes) {
      if (route.match(url, method)) return route.respond(url, method, init)
    }
    if (url.toString() === TOKEN_URL) {
      return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`fake fetch: no route for ${method} ${url}`)
  }
  return { fetch: fetchImpl, requests }
}

export function deviceRoute (devices: Array<{ id: string; name: string; is_active?: boolean }>): FakeRoute {
  return {
    match: url => url.pathname === '/v1/me/player/devices',
    respond: () => new Response(JSON.stringify({
      devices: devices.map(device => ({ id: device.id, name: device.name, type: 'Speaker', is_active: device.is_active ?? false }))
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

export function searchRoute (results: object): FakeRoute {
  return {
    match: url => url.pathname === '/v1/search',
    respond: url => {
      ok(url.searchParams.get('market') === 'RU', 'search must carry an explicit market (from_token is dead)')
      ok(url.searchParams.get('limit') === '10')
      const type = url.searchParams.get('type') ?? ''
      ok(['track', 'artist', 'album', 'playlist', 'track,artist,playlist'].includes(type),
        `search type must be singular or the default multi-type, got: ${type}`)
      return new Response(JSON.stringify(results), { status: 200, headers: { 'content-type': 'application/json' } })
    }
  }
}

/** playback: object → 200 JSON; null → 204 (nothing playing anywhere). */
export function playbackRoute (playback: object | null): FakeRoute {
  return {
    match: url => url.pathname === '/v1/me/player',
    respond: () => playback === null
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify(playback), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

export function commandRoute (): FakeRoute {
  return {
    match: url => url.pathname.startsWith('/v1/me/player/'),
    respond: url => {
      const path = url.pathname.replace('/v1/me/player/', '')
      if (path === 'play' || path === 'pause' || path === 'next' || path === 'previous') {
        ok(url.searchParams.has('device_id'), `${path} must carry device_id`)
      }
      return new Response(null, { status: 204 })
    }
  }
}

export async function freshRegistry (
  fetchImpl: FetchLike,
  envOverrides: Record<string, string | undefined> = {},
  speakers?: unknown[] | null
) {
  resetTokenCacheForTests()
  resetStateCacheForTests()
  return buildRegistry(makeConfig(envOverrides, speakers), {
    fetch: fetchImpl,
    sleep: async () => {}
  })
}

export function resetCaches (): void {
  resetTokenCacheForTests()
  resetStateCacheForTests()
}
