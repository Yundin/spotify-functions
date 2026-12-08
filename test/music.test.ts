import { deepStrictEqual, ok } from 'node:assert'
import { describe, it } from 'node:test'

import { buildRegistry, dispatchFunction } from '../src/registry.ts'
import type { SearchItem } from '../src/spotify/api.ts'
import type { FetchLike } from '../src/util.ts'
import {
  commandRoute,
  deviceRoute,
  freshRegistry,
  makeFakeFetch,
  playbackRoute,
  resetCaches,
  searchRoute
} from './helpers.ts'

describe('catalog: R2 publishing rules', () => {
  it('no secrets → empty catalog', async () => {
    const { fetch } = makeFakeFetch([])
    const registry = await freshRegistry(fetch, {
      SPOTIFY_CLIENT_ID: '', SPOTIFY_CLIENT_SECRET: '', SPOTIFY_REFRESH_TOKEN: ''
    })
    deepStrictEqual(registry.catalog, {})
    ok(registry.spotifyConfigured === false)
  })
  it('secrets but no speakers → empty catalog', async () => {
    const { fetch } = makeFakeFetch([])
    const registry = await freshRegistry(fetch, {}, [])
    deepStrictEqual(registry.catalog, {})
  })
  it('full config → exactly 5 music_* functions, all hasResponse (R3)', async () => {
    const { fetch } = makeFakeFetch([])
    const registry = await freshRegistry(fetch)
    deepStrictEqual(Object.keys(registry.catalog).sort(),
      ['music_next', 'music_pause', 'music_play', 'music_previous', 'music_resume'])
    for (const entry of Object.values(registry.catalog)) ok(entry.hasResponse === true)
  })
  it('music_play has NO device argument and does not mention switching (D7)', async () => {
    const { fetch } = makeFakeFetch([])
    const registry = await freshRegistry(fetch)
    const play = registry.catalog.music_play as { arguments: { properties: Record<string, unknown> }; description: string }
    ok(!('device' in play.arguments.properties))
    ok(!/кухне|спальне|device/i.test(play.description))
  })
})

