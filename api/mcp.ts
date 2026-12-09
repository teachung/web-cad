import crypto from 'node:crypto'

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    }
  }
}

interface HttpRequestLike {
  method?: string
  url?: string
  headers: Record<string, string | string[] | undefined>
  query?: Record<string, string | string[] | undefined>
  params?: Record<string, string | undefined>
  body?: unknown
}

interface HttpResponseLike {
  setHeader(name: string, value: string): void
  status(code: number): HttpResponseLike
  json(payload: unknown): void
  end(): void
  on(event: string, listener: () => void): void
}

function getHeaderString(
  headers: Record<string, string | string[] | undefined>,
  key: string
): string {
  const value = headers[key] ?? headers[key.toLowerCase()]
  if (Array.isArray(value)) return value.join(', ')
  return typeof value === 'string' ? value : ''
}

function getQueryString(
  query: Record<string, string | string[] | undefined> | undefined,
  key: string
): string {
  const value = query?.[key]
  if (Array.isArray(value)) return value[0] ?? ''
  return typeof value === 'string' ? value : ''
}

// 1. 同時支援 Bearer Header、自訂 Header、Query ?key= 與 Path /api/mcp/<token>
export function getProvidedMcpKey(req: HttpRequestLike): string {
  const auth = getHeaderString(req.headers, 'authorization').trim()
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()

  const hKey = getHeaderString(req.headers, 'x-mcp-api-key').trim()
  if (hKey) return hKey

  const qKey =
    getQueryString(req.query, 'key').trim() ||
    getQueryString(req.query, 'token').trim()
  if (qKey) return qKey

  if (typeof req.params?.token === 'string' && req.params.token.trim()) {
    return req.params.token.trim()
  }

  const pathOnly = String(req.url || '').split('?')[0]
  const match = pathOnly.match(/^\/api\/mcp\/([^/]+)\/?$/)
  return match?.[1] ? decodeURIComponent(match[1]).trim() : ''
}

export function verifyMcpAuth(
  req: HttpRequestLike
): { ok: true } | { ok: false; status: number; error: string } {
  const expected = String(process.env.MCP_API_KEY || '').trim()
  if (!expected) {
    return process.env.VERCEL === '1' || process.env.NODE_ENV === 'production'
      ? { ok: false, status: 500, error: 'Missing MCP_API_KEY' }
      : { ok: true }
  }

  const provided = getProvidedMcpKey(req)
  if (!provided) return { ok: false, status: 401, error: 'Missing MCP key' }

  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: 'Invalid MCP API key' }
  }

  return { ok: true }
}

function resolveAppOrigin(req: HttpRequestLike): string | undefined {
  const proto =
    getHeaderString(req.headers, 'x-forwarded-proto').split(',')[0]?.trim() ||
    'https'
  const host =
    getHeaderString(req.headers, 'x-forwarded-host').split(',')[0]?.trim() ||
    getHeaderString(req.headers, 'host').trim()
  if (!host) return undefined
  return `${proto}://${host}`
}

// 2. 按需動態載入 ESM bundle（靜態字串確保 @vercel/nft 打包）
async function getMcpModules() {
  const [{ StreamableHTTPServerTransport }, bundle] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    import('../server/remoteMcpBundle.mjs')
  ])
  return {
    StreamableHTTPServerTransport,
    createRemoteMcpServer: bundle.createRemoteMcpServer
  }
}

// 3. Remote MCP Handler
async function handleRemoteMcp(req: HttpRequestLike, res: HttpResponseLike) {
  const auth = verifyMcpAuth(req)
  if (!auth.ok) {
    return res.status(auth.status).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: auth.error },
      id: null
    })
  }

  // 瀏覽器或連接器 GET 探測時直接回傳 200 JSON 狀態
  const accept = getHeaderString(req.headers, 'accept')
  if (req.method === 'GET' && !accept.includes('text/event-stream')) {
    return res.status(200).json({
      ok: true,
      name: 'Web-CAD Remote MCP',
      transport: 'streamable-http'
    })
  }

  // 補齊 POST Accept Header，避免只送 application/json 的客戶端被 SDK 拒回 406
  if (
    req.method === 'POST' &&
    (!accept.includes('application/json') ||
      !accept.includes('text/event-stream'))
  ) {
    req.headers.accept = 'application/json, text/event-stream'
  }

  const { StreamableHTTPServerTransport, createRemoteMcpServer } =
    await getMcpModules()
  const server = createRemoteMcpServer({
    appOrigin: resolveAppOrigin(req)
  })
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // 無狀態模式（必須！）
    enableJsonResponse: true // Serverless 直接回 JSON（必須！）
  })

  const cleanup = async () => {
    await transport.close().catch(() => {})
    await server.close().catch(() => {})
  }

  if (req.method === 'GET') {
    res.on('close', () => {
      void cleanup()
    })
    await server.connect(transport)
    await transport.handleRequest(req as never, res as never, req.body)
    return
  }

  try {
    await server.connect(transport)
    await transport.handleRequest(req as never, res as never, req.body)
  } finally {
    await cleanup()
  }
}

export default async function handler(
  req: HttpRequestLike,
  res: HttpResponseLike
) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-MCP-API-Key, Mcp-Session-Id, MCP-Protocol-Version, Accept'
  )
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id')
  if (req.method === 'OPTIONS') return res.status(200).end()

  return await handleRemoteMcp(req, res)
}
