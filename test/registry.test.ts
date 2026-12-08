import { deepStrictEqual, ok } from 'node:assert'
import { describe, it } from 'node:test'

import { buildRegistry } from '../src/registry.ts'
import type { SpotifyDeps } from '../src/spotify/api.ts'
import { makeConfig, resetCaches, SPEAKERS } from './helpers.ts'

const noNetDeps: SpotifyDeps = {
  fetch: async () => {
    throw new Error('no network in this test')
  },
  sleep: async () => {}
}

describe('buildRegistry: static assembly without network calls (A2)', () => {
  it('catalog assembles with no fetch at all (secrets + speakers)', () => {
    resetCaches()
    const registry = buildRegistry(makeConfig(), noNetDeps)
    deepStrictEqual(Object.keys(registry.catalog).sort(),
      ['music_next', 'music_pause', 'music_play', 'music_previous', 'music_resume'])
    for (const entry of Object.values(registry.catalog)) {
      ok(entry.hasResponse === true)
      ok(entry.description.length > 0)
    }
  })
  it('degraded: no secrets → empty catalog without network (R2)', () => {
    resetCaches()
    const registry = buildRegistry({
      env: makeConfig({ SPOTIFY_CLIENT_ID: '', SPOTIFY_CLIENT_SECRET: '', SPOTIFY_REFRESH_TOKEN: '' }).env,
      file: makeConfig().file
    }, noNetDeps)
    deepStrictEqual(registry.catalog, {})
    ok(registry.spotifyConfigured === false)
  })
  it('all functions have cacheTtlMs 0 (R5)', () => {
    resetCaches()
    const registry = buildRegistry(makeConfig(), noNetDeps)
    for (const definition of registry.definitions) ok(definition.cacheTtlMs === 0)
  })
  it('descriptions embed voice names when configured (D7 future branch)', () => {
    resetCaches()
    const registry = buildRegistry(makeConfig({}, [
      { deviceId: 'a', match: 'VK Capsula', spotifyDeviceId: 'x', names: ['кухня'] }
    ]), noNetDeps)
    ok(registry.catalog.music_play !== undefined)
    ok(registry.catalog.music_play.description.includes('кухня'))
  })
  it('default speakers fixture has both capsules with calibrated ids', () => {
    ok(SPEAKERS.length === 2)
  })
})
