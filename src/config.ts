import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import process from 'node:process'
import { config as loadDotenv } from 'dotenv'
import { z } from 'zod'
import { parse as parseYaml } from 'yaml'

import { logger } from './logger.ts'

const require = createRequire(import.meta.url)
const { version: VERSION } = require('../package.json') as { version: string }
export { VERSION }

loadDotenv()
loadDotenv({ path: '.env.local' })

/**
 * Environment (02-implement.md §4.1, R2): all three Spotify secrets are
 * optional — without them (or without speakers in config.yaml) the music_*
 * functions are NOT published and the service degrades to an empty catalog
 * (the rest of the stack keeps working unchanged).
 */
const environmentType = z.object({
  PORT: z.string().default('8080').transform(value => Number.parseInt(value)),
  CONFIG_PATH: z.string().default('config.yaml'),

  SPOTIFY_CLIENT_ID: z.string().optional(),
  SPOTIFY_CLIENT_SECRET: z.string().optional(),
  SPOTIFY_REFRESH_TOKEN: z.string().optional(),

  LOG_LEVEL: z.enum(['silly', 'trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info')
})

export type Environment = z.infer<typeof environmentType>

const LOG_LEVELS: Record<Environment['LOG_LEVEL'], number> = {
  silly: 0,
  trace: 1,
  debug: 2,
  info: 3,
  warn: 4,
  error: 5,
  fatal: 6
}

/** Parses a raw env-like record. Throws ZodError. */
export function parseEnvironment (raw: Record<string, string | undefined>): Environment {
  return environmentType.parse(raw)
}

export const speakerFileType = z.object({
  // our device_id (query ?device_id=, admin API GET :31105/devices)
  deviceId: z.string().trim().default(''),
  // case-insensitive substring of the Spotify device name (fallback only, R9)
  match: z.string().trim().default('VK Capsula'),
  // calibrated exact Spotify device id — priority over match (R9)
  spotifyDeviceId: z.string().trim().default(''),
  // optional voice names for «включи на кухне»; NOT filled yet (D7), stays for the future
  names: z.array(z.string().trim().min(1)).default([])
})

export type SpeakerEntry = z.infer<typeof speakerFileType>

const configFileType = z.object({
  speakers: z.array(speakerFileType).default([]),
  spotify: z.object({
    stateTtlSec: z.number().int().min(1).max(60).default(5),
    // explicit market for /v1/search — from_token is dead (403, 2025 API change)
    market: z.string().trim().min(2).default('RU')
  }).default({ stateTtlSec: 5, market: 'RU' })
})

export type ConfigFile = z.infer<typeof configFileType>

export function parseConfigFile (raw: unknown): ConfigFile {
  return configFileType.parse(raw)
}

export interface Config {
  env: Environment
  file: ConfigFile
}

/** R2: music_* functions are published only with all three secrets AND speakers. */
export function spotifyConfigured (config: Pick<Config, 'env' | 'file'>): boolean {
  return (config.env.SPOTIFY_CLIENT_ID !== undefined && config.env.SPOTIFY_CLIENT_ID.length > 0 &&
    config.env.SPOTIFY_CLIENT_SECRET !== undefined && config.env.SPOTIFY_CLIENT_SECRET.length > 0 &&
    config.env.SPOTIFY_REFRESH_TOKEN !== undefined && config.env.SPOTIFY_REFRESH_TOKEN.length > 0 &&
    config.file.speakers.length > 0)
}

/** Loads env + config.yaml. Exits the process with a clear message on failure. */
export function loadConfig (): Config {
  let env: Environment
  try {
    env = parseEnvironment(process.env)
  } catch (error) {
    const issues = error instanceof z.ZodError
      ? error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')
      : String(error)
    console.error(
      'spotify-functions: invalid environment, refusing to start.\n' +
      `Details: ${issues}`
    )
    process.exit(1)
  }

  let file: ConfigFile
  try {
    file = parseConfigFile(parseYaml(readFileSync(env.CONFIG_PATH, 'utf8')))
  } catch (error) {
    console.error(
      `spotify-functions: cannot load config file ${env.CONFIG_PATH}, refusing to start.\n` +
      `Details: ${error instanceof Error ? error.message : String(error)}\n` +
      'Without speakers the service starts degraded (empty catalog) — pass an ' +
      'empty-file-friendly CONFIG_PATH or create the file with `speakers: []`.'
    )
    process.exit(1)
  }

  logger.settings.minLevel = LOG_LEVELS[env.LOG_LEVEL]
  return { env, file }
}
