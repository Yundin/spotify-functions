import { z } from 'zod'

import type { Config } from '../config.ts'
import { logger } from '../logger.ts'
import {
  getCurrentPlayback,
  getDevices,
  next as apiNext,
  pause as apiPause,
  play as apiPlay,
  previous as apiPrevious,
  PremiumRequiredError,
  RateLimitError,
  search,
  DeviceNotVisibleError
} from '../spotify/api.ts'
import type { SearchItem, SpotifyApiConfig, SpotifyDeps } from '../spotify/api.ts'
import { metadataMissing, resolveSpeaker } from '../speakers.ts'
import { TimeoutError, HttpStatusError } from '../util.ts'

export interface MusicContext {
  config: Config
  deps: SpotifyDeps
  api: SpotifyApiConfig
  /** metadata as received from the processor (tolerant to both shapes, §3) */
  metadata: unknown
}

const playArguments = z.object({
  query: z.string().trim().min(1),
  type: z.enum(['track', 'artist', 'album', 'playlist']).optional()
}).strict()

const emptyArguments = z.object({}).strict()

/** priority without a type hint (D8): track → artist → playlist */
const DEFAULT_TYPE_PRIORITY = ['tracks', 'artists', 'playlists'] as const
const SEARCH_SECTION_BY_TYPE: Record<string, string> = {
  track: 'tracks',
  artist: 'artists',
  album: 'albums',
  playlist: 'playlists'
}

function warnIfDegraded (context: MusicContext): void {
  if (metadataMissing(context.config.file.speakers, context.metadata)) {
    logger.warn('metadata.deviceId is missing — degraded mode: target chosen by fallback (D6)')
  }
}

function notVisibleText (): string {
  return 'Spotify: колонка не видна — включи её и попробуй ещё раз.'
}

function failureText (error: unknown): string {
  if (error instanceof DeviceNotVisibleError) return notVisibleText()
  if (error instanceof PremiumRequiredError) return 'Spotify: для этого нужен Premium-аккаунт.'
  if (error instanceof RateLimitError) return 'Spotify: подожди минуту, лимит запросов.'
  if (error instanceof TimeoutError) return 'Spotify: не отвечает, попробуй позже.'
  if (error instanceof HttpStatusError) return 'Spotify: сервис сейчас недоступен, попробуй позже.'
  if (error instanceof z.ZodError) return 'Не поняла параметры запроса, попробуй переформулировать.'
  logger.warn(`music handler failed: ${error instanceof Error ? error.message : String(error)}`)
  return 'Spotify: что-то не так с сервисом, попробуй позже.'
}

function artistNames (item: SearchItem): string {
  return (item.artists ?? []).map(artist => artist.name).filter(name => name.length > 0).join(', ')
}

/**
 * music_play (02-implement.md §4.5): resolveSpeaker → search → pick
 * (type hint, else track→artist→playlist) → play (transfer+play in one call).
 * D7: no device argument, plays where the phrase was said; response has no
 * speaker location.
 */
export async function musicPlay (context: MusicContext, args: unknown): Promise<string> {
  const { query, type } = playArguments.parse(args ?? {})
  warnIfDegraded(context)

  const devices = await getDevices(context.deps, context.api)
  const target = resolveSpeaker(context.config.file.speakers, context.metadata, devices)
  if (!target.ok) return target.text

  const section = type !== undefined ? SEARCH_SECTION_BY_TYPE[type] : undefined
  // тип для /v1/search — В ЕДИНСТВЕННОМ ЧИСЛЕ (track/artist/album/playlist);
  // мульти-type через запятую — только для дефолт-приоритета (D8)
  const types = type ?? 'track,artist,playlist'
  const results = await search(context.deps, context.api, query, types)
  const picked = pickSearchResult(results, section)
  if (picked === undefined) return `Spotify: не нашла ${query}.`

  const body = picked.item.uri.startsWith('spotify:track:')
    ? { uris: [picked.item.uri] }
    : { context_uri: picked.item.uri }
  await apiPlay(context.deps, context.api, target.device.id, body)

  if (picked.section === 'tracks') {
    const artist = artistNames(picked.item)
    return artist.length > 0 ? `Играет: ${picked.item.name} — ${artist}` : `Играет: ${picked.item.name}`
  }
  if (picked.section === 'albums') return `Играет альбом: ${picked.item.name}`
  if (picked.section === 'playlists') return `Играет плейлист: ${picked.item.name}`
  return `Играет: ${picked.item.name}`
}

