import { spotifyConfigured } from './config.ts'
import type { Config } from './config.ts'
import { logger } from './logger.ts'
import { musicPlay, musicControl, safeHandler, playDescription } from './functions/music.ts'
import type { MusicContext } from './functions/music.ts'
import { defaultSpotifyDeps } from './deps.ts'
import type { SpotifyDeps } from './spotify/api.ts'

export interface FunctionDefinition {
  name: string
  description: string
  arguments: object
  handler: (context: MusicContext, args: unknown) => Promise<string>
  /** R5: control functions are never cached */
  cacheTtlMs: number
}

export interface Registry {
  config: Config
  deps: SpotifyDeps
  definitions: FunctionDefinition[]
  catalog: Record<string, { arguments: object; description: string; hasResponse: boolean }>
  spotifyConfigured: boolean
}

/**
 * R2: music_* are published only when the three Spotify secrets AND the
 * speakers mapping are present; otherwise the catalog is empty and the rest
 * of the stack sees a healthy but silent server.
 */
export function buildRegistry (config: Config, deps: SpotifyDeps = defaultSpotifyDeps()): Registry {
  const configured = spotifyConfigured(config)
  const definitions: FunctionDefinition[] = []

  if (configured) {
    const api = {
      clientId: config.env.SPOTIFY_CLIENT_ID ?? '',
      clientSecret: config.env.SPOTIFY_CLIENT_SECRET ?? '',
      refreshToken: config.env.SPOTIFY_REFRESH_TOKEN ?? '',
      market: config.file.spotify.market
    }

    definitions.push(
      {
        name: 'music_play',
        description: playDescription(config),
        arguments: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Что включить: «Queen», «Bohemian Rhapsody», «музыка для готовки».' },
            type: { type: 'string', enum: ['track', 'artist', 'album', 'playlist'], description: 'Подсказка типа. Для «музыка для …» — playlist с англоязычным query (D8). Не указывай, если не уверена.' }
          },
          required: ['query']
        },
        handler: safeHandler(musicPlay),
        cacheTtlMs: 0
      },
      ...(['music_pause', 'music_resume', 'music_next', 'music_previous'] as const).map(name => ({
        name,
        description: CONTROL_DESCRIPTIONS[name],
        arguments: { type: 'object', properties: {}, required: [] },
        handler: safeHandler((ctx: MusicContext, _args: unknown) => musicControl(ctx, CONTROL_COMMANDS[name])),
        cacheTtlMs: 0
      }))
    )

    logger.info(`spotify configured: ${definitions.length} music functions, market=${api.market}, speakers=${config.file.speakers.length}`)
  } else {
    logger.info('spotify NOT configured (secrets or speakers missing) — music_* not published (R2)')
  }

  const catalog = Object.fromEntries(definitions.map(definition => [
    definition.name,
    { arguments: definition.arguments, description: definition.description, hasResponse: true }
  ]))

  return { config, deps, definitions, catalog, spotifyConfigured: configured }
}

const CONTROL_DESCRIPTIONS: Record<'music_pause' | 'music_resume' | 'music_next' | 'music_previous', string> = {
  music_pause: 'Поставить музыку на паузу (на той колонке, что сейчас играет).',
  music_resume: 'Продолжить музыку после паузы.',
  music_next: 'Следующий трек.',
  music_previous: 'Предыдущий трек.'
}

const CONTROL_COMMANDS: Record<'music_pause' | 'music_resume' | 'music_next' | 'music_previous', 'pause' | 'resume' | 'next' | 'previous'> = {
  music_pause: 'pause',
  music_resume: 'resume',
  music_next: 'next',
  music_previous: 'previous'
}

export interface DispatchResult {
  ok: boolean
  response: string
}

/**
 * R3: every known-function call returns a valid response string; failures
 * become human-readable Russian text (handlers are wrapped in safeHandler),
 * never exceptions or 5xx. `metadata` is the processor-provided metadata
 * (tolerant to both shapes — see extractDeviceId).
 */
export async function dispatchFunction (
  registry: Registry,
  name: string,
  args: unknown,
  metadata: unknown
): Promise<DispatchResult> {
  const definition = registry.definitions.find(candidate => candidate.name === name)
  if (definition === undefined) return { ok: false, response: `Unknown function: ${name}` }

  const context: MusicContext = {
    config: registry.config,
    deps: registry.deps,
    api: {
      clientId: registry.config.env.SPOTIFY_CLIENT_ID ?? '',
      clientSecret: registry.config.env.SPOTIFY_CLIENT_SECRET ?? '',
      refreshToken: registry.config.env.SPOTIFY_REFRESH_TOKEN ?? '',
      market: registry.config.file.spotify.market
    },
    metadata
  }

  const response = await definition.handler(context, args)
  return { ok: true, response }
}
