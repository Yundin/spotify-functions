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

/** Диагностика выдачи: сколько элементов, сколько null'ов, топ-5 имён — по каждой секции. */
export function summarizeResults (results: unknown): string {
  const data = (results ?? {}) as Record<string, { items?: Array<{ name?: string } | null> }>
  const parts: string[] = []
  for (const key of ['tracks', 'artists', 'playlists', 'albums']) {
    const items = data[key]?.items
    if (items === undefined) continue
    const valid = items.filter(item => item !== null && item !== undefined)
    const nulls = items.length - valid.length
    const top = valid.slice(0, 5).map(item => `«${item.name ?? '?'}»`).join(' | ')
    parts.push(`${key} ${valid.length}шт${nulls > 0 ? ` (+${nulls} null)` : ''}: ${top}`)
  }
  return parts.length > 0 ? parts.join('; ') : 'пусто'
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
  logger.info(`search «${query}» type=${types} market=${context.api.market}: ${summarizeResults(results)}`)
  const picked = pickSearchResult(results, section)
  if (picked === undefined) return `Spotify: не нашла ${query}.`
  logger.info(`music_play: picked ${picked.section} «${picked.item.name}» (search «${query}»)`)
  let body: PlayBody
  if (picked.section === 'tracks') {
    // продолжение «как у Spotify»: recommendations/radio API закрыты (удалены из
    // Personal-tier reference 2026), собираем радио из живого поиска — трек + топ-треки
    // исполнителя; фолбэк — альбом с offset, затем голый uris
    const radio = await buildTrackRadioUris(context, picked.item)
    body = radio !== undefined ? { uris: radio } : buildPlayBody(picked.item, picked.section)
  } else {
    body = buildPlayBody(picked.item, picked.section)
  }
  await apiPlay(context.deps, context.api, target.device.id, body)

  if (picked.section === 'tracks') {
    const artist = artistNames(picked.item)
    return artist.length > 0 ? `Играет: ${picked.item.name} — ${artist}` : `Играет: ${picked.item.name}`
  }
  if (picked.section === 'albums') return `Играет альбом: ${picked.item.name}`
  if (picked.section === 'playlists') return `Играет плейлист: ${picked.item.name}`
  return `Играет: ${picked.item.name}`
}

export interface PlayBody {
  uris?: string[]
  context_uri?: string
  offset?: { uri: string }
}

/**
 * Build the PUT /me/player/play body for non-track sections (artist/album/playlist):
 * context_uri = the whole context (queue natural).
 * For tracks buildTrackRadioUris usually wins; this is the fallback chain:
 * ALBUM context + offset to the track (a bare `uris` context is one track with an
 * empty queue — then «дальше» skips past it and playback stops; owner report,
 * acceptance 08.12.2026). offset is documented for album/playlist contexts only
 * (artist context + offset = 400, проверено). Fallback of the fallback: uris.
 */
export function buildPlayBody (item: SearchItem, section: PickedResult['section']): PlayBody {
  if (section !== 'tracks') return { context_uri: item.uri }
  const albumUri = item.album?.uri
  if (typeof albumUri === 'string' && albumUri.startsWith('spotify:album:')) {
    return { context_uri: albumUri, offset: { uri: item.uri } }
  }
  return { uris: [item.uri] }
}

/**
 * Track radio from the ALIVE search endpoint (official, GET /search, limit ≤ 10):
 * seed track first, then the artist's other tracks (search q=<artist> returns the
 * popular ones, RU and EN — проверено live 08.12.2026). This is the closest legal
 * equivalent of Spotify's song radio: the real recommendations/radio endpoints are
 * removed from the Web API (reference pages 404; live: /recommendations 404,
 * /artists/{id}/top-tracks 403 — Personal tier, 08.12.2026).
 * Any search failure → undefined (caller falls back to album/uris).
 */
export async function buildTrackRadioUris (context: MusicContext, seed: SearchItem): Promise<string[] | undefined> {
  const artistName = (seed.artists ?? []).map(artist => artist.name).find(name => name.length > 0)
  if (artistName === undefined) return undefined
  try {
    const results = await search(context.deps, context.api, artistName, 'track')
    const uris = (results?.tracks?.items ?? [])
      .filter(item => item !== null && item !== undefined &&
        typeof item.uri === 'string' && item.uri.length > 0 && item.uri !== seed.uri)
      .map(item => item.uri)
    if (uris.length === 0) return undefined
    return [seed.uri, ...uris.slice(0, 9)]
  } catch (error) {
    logger.warn(`track radio search failed, falling back: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

export interface PickedResult {
  item: SearchItem
  section: 'albums' | 'artists' | 'playlists' | 'tracks'
}

/**
 * Spotify sometimes puts NULL entries into search items (removed/unavailable
 * playlists — owner report 08.12.2026: «найди плейлист» крашился на null[0]).
 * Take the first entry that is a real item with a uri.
 */
function firstValid (items?: Array<SearchItem | null>): SearchItem | undefined {
  return (items ?? []).find((item): item is SearchItem =>
    item !== null && item !== undefined &&
    typeof item.uri === 'string' && item.uri.length > 0)
}

export function pickSearchResult (results: unknown, section: string | undefined): PickedResult | undefined {
  const sections = pickSections(results) as Record<string, Array<SearchItem | null> | undefined>
  if (section !== undefined) {
    const first = firstValid(sections[section])
    return first !== undefined ? { item: first, section: section as PickedResult['section'] } : undefined
  }
  for (const key of DEFAULT_TYPE_PRIORITY) {
    const first = firstValid(sections[key])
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
