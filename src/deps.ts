import { sleep } from './util.ts'
import type { SpotifyDeps } from './spotify/api.ts'

/** Real network deps; tests pass their own {fetch, sleep} fakes. */
export function defaultSpotifyDeps (): SpotifyDeps {
  return { fetch: globalThis.fetch, sleep }
}
