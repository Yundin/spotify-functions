import type { SpeakerEntry } from './config.ts'
import type { SpotifyDevice } from './spotify/api.ts'

/**
 * Our deviceId — tolerant helper for the metadata asymmetry (00-context.md §3):
 * `callFunction`/`getState` receive `metadata.internal` DIRECTLY (so deviceId
 * sits at the top level), while `getFunctions` receives the full
 * `{internal, readyToUse}` object (deviceId one level deeper).
 */
export function extractDeviceId (metadata: unknown): string | undefined {
  if (metadata === null || typeof metadata !== 'object') return undefined
  const direct = (metadata as { deviceId?: unknown }).deviceId
  if (typeof direct === 'string' && direct.length > 0) return direct
  const internal = (metadata as { internal?: { deviceId?: unknown } }).internal
  if (internal !== null && typeof internal === 'object') {
    const nested = (internal as { deviceId?: unknown }).deviceId
    if (typeof nested === 'string' && nested.length > 0) return nested
  }
  return undefined
}

export type ResolveFailureReason = 'no-metadata' | 'unknown-device-id' | 'device-not-visible' | 'ambiguous-match'

export type ResolveResult =
  | { ok: true; speaker: SpeakerEntry; device: SpotifyDevice }
  | { ok: false; reason: ResolveFailureReason; text: string }

/**
 * D6 degradation visibility: true when the config has no speaker with a
 * non-empty our-deviceId, or the phrase metadata carries no deviceId at all —
 * caller logs a warn (the marusya-server patch may be missing).
 */
export function metadataMissing (speakers: SpeakerEntry[], metadata: unknown): boolean {
  const hasMappedIds = speakers.some(speaker => speaker.deviceId.length > 0)
  if (!hasMappedIds) return true
  return extractDeviceId(metadata) === undefined
}

/**
 * resolveSpotifyDevice (02-implement.md §4.4, R9):
 * - calibrated `spotifyDeviceId` has PRIORITY and is strict: when set but
 *   absent from the devices list the speaker is considered OFF — we do NOT
 *   fall back to `match`, otherwise «включи Queen» on a powered-off capsule
 *   would start music on the OTHER capsule (acceptance B5.2 forbids that);
 * - otherwise `match` — case-insensitive substring of the device name;
 *   0 or >1 matches = refusal with the found names listed.
 */
export function resolveSpotifyDevice (
  speaker: SpeakerEntry,
  devices: SpotifyDevice[]
): { ok: true; device: SpotifyDevice } | { ok: false; reason: ResolveFailureReason; candidates: string[] } {
  if (speaker.spotifyDeviceId.length > 0) {
    const exact = devices.find(device => device.id === speaker.spotifyDeviceId)
    if (exact !== undefined) return { ok: true, device: exact }
    return { ok: false, reason: 'device-not-visible', candidates: devices.map(device => device.name) }
  }

  if (speaker.match.length > 0) {
    const needle = speaker.match.toLowerCase()
    const matched = devices.filter(device => device.name.toLowerCase().includes(needle))
    if (matched.length === 1) return { ok: true, device: matched[0] as SpotifyDevice }
    return { ok: false, reason: matched.length === 0 ? 'device-not-visible' : 'ambiguous-match', candidates: matched.map(device => device.name) }
  }

  return { ok: false, reason: 'device-not-visible', candidates: devices.map(device => device.name) }
}

/**
 * resolveSpeaker (02-implement.md §4.4): the voice has no device argument
 * (D7 — «без имён»), the target is always the speaker the phrase was said on.
 *
 * 1. metadata deviceId → the config entry with that deviceId;
 * 2. no metadata / unknown deviceId → the single entry that resolves to
 *    exactly one Spotify device; with 2+ speakers resolvable — degradation
 *    (we cannot choose) — refusal.
 */
export function resolveSpeaker (
  speakers: SpeakerEntry[],
  metadata: unknown,
  devices: SpotifyDevice[]
): ResolveResult {
  const deviceId = extractDeviceId(metadata)

  if (deviceId !== undefined) {
    const speaker = speakers.find(candidate => candidate.deviceId === deviceId)
    if (speaker !== undefined) {
      const resolved = resolveSpotifyDevice(speaker, devices)
      if (resolved.ok) return { ok: true, speaker, device: resolved.device }
      if (resolved.reason === 'device-not-visible') {
        return { ok: false, reason: 'device-not-visible', text: DEVICE_NOT_VISIBLE_TEXT }
      }
      return { ok: false, reason: 'ambiguous-match', text: ambiguousText(resolved.candidates) }
    }
    // phrase from a device we don't map (e.g. test registration) → fallback below
  }

  const resolvable: Array<{ speaker: SpeakerEntry; device: SpotifyDevice }> = []
  for (const speaker of speakers) {
    const resolved = resolveSpotifyDevice(speaker, devices)
    if (resolved.ok) resolvable.push({ speaker, device: resolved.device })
  }
  if (resolvable.length === 1) {
    const only = resolvable[0] as { speaker: SpeakerEntry; device: SpotifyDevice }
    return { ok: true, speaker: only.speaker, device: only.device }
  }
  if (resolvable.length === 0) {
    return { ok: false, reason: 'device-not-visible', text: DEVICE_NOT_VISIBLE_TEXT }
  }
  return { ok: false, reason: 'no-metadata', text: NO_METADATA_TEXT }
}

export const DEVICE_NOT_VISIBLE_TEXT = 'Spotify: колонка не видна — включи её и попробуй ещё раз.'
const NO_METADATA_TEXT = 'Spotify: не поняла, с какой колонки команда — попробуй ещё раз.'

function ambiguousText (candidates: string[]): string {
  if (candidates.length === 0) return DEVICE_NOT_VISIBLE_TEXT
  return `Spotify: нашла несколько колонок (${candidates.join(', ')}) — уточни.`
}