export interface PickedResult {
  item: SearchItem
  section: 'albums' | 'artists' | 'playlists' | 'tracks'
}

export function pickSearchResult (results: unknown, section: string | undefined): PickedResult | undefined {
  const sections = pickSections(results) as Record<string, SearchItem[] | undefined>
  if (section !== undefined) {
    const first = sections[section]?.[0]
    return first !== undefined ? { item: first, section: section as PickedResult['section'] } : undefined
  }
  for (const key of DEFAULT_TYPE_PRIORITY) {
    const first = sections[key]?.[0]
    if (first !== undefined) return { item: first, section: key }
  }
  return undefined
}

type Sections = { [key in 'tracks' | 'artists' | 'playlists' | 'albums']: SearchItem[] | undefined }

function pickSections (results: unknown): Sections {
  const data = (results ?? {}) as {
    tracks?: { items?: SearchItem[] }
    artists?: { items?: SearchItem[] }
    playlists?: { items?: SearchItem[] }
    albums?: { items?: SearchItem[] }
  }
  return {
    tracks: data.tracks?.items,
    artists: data.artists?.items,
    playlists: data.playlists?.items,
    albums: data.albums?.items
  }
}

/**
 * Active-player rule (02-implement.md §4.5): one active player per account.
 * pause/resume/next/previous always target the ACTIVE device from
 * GET /v1/me/player — «выключи музыку» on one capsule stops the other one
 * when it is the one playing. Nothing active → «Ничего не играет».
 */
export async function musicControl (
  context: MusicContext,
  command: 'pause' | 'resume' | 'next' | 'previous'
): Promise<string> {
  warnIfDegraded(context)

  const playback = await getCurrentPlayback(context.deps, context.api)
  const activeDeviceId = playback?.device?.id
  if (playback === undefined || activeDeviceId === undefined || activeDeviceId.length === 0) {
    return 'Ничего не играет.'
  }
  if (command === 'resume' && playback.is_playing) return 'Уже играет.'

  if (command === 'pause') await apiPause(context.deps, context.api, activeDeviceId)
  if (command === 'resume') await apiPlay(context.deps, context.api, activeDeviceId, {})
  if (command === 'next') await apiNext(context.deps, context.api, activeDeviceId)
  if (command === 'previous') await apiPrevious(context.deps, context.api, activeDeviceId)

  if (command === 'pause') return 'Пауза.'
  if (command === 'resume') return 'Играю.'
  if (command === 'next') return 'Дальше.'
  return 'Предыдущий.'
}

export { failureText }

/**
 * Catalog argument schemas (processor feeds them to the LLM). D7: NO device
 * argument; descriptions do not mention switching speakers. If the owner ever
 * fills `names` in config (D7 future branch), the description embeds them.
 */
export function playDescription (config: Config): string {
  const names = config.file.speakers.flatMap(speaker => speaker.names)
  const switchHint = names.length > 0
    ? ` Можно переключить колонку: ${names.join(', ')} (device).`
    : ''
  return `Включить музыку в Spotify: «включи Queen» → query="Queen", type="artist"; «поставь музыку для готовки» → query="cooking dinner music", type="playlist". type: track/artist/album/playlist — если непонятно, не указывай.${switchHint}`
}

export const musicFunctionNames = ['music_play', 'music_pause', 'music_resume', 'music_next', 'music_previous'] as const

export function safeHandler (handler: (context: MusicContext, args: unknown) => Promise<string>): (context: MusicContext, args: unknown) => Promise<string> {
  return async (context, args) => {
    try {
      return await handler(context, args)
    } catch (error) {
      return failureText(error)
    }
  }
}