describe('music_play end-to-end (fake fetch)', () => {
  const SEARCH = {
    tracks: { items: [{ uri: 'spotify:track:abc', name: 'Bohemian Rhapsody', artists: [{ name: 'Queen' }] }] },
    artists: { items: [{ uri: 'spotify:artist:xyz', name: 'Queen' }] },
    playlists: { items: [{ uri: 'spotify:playlist:p', name: 'Cooking Music' }] }
  }

  it('default priority track→artist→playlist; track WITHOUT album → uris; answer names the track', async () => {
    const { fetch, requests } = makeFakeFetch([deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]), searchRoute(SEARCH), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok)
    ok(result.response === 'Играет: Bohemian Rhapsody — Queen')
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined && play.method === 'PUT')
    ok(play.body === JSON.stringify({ uris: ['spotify:track:abc'] }))
    ok(play.url.includes('device_id=spotify-device-564'))
  })

  it('track WITH album → album context + offset (fallback when radio search yields nothing new)', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      searchRoute({ tracks: { items: [{ uri: 'spotify:track:abc', name: 'Bohemian Rhapsody', artists: [{ name: 'Queen' }], album: { uri: 'spotify:album:night' } }] } }),
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Bohemian Rhapsody', type: 'track' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response === 'Играет: Bohemian Rhapsody — Queen')
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined)
    ok(play.body === JSON.stringify({ context_uri: 'spotify:album:night', offset: { uri: 'spotify:track:abc' } }))
  })

  it('track radio: uris = seed + artist tracks (recommendations API is dead — search is the source)', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      {
        match: url => url.pathname === '/v1/search',
        respond: url => {
          const q = url.searchParams.get('q') ?? ''
          ok(url.searchParams.get('type') === 'track')
          if (q === 'Bohemian Rhapsody') {
            return new Response(JSON.stringify({ tracks: { items: [{ uri: 'spotify:track:seed', name: 'Bohemian Rhapsody', artists: [{ name: 'Queen' }] }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          // radio search: по имени артиста
          return new Response(JSON.stringify({ tracks: { items: [
            { uri: 'spotify:track:seed', name: 'Bohemian Rhapsody', artists: [{ name: 'Queen' }] },
            null,
            { uri: 'spotify:track:r1', name: 'Killer Queen', artists: [{ name: 'Queen' }] },
            { uri: 'spotify:track:r2', name: 'The Show Must Go On', artists: [{ name: 'Queen' }] }
          ] } }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      },
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Bohemian Rhapsody', type: 'track' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response === 'Играет: Bohemian Rhapsody — Queen')
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined)
    ok(play.body === JSON.stringify({ uris: ['spotify:track:seed', 'spotify:track:r1', 'spotify:track:r2'] }))
  })

  it('radio search failure → falls back to album context, music still plays', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      searchRoute({ tracks: { items: [{ uri: 'spotify:track:abc', name: 'X', artists: [{ name: 'Y' }], album: { uri: 'spotify:album:a' } }] } }),
      {
        // второй поиск (радио) — 500
        match: url => url.pathname === '/v1/search' && (url.searchParams.get('q') ?? '') === 'Y',
        respond: () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })
      },
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'X', type: 'track' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response === 'Играет: X — Y')
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined && play.body === JSON.stringify({ context_uri: 'spotify:album:a', offset: { uri: 'spotify:track:abc' } }))
  })

  it('null entries in search items are skipped, not a crash (owner report 08.12.2026)', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      searchRoute({ playlists: { items: [null, { uri: 'spotify:playlist:p', name: 'Cooking Music' }] } }),
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'cooking', type: 'playlist' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response === 'Играет плейлист: Cooking Music')
    ok(requests.some(request => request.url.includes('/v1/me/player/play')))
  })

  it('all-null items → «не нашла», no play call', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      searchRoute({ playlists: { items: [null, null] } }),
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'cooking', type: 'playlist' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response.includes('не нашла'))
    ok(!requests.some(request => request.url.includes('/v1/me/player/play')))
  })

  it('type=playlist → first playlist, context_uri', async () => {
    const { fetch, requests } = makeFakeFetch([deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]), searchRoute(SEARCH), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'cooking dinner music', type: 'playlist' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok)
    ok(result.response === 'Играет плейлист: Cooking Music')
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined && play.body === JSON.stringify({ context_uri: 'spotify:playlist:p' }))
  })

  it('type=artist → answer without track name', async () => {
    const { fetch } = makeFakeFetch([deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]), searchRoute(SEARCH), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen', type: 'artist' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok)
    ok(result.response === 'Играет: Queen')
  })

  it('nothing found → «не нашла», no play call', async () => {
    const { fetch, requests } = makeFakeFetch([deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]), searchRoute({ tracks: { items: [] }, artists: { items: [] }, playlists: { items: [] } }), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'фырпрлт' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok)
    ok(result.response.includes('не нашла'))
    ok(!requests.some(request => request.url.includes('/v1/me/player/play')))
  })

  it('search query is URLSearchParams-decoded (cyrillic survives)', async () => {
    let seenQ = ''
    const { fetch } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      {
        match: url => url.pathname === '/v1/search',
        respond: url => {
          if (seenQ === '') seenQ = url.searchParams.get('q') ?? '' // первый вызов — поиск фразы
          return new Response(JSON.stringify(SEARCH), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      },
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    await dispatchFunction(registry, 'music_play', { query: 'кино' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(seenQ === 'кино')
  })

  it('search limit is 10 (API range 1–10; больше валидных против null-перемешивания)', async () => {
    let seenLimit = ''
    const { fetch } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      {
        match: url => url.pathname === '/v1/search',
        respond: url => {
          seenLimit = url.searchParams.get('limit') ?? ''
          return new Response(JSON.stringify(SEARCH), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      },
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(seenLimit === '10')
  })

  it('album hint → albums section, context_uri', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      searchRoute({ albums: { items: [{ uri: 'spotify:album:a', name: 'A Night at the Opera' }] } }),
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Night at the Opera', type: 'album' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response === 'Играет альбом: A Night at the Opera')
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined && play.body === JSON.stringify({ context_uri: 'spotify:album:a' }))
  })

  it('playing on #653 (metadata 653) targets device 653, not 564', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([
        { id: 'spotify-device-564', name: 'VK Capsula #564' },
        { id: 'spotify-device-653', name: 'VK Capsula Mini' }
      ]),
      searchRoute(SEARCH),
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-653' })
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined && play.url.includes('device_id=spotify-device-653'))
  })

  it('metadata missing with two speakers → refusal without playing (degradation)', async () => {
    const { fetch, requests } = makeFakeFetch([
      deviceRoute([
        { id: 'spotify-device-564', name: 'VK Capsula #564' },
        { id: 'spotify-device-653', name: 'VK Capsula Mini' }
      ]),
      searchRoute(SEARCH),
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen' }, {})
    ok(result.ok && !result.response.includes('Играет'))
    ok(!requests.some(request => request.url.includes('/v1/me/player/play')))
  })
})

describe('controls: active-player rule (02-implement.md §4.5)', () => {
  const PLAYBACK_ON_653 = {
    is_playing: true,
    device: { id: 'spotify-device-653', name: 'VK Capsula Mini' },
    item: { name: 'Starman', artists: [{ name: 'Queen' }] }
  }

  it('«пауза» said on #564 while #653 plays → pause targets the ACTIVE device (B3.4)', async () => {
    const { fetch, requests } = makeFakeFetch([playbackRoute(PLAYBACK_ON_653), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_pause', {}, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response === 'Пауза.')
    const pause = requests.find(request => request.url.includes('/v1/me/player/pause'))
    ok(pause !== undefined && pause.method === 'PUT')
    ok(pause.url.includes('device_id=spotify-device-653'))
  })

  it('next/previous are POST (play/pause are PUT — 405 otherwise)', async () => {
    const { fetch, requests } = makeFakeFetch([playbackRoute(PLAYBACK_ON_653), commandRoute()])
    const registry = await freshRegistry(fetch)
    await dispatchFunction(registry, 'music_next', {}, {})
    await dispatchFunction(registry, 'music_previous', {}, {})
    const nextReq = requests.find(request => request.url.includes('/v1/me/player/next'))
    const prevReq = requests.find(request => request.url.includes('/v1/me/player/previous'))
    ok(nextReq !== undefined && nextReq.method === 'POST')
    ok(prevReq !== undefined && prevReq.method === 'POST')
  })

  it('nothing playing (204) → «Ничего не играет», no command issued', async () => {
    const { fetch, requests } = makeFakeFetch([playbackRoute(null), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_pause', {}, {})
    ok(result.ok && result.response === 'Ничего не играет.')
    ok(!requests.some(request => request.url.includes('/v1/me/player/pause')))
  })

  it('resume while playing → «Уже играет» without restarting', async () => {
    const { fetch, requests } = makeFakeFetch([playbackRoute(PLAYBACK_ON_653), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_resume', {}, {})
    ok(result.ok && result.response === 'Уже играет.')
    ok(!requests.some(request => request.url.includes('/v1/me/player/play')))
  })

  it('resume on paused playback → PUT play on the paused device', async () => {
    const { fetch, requests } = makeFakeFetch([playbackRoute({ ...PLAYBACK_ON_653, is_playing: false }), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_resume', {}, {})
    ok(result.ok && result.response === 'Играю.')
    const play = requests.find(request => request.url.includes('/v1/me/player/play'))
    ok(play !== undefined && play.url.includes('device_id=spotify-device-653'))
  })
})

describe('failures: R8 texts (no URLs, Russian, dispatch never throws)', () => {
  it('401 even after refresh → auth failure text', async () => {
    const { fetch } = makeFakeFetch([
      {
        match: () => true,
        respond: () => new Response('{"error":"invalid_token"}', { status: 401, headers: { 'content-type': 'application/json' } })
      }
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_pause', {}, {})
    ok(result.ok)
    ok(result.response.length > 0 && !result.response.includes('http'))
  })

  it('401 → refresh once → retry succeeds', async () => {
    let devicesCalls = 0
    const { fetch, requests } = makeFakeFetch([
      {
        match: url => url.pathname === '/v1/me/player/devices',
        respond: () => {
          devicesCalls += 1
          // first call: stale token (401); after invalidateToken+refresh — ok
          return devicesCalls === 1
            ? new Response('{"error":"invalid_token"}', { status: 401, headers: { 'content-type': 'application/json' } })
            : new Response(JSON.stringify({ devices: [{ id: 'spotify-device-564', name: 'VK Capsula #564', type: 'Speaker', is_active: false }] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      },
      searchRoute({ tracks: { items: [{ uri: 'spotify:track:abc', name: 'X', artists: [{ name: 'Y' }] }] } }),
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(devicesCalls === 2)
    ok(result.ok && result.response === 'Играет: X — Y')
    const tokenCalls = requests.filter(request => request.url.includes('/api/token')).length
    ok(tokenCalls >= 2) // initial + refresh after 401
  })

  it('device off (404 on play) → «не видна» hint', async () => {
    const { fetch } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      searchRoute({ tracks: { items: [{ uri: 'spotify:track:abc', name: 'X', artists: [{ name: 'Y' }] }] } }),
      {
        match: url => url.pathname === '/v1/me/player/play',
        respond: () => new Response('{"error":{"message":"Device not found"}}', { status: 404, headers: { 'content-type': 'application/json' } })
      }
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok)
    ok(result.response.includes('не видна'))
  })

  it('403 → Premium text', async () => {
    const { fetch } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      searchRoute({ tracks: { items: [{ uri: 'spotify:track:abc', name: 'X' }] } }),
      {
        match: url => url.pathname === '/v1/me/player/play',
        respond: () => new Response('{"error":{"reason":"PREMIUM_REQUIRED"}}', { status: 403, headers: { 'content-type': 'application/json' } })
      }
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response.includes('Premium'))
  })

  it('429 with Retry-After ≤ 5 → one retry, then success', async () => {
    let searchCalls = 0
    const { fetch } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      {
        match: url => url.pathname === '/v1/search',
        respond: () => {
          searchCalls += 1
          if (searchCalls === 1) {
            return new Response('{"error":{"message":"rate limited"}}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } })
          }
          return new Response(JSON.stringify({ tracks: { items: [{ uri: 'spotify:track:abc', name: 'X', artists: [{ name: 'Y' }] }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      },
      commandRoute()
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && result.response === 'Играет: X — Y')
    ok(searchCalls >= 2) // 429+retry на первом поиске + радио-поиск по артисту
  })

  it('429 with Retry-After > 5 s → refuse immediately (R8)', async () => {
    let calls = 0
    const { fetch } = makeFakeFetch([
      deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]),
      {
        match: url => url.pathname === '/v1/search',
        respond: () => {
          calls += 1
          return new Response('{}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } })
        }
      }
    ])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'Queen' }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok)
    ok(result.response.includes('лимит'))
    ok(calls === 1)
  })

  it('timeout → «не отвечает»', async () => {
    const { TimeoutError } = await import('../src/util.ts')
    const failingFetch: FetchLike = async () => {
      throw new TimeoutError('https://api.spotify.com/v1/me/player', 10000)
    }
    const registry = await freshRegistry(failingFetch)
    const result = await dispatchFunction(registry, 'music_pause', {}, {})
    ok(result.ok && result.response.includes('не отвечает'))
  })

  it('network garbage → generic text, no URL/exception leak', async () => {
    const failingFetch: FetchLike = async () => {
      throw new Error('fetch failed ECONNREFUSED https://api.spotify.com/secret-path')
    }
    const registry = await freshRegistry(failingFetch)
    const result = await dispatchFunction(registry, 'music_play', { query: 'x' }, {})
    ok(result.ok)
    ok(!result.response.includes('http') && !result.response.includes('ECONNREFUSED'))
  })

  it('broken arguments → «не поняла»', async () => {
    const { fetch } = makeFakeFetch([deviceRoute([{ id: 'spotify-device-564', name: 'VK Capsula #564' }]), searchRoute({}), commandRoute()])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'music_play', { wrong: true }, { deviceId: ':c:d:capsula_mini:test-564' })
    ok(result.ok && /не поняла/i.test(result.response))
  })

  it('unknown function → ok:false (404 semantics)', async () => {
    const { fetch } = makeFakeFetch([])
    const registry = await freshRegistry(fetch)
    const result = await dispatchFunction(registry, 'get_weather', {}, {})
    ok(!result.ok)
  })
})

describe('authorization never leaks into catalog (A2)', () => {
  it('catalog JSON contains no secrets', async () => {
    resetCaches()
    const { fetch } = makeFakeFetch([])
    const registry = await freshRegistry(fetch)
    const json = JSON.stringify(registry.catalog)
    ok(!json.includes('client-secret') && !json.includes('refresh-token'))
  })
})
