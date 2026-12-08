export type FetchLike = typeof fetch

export class TimeoutError extends Error {
  constructor (public readonly url: string, public readonly timeoutMs: number) {
    super(`Request to ${url} timed out after ${timeoutMs}ms`)
    this.name = 'TimeoutError'
  }
}

export class HttpStatusError extends Error {
  constructor (public readonly url: string, public readonly status: number) {
    super(`Request to ${url} failed with HTTP ${status}`)
    this.name = 'HttpStatusError'
  }
}

export async function sleep (ms: number): Promise<void> {
  return await new Promise(resolve => { setTimeout(resolve, ms) })
}

/** fetch with mandatory timeout (AbortController). Never logs headers (tokens). */
export async function fetchWithTimeout (
  fetchImpl: FetchLike,
  url: string,
  options: {
    timeoutMs: number
    method?: string
    headers?: Record<string, string>
    body?: string
  }
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  try {
    return await fetchImpl(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: controller.signal
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new TimeoutError(url, options.timeoutMs)
    throw error
  } finally {
    clearTimeout(timer)
  }
}
