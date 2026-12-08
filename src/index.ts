import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { loadConfig, VERSION } from './config.ts'
import { logger } from './logger.ts'
import { buildRegistry, dispatchFunction } from './registry.ts'
import { buildMusicState, emptyState } from './state.ts'

const MAX_BODY_BYTES = 1_000_000

interface CallRequestBody {
  name?: unknown
  arguments?: unknown
  metadata?: unknown
  sessionId?: unknown
}

interface MetadataRequestBody {
  metadata?: unknown
  sessionId?: unknown
}

function readBody (request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function sendJson (response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

async function handle (registry: ReturnType<typeof buildRegistry>, request: IncomingMessage,
  response: ServerResponse): Promise<void> {
  const url = request.url?.split('?')[0] ?? '/'
  const method = request.method ?? 'GET'

  if (url === '/health' && method === 'GET') {
    sendJson(response, 200, { status: 'ok' })
    return
  }

  if (url === '/functions') {
    // prepare (GET) and per-phrase (PUT) catalog fetch — processor contract
    if (method === 'GET' || method === 'PUT' || method === 'HEAD') {
      if (method !== 'GET') {
        // body is {metadata, sessionId} — accepted, ignored (catalog is static)
        try { await readBody(request) } catch { /* keep serving the catalog */ }
      }
      sendJson(response, 200, registry.catalog)
      return
    }

    // callFunction (POST) — R3: always 200 {response: string} for known functions
    if (method === 'POST') {
      let call: CallRequestBody
      try {
        call = JSON.parse(await readBody(request)) as CallRequestBody
      } catch {
        sendJson(response, 400, { error: 'invalid JSON body' })
        return
      }
      if (typeof call.name !== 'string' || call.name.length === 0) {
        sendJson(response, 400, { error: 'missing function name' })
        return
      }
      const result = await dispatchFunction(registry, call.name, call.arguments, call.metadata)
      if (!result.ok) {
        // schematically broken request (processor only calls published functions)
        sendJson(response, 404, { error: result.response })
        return
      }
      sendJson(response, 200, { response: result.response })
      return
    }
  }

  if (url === '/state') {
    // music_now is GLOBAL (one active player per account, D7 — no location),
    // so GET and PUT answer identically; PUT validates the contract body shape
    if (method === 'GET' || method === 'PUT' || method === 'HEAD') {
      if (method === 'PUT') {
        try { JSON.parse(await readBody(request)) as MetadataRequestBody } catch {
          sendJson(response, 400, { error: 'invalid JSON body' })
          return
        }
      }
      if (!registry.spotifyConfigured) {
        sendJson(response, 200, emptyState())
        return
      }
      const state = await buildMusicState({
        file: registry.config.file,
        deps: registry.deps,
        api: {
          clientId: registry.config.env.SPOTIFY_CLIENT_ID ?? '',
          clientSecret: registry.config.env.SPOTIFY_CLIENT_SECRET ?? '',
          refreshToken: registry.config.env.SPOTIFY_REFRESH_TOKEN ?? '',
          market: registry.config.file.spotify.market
        }
      })
      sendJson(response, 200, state)
      return
    }
  }

  sendJson(response, 404, { error: `no route for ${method} ${url}` })
}

function main (): void {
  const config = loadConfig()
  const registry = buildRegistry(config)
  logger.info(`spotify-functions v${VERSION}: ${Object.keys(registry.catalog).length} functions in catalog, state ${registry.spotifyConfigured ? 'music_now' : 'disabled'}, market ${config.file.spotify.market}, speakers ${config.file.speakers.length}`)

  const server: Server = createServer((request, response) => {
    handle(registry, request, response).catch(error => {
      logger.error(`unhandled request error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      if (!response.headersSent) sendJson(response, 500, { error: 'internal error' })
      else response.end()
    })
  })

  server.listen(config.env.PORT, () => {
    logger.info(`listening on :${config.env.PORT} (GET/PUT/HEAD/POST /functions, GET/PUT/HEAD /state, GET /health)`)
  })

  const shutdown = (): void => {
    logger.info('shutting down')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main()
