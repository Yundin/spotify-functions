import { deepStrictEqual, ok } from 'node:assert'
import { describe, it } from 'node:test'

import { buildMusicState, resetStateCacheForTests } from '../src/state.ts'
import { resetTokenCacheForTests } from '../src/spotify/auth.ts'
import type { FetchLike } from '../src/util.ts'
import { makeConfig, makeFakeFetch, playbackRoute } from './helpers.ts'

function context (fetchImpl: FetchLike, stateTtlSec = 5) {
  const config = makeConfig()
  return {
    file: { ...config.file, spotify: { ...config.file.spotify, stateTtlSec } },
    deps: { fetch: fetchImpl, sleep: async () => {} },
    api: {
      clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh', market: 'RU'
    }
  }
}

const PLAYING = {
  is_playing: true,
  device: { id: 'd653', name: 'VK Capsula Mini' },
  item: { name: 'Bohemian Rhapsody', artists: [{ name: 'Queen' }] }
}

describe('music_now state strings (02-implement.md §4.6, D7 — no location)', () => {
  it('playing → «Играет: трек — артист»', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch } = makeFakeFetch([playbackRoute(PLAYING)])
    const state = await buildMusicState(context(fetch))
    ok(state.music_now?.description === 'Что играет')
    ok(state.music_now?.value === 'Играет: Bohemian Rhapsody — Queen')
  })

  it('paused → «Пауза: …»', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch } = makeFakeFetch([playbackRoute({ ...PLAYING, is_playing: false })])
    const state = await buildMusicState(context(fetch))
    ok(state.music_now?.value === 'Пауза: Bohemian Rhapsody — Queen')
  })

  it('204 → «Ничего не играет»', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch } = makeFakeFetch([playbackRoute(null)])
    const state = await buildMusicState(context(fetch))
    ok(state.music_now?.value === 'Ничего не играет')
  })

  it('item without artists → name only', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch } = makeFakeFetch([playbackRoute({ is_playing: true, item: { name: 'Radio' } })])
    const state = await buildMusicState(context(fetch))
    ok(state.music_now?.value === 'Играет: Radio')
  })

  it('playing but item is null (ad break) → still «Играет»', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch } = makeFakeFetch([playbackRoute({ is_playing: true, item: null })])
    const state = await buildMusicState(context(fetch))
    ok(state.music_now?.value === 'Играет (неизвестно что).')
  })
})

describe('music_now TTL cache (R4)', () => {
  it('second call within TTL does not hit the API', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch, requests } = makeFakeFetch([playbackRoute(PLAYING)])
    const ctx = context(fetch)
    await buildMusicState(ctx)
    const second = await buildMusicState(ctx)
    ok(second.music_now?.value === 'Играет: Bohemian Rhapsody — Queen')
    ok(requests.filter(request => request.url.includes('/v1/me/player')).length === 1)
  })

  it('error with cached value → previous value returned (expired cache is still usable)', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch } = makeFakeFetch([playbackRoute(PLAYING)])
    const first = await buildMusicState(context(fetch))
    ok(first.music_now !== undefined)
    const failing: FetchLike = async () => {
      throw new Error('boom')
    }
    const second = await buildMusicState(context(failing))
    ok(second.music_now?.value === first.music_now.value)
  })

  it('error with no cache → {} (no prompt garbage)', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const failing: FetchLike = async () => {
      throw new Error('boom')
    }
    const state = await buildMusicState(context(failing))
    deepStrictEqual(state, {})
  })

  it('TTL expiry triggers a fresh fetch', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch, requests } = makeFakeFetch([playbackRoute(PLAYING)])
    const ctx = context(fetch, 1)
    await buildMusicState(ctx)
    // expire manually by constructing an already-stale cache timestamp
    await new Promise(resolve => { setTimeout(resolve, 1100) })
    await buildMusicState(ctx)
    ok(requests.filter(request => request.url.includes('/v1/me/player')).length === 2)
  })
})

describe('state catalog shape matches functionStateServerStateResponse', () => {
  it('entry is {description, value} with string value', async () => {
    resetTokenCacheForTests()
    resetStateCacheForTests()
    const { fetch } = makeFakeFetch([playbackRoute(PLAYING)])
    const state = await buildMusicState(context(fetch))
    const entry = state.music_now
    ok(entry !== undefined)
    ok(typeof entry.description === 'string')
    ok(typeof entry.value === 'string')
  })
})
