import { deepStrictEqual, ok, throws } from 'node:assert'
import { describe, it } from 'node:test'

import { parseConfigFile, parseEnvironment, spotifyConfigured } from '../src/config.ts'
import { makeConfig } from './helpers.ts'

describe('config validation (R2)', () => {
  it('secrets are optional — service starts degraded', () => {
    const env = parseEnvironment({})
    ok(env.SPOTIFY_CLIENT_ID === undefined)
    ok(env.PORT === 8080)
    ok(env.CONFIG_PATH === 'config.yaml')
  })
  it('PORT parses to a number', () => {
    ok(parseEnvironment({ PORT: '9000' }).PORT === 9000)
  })
  it('empty config file → speakers [] and spotify defaults', () => {
    const file = parseConfigFile({})
    deepStrictEqual(file.speakers, [])
    ok(file.spotify.stateTtlSec === 5)
    ok(file.spotify.market === 'RU')
  })
  it('speaker entry: names optional, defaults filled', () => {
    const file = parseConfigFile({ speakers: [{ deviceId: 'x' }] })
    ok(file.speakers[0]?.match === 'VK Capsula')
    ok(file.speakers[0]?.spotifyDeviceId === '')
    deepStrictEqual(file.speakers[0]?.names, [])
  })
  it('market must be a real code', () => {
    throws(() => parseConfigFile({ spotify: { market: '' } }))
    ok(parseConfigFile({ spotify: { market: 'US' } }).spotify.market === 'US')
  })
  it('stateTtlSec bounds', () => {
    throws(() => parseConfigFile({ spotify: { stateTtlSec: 0 } }))
    throws(() => parseConfigFile({ spotify: { stateTtlSec: 61 } }))
  })
  it('spotifyConfigured: needs all three secrets AND speakers (R2)', () => {
    ok(spotifyConfigured(makeConfig()) === true)
    ok(spotifyConfigured(makeConfig({ SPOTIFY_CLIENT_ID: '' })) === false)
    ok(spotifyConfigured(makeConfig({ SPOTIFY_CLIENT_SECRET: undefined })) === false)
    ok(spotifyConfigured(makeConfig({ SPOTIFY_REFRESH_TOKEN: '' })) === false)
    ok(spotifyConfigured(makeConfig({}, [])) === false)
    ok(spotifyConfigured(makeConfig({}, null)) === false)
  })
})
