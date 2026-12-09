/**
 * Request header that enables Poe's strict OpenAI-compatible Chat Completions
 * validation (`poe-feature: chat-completions-strict`).
 */
export const ACAP_LLM_POE_FEATURE_HEADER = {
  'poe-feature': 'chat-completions-strict'
} as const

/** Canonical Poe OpenAI-compatible API host. */
export const ACAP_LLM_POE_API_HOST = 'api.poe.com'

/** Same-origin proxy path configured in Vercel rewrites and Vite dev server. */
export const ACAP_LLM_POE_PROXY_PATH = '/api/poe'

/**
 * Checks whether a provider or base URL targets Poe's API.
 *
 * Matches the built-in `poe` provider, `https://api.poe.com/...`, and the
 * same-origin `/api/poe` proxy path.
 *
 * @param providerId - Provider id, if known.
 * @param baseUrl - Normalized or raw base URL.
 * @returns `true` when requests should include Poe feature headers.
 */
export function acapLlmIsPoeEndpoint(
  providerId?: string,
  baseUrl?: string
): boolean {
  if (providerId === 'poe') return true
  if (!baseUrl) return false
  const trimmed = baseUrl.trim()
  if (
    trimmed === ACAP_LLM_POE_PROXY_PATH ||
    trimmed.startsWith(`${ACAP_LLM_POE_PROXY_PATH}/`)
  ) {
    return true
  }
  try {
    const parsed = new URL(trimmed)
    return (
      parsed.hostname.toLowerCase() === ACAP_LLM_POE_API_HOST ||
      parsed.pathname === ACAP_LLM_POE_PROXY_PATH ||
      parsed.pathname.startsWith(`${ACAP_LLM_POE_PROXY_PATH}/`)
    )
  } catch {
    return false
  }
}

/**
 * Resolves Poe's base URL for browser requests.
 *
 * `api.poe.com` does not include `poe-feature` in its CORS
 * `Access-Control-Allow-Headers` allowlist, so direct cross-origin browser
 * requests carrying `poe-feature: chat-completions-strict` fail preflight.
 * When running in a real browser over HTTP(S), requests to the default
 * `https://api.poe.com/v1` host are routed through the same-origin `/api/poe`
 * proxy (configured in `vercel.json` and Vite dev server).
 *
 * @param baseUrl - Normalized base URL.
 * @returns Effective base URL to pass to the SDK or `fetch`.
 */
export function acapLlmResolvePoeBaseUrl(
  baseUrl: string | undefined
): string | undefined {
  if (!baseUrl) return baseUrl
  const isRealBrowser =
    typeof window !== 'undefined' &&
    (window.location?.protocol === 'http:' ||
      window.location?.protocol === 'https:') &&
    !/jsdom/i.test(globalThis.navigator?.userAgent ?? '')

  if (!isRealBrowser) return baseUrl

  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (
    trimmed === ACAP_LLM_POE_PROXY_PATH ||
    trimmed.startsWith(`${ACAP_LLM_POE_PROXY_PATH}/`)
  ) {
    return `${window.location.origin}${trimmed}`
  }

  try {
    const parsed = new URL(trimmed)
    if (
      parsed.hostname.toLowerCase() === ACAP_LLM_POE_API_HOST &&
      (parsed.pathname === '/v1' ||
        parsed.pathname === '' ||
        parsed.pathname === '/')
    ) {
      return `${window.location.origin}${ACAP_LLM_POE_PROXY_PATH}`
    }
  } catch {
    // Keep non-URL inputs unchanged.
  }

  return baseUrl
}
