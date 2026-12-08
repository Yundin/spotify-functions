import { deepStrictEqual, ok } from 'node:assert'
import { describe, beforeEach, it } from 'node:test'

import { getAccessToken, invalidateToken, resetTokenCacheForTests } from '../src/spotify/auth.ts'
import type { AuthConfig } from '../src/spotify/auth.ts'
import type { FetchLike } from '../src/util.ts'

const AUTH: AuthConfig = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' }

function tokenResponse (accessToken: string, expiresIn = 3600): Response {
  return new Response(JSON.stringify({ access_token: accessToken, expires_in: expiresIn }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

let tokenRequests = 0

function fakeFetch (): FetchLike {
  tokenRequests = 0
  const fetchImpl: FetchLike = async input => {
    if (String(input) === 'https://accounts.spotify.com/api/token') {
      tokenRequests += 1
      return tokenResponse(`token-${tokenRequests}`)
    }
    throw new Error(`unexpected url ${String(input)}`)
  }
  return fetchImpl
}

describe('auth: token cache (02-implement.md §4.2)', () => {
  beforeEach(() => { resetTokenCacheForTests() })

  it('second call within expiry does not hit the token endpoint', async () => {
    const deps = { fetch: fakeFetch() }
    const first = await getAccessToken(deps, AUTH)
    const second = await getAccessToken(deps, AUTH)
    ok(first === 'token-1')
    ok(second === 'token-1')
    ok(tokenRequests === 1)
  })

  it('cache reset (expiry simulation) forces a refresh', async () => {
    const deps = { fetch: fakeFetch() }
    await getAccessToken(deps, AUTH)
    resetTokenCacheForTests() // simulate expiry
    const second = await getAccessToken(deps, AUTH)
    ok(second === 'token-2')
    ok(tokenRequests === 2)
  })

  it('invalidateToken forces a refresh (401 path)', async () => {
    const deps = { fetch: fakeFetch() }
    await getAccessToken(deps, AUTH)
    invalidateToken()
    const second = await getAccessToken(deps, AUTH)
    ok(second === 'token-2')
  })

  it('token endpoint failure → HttpStatusError, not a broken token', async () => {
    const { HttpStatusError } = await import('../src/util.ts')
    const deps: { fetch: FetchLike } = {
      fetch: async () => new Response('{"error":"invalid_grant"}', { status: 400 })
    }
    let thrown = false
    try {
      await getAccessToken(deps, AUTH)
    } catch (error) {
      thrown = true
      ok(error instanceof HttpStatusError)
    }
    ok(thrown)
  })

  it('request body carries grant_type and refresh_token (URL-encoded, Basic auth)', async () => {
    let seenAuth = ''
    let seenBody = ''
    const deps: { fetch: FetchLike } = {
      fetch: async (_input, init) => {
        seenAuth = String((init?.headers as Record<string, string>).authorization)
        seenBody = String(init?.body)
        return tokenResponse('token-x')
      }
    }
    const token = await getAccessToken(deps, AUTH)
    ok(token === 'token-x')
    ok(seenAuth.startsWith('Basic '))
    ok(seenBody.includes('grant_type=refresh_token'))
    ok(seenBody.includes(`refresh_token=${encodeURIComponent(AUTH.refreshToken)}`))
  })
})
