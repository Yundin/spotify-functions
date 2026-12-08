import { ok } from 'node:assert'
import { describe, it } from 'node:test'

import { extractDeviceId, metadataMissing, resolveSpeaker, resolveSpotifyDevice } from '../src/speakers.ts'
import { parseConfigFile } from '../src/config.ts'
import type { SpeakerEntry } from '../src/config.ts'
import type { SpotifyDevice } from '../src/spotify/api.ts'

const DEVICES: SpotifyDevice[] = [
  { id: 'spotify-device-564', is_active: false, name: 'VK Capsula #564', type: 'Speaker' },
  { id: 'spotify-device-653', is_active: true, name: 'VK Capsula Mini', type: 'Speaker' },
  { id: 'spotify-phone', is_active: false, name: 'Pixel 9 Pro', type: 'Smartphone' }
]

function speaker (overrides: Partial<SpeakerEntry>): SpeakerEntry {
  return parseConfigFile({ speakers: [{ deviceId: 'd', match: '', spotifyDeviceId: '', ...overrides }] }).speakers[0] as SpeakerEntry
}

describe('extractDeviceId: metadata asymmetry (00-context.md §3)', () => {
  it('callFunction/getState shape: deviceId at the top level', () => {
    ok(extractDeviceId({ deviceId: ':c:d:x', foo: 1 }) === ':c:d:x')
  })
  it('getFunctions shape: deviceId nested under internal', () => {
    ok(extractDeviceId({ internal: { deviceId: ':c:d:x' }, readyToUse: {} }) === ':c:d:x')
  })
  it('no deviceId / wrong types → undefined', () => {
    ok(extractDeviceId({}) === undefined)
    ok(extractDeviceId({ deviceId: '' }) === undefined)
    ok(extractDeviceId({ deviceId: 42 }) === undefined)
    ok(extractDeviceId(null) === undefined)
    ok(extractDeviceId('string') === undefined)
    ok(extractDeviceId({ internal: null }) === undefined)
  })
})

describe('metadataMissing (D6 degradation visibility)', () => {
  const speakers = [speaker({ deviceId: 'a', spotifyDeviceId: 'x' }), speaker({ deviceId: 'b', spotifyDeviceId: 'y' })]
  it('metadata without deviceId → true', () => {
    ok(metadataMissing(speakers, {}) === true)
    ok(metadataMissing(speakers, undefined) === true)
  })
  it('metadata with deviceId → false', () => {
    ok(metadataMissing(speakers, { deviceId: 'a' }) === false)
  })
  it('config without any our-deviceId → true even with metadata', () => {
    const unmapped = [speaker({ deviceId: '', spotifyDeviceId: 'x' })]
    ok(metadataMissing(unmapped, { deviceId: 'a' }) === true)
  })
})

describe('resolveSpotifyDevice: calibrated id is strict (R9 / acceptance B5.2)', () => {
  it('exact id wins even when match would also fit', () => {
    const s = speaker({ deviceId: 'd564', match: 'VK Capsula', spotifyDeviceId: 'spotify-device-653' })
    const result = resolveSpotifyDevice(s, DEVICES)
    ok(result.ok && result.device.id === 'spotify-device-653')
  })
  it('id set but device absent → NOT visible, NO match fallback (must not start music on the other speaker)', () => {
    const s = speaker({ deviceId: 'd564', match: 'VK Capsula', spotifyDeviceId: 'spotify-device-off' })
    const result = resolveSpotifyDevice(s, DEVICES)
    ok(!result.ok)
    ok(result.ok === false && result.reason === 'device-not-visible')
  })
  it('no id → match substring, case-insensitive; unique match wins', () => {
    const s = speaker({ deviceId: 'd', match: 'capsula mini' })
    const result = resolveSpotifyDevice(s, DEVICES)
    ok(result.ok && result.device.id === 'spotify-device-653')
  })
  it('match with >1 hits → ambiguous (both capsules match "VK Capsula")', () => {
    const s = speaker({ deviceId: 'd', match: 'VK Capsula' })
    const result = resolveSpotifyDevice(s, DEVICES)
    ok(!result.ok)
    ok(result.ok === false && result.reason === 'ambiguous-match')
    ok(result.ok === false && result.candidates.length === 2)
  })
  it('match with 0 hits → not visible', () => {
    const s = speaker({ deviceId: 'd', match: 'Sonos' })
    const result = resolveSpotifyDevice(s, DEVICES)
    ok(!result.ok && result.ok === false && result.reason === 'device-not-visible')
  })
})

describe('resolveSpeaker: «где сказали — там играет» (R6/D7)', () => {
  const speakers = [
    speaker({ deviceId: ':c:d:564', spotifyDeviceId: 'spotify-device-564' }),
    speaker({ deviceId: ':c:d:653', spotifyDeviceId: 'spotify-device-653' })
  ]

  it('phrase on #564 → device 564', () => {
    const result = resolveSpeaker(speakers, { deviceId: ':c:d:564' }, DEVICES)
    ok(result.ok && result.device.id === 'spotify-device-564')
  })
  it('phrase on #653 → device 653', () => {
    const result = resolveSpeaker(speakers, { deviceId: ':c:d:653' }, DEVICES)
    ok(result.ok && result.device.id === 'spotify-device-653')
  })
  it('nested internal shape also works', () => {
    const result = resolveSpeaker(speakers, { internal: { deviceId: ':c:d:564' } }, DEVICES)
    ok(result.ok && result.device.id === 'spotify-device-564')
  })
  it('unknown deviceId (e.g. test registration) → single-speaker fallback', () => {
    const single = [speaker({ deviceId: ':c:d:564', spotifyDeviceId: 'spotify-device-564' })]
    const result = resolveSpeaker(single, { deviceId: ':c:d:unknown' }, DEVICES)
    ok(result.ok && result.device.id === 'spotify-device-564')
  })
  it('no metadata with TWO resolvable speakers → degraded refusal (no-metadata)', () => {
    const result = resolveSpeaker(speakers, {}, DEVICES)
    ok(!result.ok)
    ok(result.ok === false && result.reason === 'no-metadata')
    ok(result.ok === false && !result.text.includes('http'))
  })
  it('no metadata with ONE resolvable speaker → fallback to it (D6 degradation)', () => {
    const single = [speaker({ deviceId: '', spotifyDeviceId: 'spotify-device-564' })]
    const result = resolveSpeaker(single, {}, DEVICES)
    ok(result.ok && result.device.id === 'spotify-device-564')
  })
  it('phrase on a powered-off capsule → «не видна», other capsule untouched (B5.2)', () => {
    const result = resolveSpeaker(speakers, { deviceId: ':c:d:653' }, [DEVICES[0] as SpotifyDevice, DEVICES[2] as SpotifyDevice])
    ok(!result.ok)
    ok(result.ok === false && result.reason === 'device-not-visible')
    ok(result.ok === false && result.text.includes('не видна'))
  })
})
