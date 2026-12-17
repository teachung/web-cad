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

interface TokenPayload {
  u: string // Google / Firebase uid
  e?: string // email
  v: number // keyVersion
}

export interface McpUserContext {
  uid: string
  email?: string
  isAdmin?: boolean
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

// --- A. 個人專屬 MCP Token 簽發與驗證（HMAC-SHA256） ---
function getSigningSecret(): string {
  const secret = String(process.env.MCP_SIGNING_SECRET || '').trim()
  if (
    !secret &&
    (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production')
  ) {
    throw new Error('Server missing MCP_SIGNING_SECRET')
  }
  return secret || 'local-dev-only-mcp-signing-secret'
}

export function signUserMcpToken(payload: TokenPayload): string {
  const secret = getSigningSecret()
  const dataB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url'
  )
  const sigB64 = crypto
    .createHmac('sha256', secret)
    .update(dataB64)
    .digest('base64url')
  return `umcp.${dataB64}.${sigB64}`
}

export function verifyUserMcpToken(token: string): TokenPayload | null {
  if (!token.startsWith('umcp.')) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [, dataB64, sigB64] = parts

  let secret: string
  try {
    secret = getSigningSecret()
  } catch {
    return null
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(dataB64)
    .digest('base64url')

  const a = Buffer.from(sigB64)
  const b = Buffer.from(expectedSig)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null

  try {
    const parsed = JSON.parse(
      Buffer.from(dataB64, 'base64url').toString('utf8')
    ) as Partial<TokenPayload> | null
    if (!parsed || typeof parsed.u !== 'string' || !parsed.u) return null
    return {
      u: parsed.u,
      e: typeof parsed.e === 'string' ? parsed.e : undefined,
      v: Number(parsed.v || 1)
    }
  } catch {
    return null
  }
}

// --- B. 提取客戶端傳入的 Token（同時支援 Bearer、Header、Query、Path） ---
export function getProvidedMcpToken(req: HttpRequestLike): string {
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

// --- C. 雙軌驗證核心（Google 自助 umcp.* Token + 站長 MCP_API_KEY） ---
export async function authenticateDualMcp(
  req: HttpRequestLike
): Promise<
  { ok: true; user: McpUserContext } | { ok: false; status: number; error: string }
> {
  const provided = getProvidedMcpToken(req)
  const isProd =
    process.env.VERCEL === '1' || process.env.NODE_ENV === 'production'
  const expectedAdminKey = String(process.env.MCP_API_KEY || '').trim()
  const hasSigningSecret = Boolean(
    String(process.env.MCP_SIGNING_SECRET || '').trim()
  )

  // 1. 本機開發免密模式（僅在非正式環境且兩組環境變數皆未設定時啟用）
  if (!isProd && !expectedAdminKey && !hasSigningSecret && !provided) {
    return {
      ok: true,
      user: { uid: 'local-dev', email: 'dev@localhost', isAdmin: true }
    }
  }

  if (!provided) {
    return {
      ok: false,
      status: 401,
      error: '缺少 MCP 驗證金鑰，請於網頁登入 Google 領取專屬連結'
    }
  }

  // 2. 軌道一：Google 登入自助簽發的個人 Token（以 umcp. 開頭）
  if (provided.startsWith('umcp.')) {
    const payload = verifyUserMcpToken(provided)
    if (!payload) {
      return {
        ok: false,
        status: 401,
        error: '無效的個人 MCP 連結，請回網頁重新登入領取'
      }
    }
    return {
      ok: true,
      user: { uid: payload.u, email: payload.e, isAdmin: false }
    }
  }

  // 3. 軌道二：站長直連 MCP_API_KEY
  if (expectedAdminKey) {
    const a = Buffer.from(provided)
    const b = Buffer.from(expectedAdminKey)
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      const adminUid = String(process.env.MCP_ADMIN_UID || 'admin').trim()
      return {
        ok: true,
        user: { uid: adminUid, email: 'admin', isAdmin: true }
      }
    }
  }

  return { ok: false, status: 401, error: 'Invalid MCP key or token' }
}

// --- D. 驗證前端 Google ID Token（4s 超時） ---
async function verifyGoogleLoginToken(
  idToken: string
): Promise<{ uid: string; email?: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const resp = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
      { signal: controller.signal }
    )
    if (!resp.ok) {
      throw new Error('Invalid Google ID token')
    }
    const info = (await resp.json()) as {
      sub?: string
      email?: string
      aud?: string
    }
    const expectedClientId = String(
      process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || ''
    ).trim()
    if (expectedClientId && info.aud !== expectedClientId) {
      throw new Error('Google token client_id mismatch')
    }
    if (!info.sub) {
      throw new Error('Google token missing subject (sub)')
    }
    return { uid: String(info.sub), email: info.email }
  } finally {
    clearTimeout(timer)
  }
}

function resolveAppOrigin(req: HttpRequestLike): string {
  const proto =
    getHeaderString(req.headers, 'x-forwarded-proto').split(',')[0]?.trim() ||
    'https'
  const host =
    getHeaderString(req.headers, 'x-forwarded-host').split(',')[0]?.trim() ||
    getHeaderString(req.headers, 'host').trim() ||
    'localhost:3000'
  return `${proto}://${host}`
}

// --- E. 簽發 / 重設用戶專屬 MCP 連結 API（POST /api/mcp-auth） ---
async function handleMcpAuthIssue(req: HttpRequestLike, res: HttpResponseLike) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }
  try {
    const authHeader = getHeaderString(req.headers, 'authorization').trim()
    const idToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : ''
    if (!idToken) {
      return res.status(401).json({ error: '請先使用 Google 帳號登入' })
    }

    const googleUser = await verifyGoogleLoginToken(idToken)
    const bodyObj =
      req.body && typeof req.body === 'object'
        ? (req.body as { rotate?: boolean })
        : {}
    const rotate =
      getQueryString(req.query, 'rotate') === '1' || bodyObj.rotate === true

    const keyVersion = rotate ? Math.floor(Date.now() / 1000) : 1
    const mcpToken = signUserMcpToken({
      u: googleUser.uid,
      e: googleUser.email,
      v: keyVersion
    })
    const origin = resolveAppOrigin(req)

    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({
      ok: true,
      uid: googleUser.uid,
      email: googleUser.email,
      token: mcpToken,
      mcpUrl: `${origin}/api/mcp/${mcpToken}`,
      mcpBaseUrl: `${origin}/api/mcp`
    })
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Google 登入驗證失敗'
    return res.status(401).json({ error: message })
  }
}

// --- F. 按需動態載入 ESM bundle（靜態字串確保 @vercel/nft 打包） ---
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

// --- G. Remote MCP 主處理器 ---
async function handleRemoteMcp(req: HttpRequestLike, res: HttpResponseLike) {
  res.setHeader('Referrer-Policy', 'no-referrer')

  const auth = await authenticateDualMcp(req)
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
      transport: 'streamable-http',
      mode: auth.user.isAdmin ? 'admin-api-key' : 'google-user-token',
      account: auth.user.email || auth.user.uid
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
    user: auth.user,
    appOrigin: resolveAppOrigin(req),
    bridge: {
      get: readBridgeSession,
      put: writeBridgeSession
    }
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

const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{6,32}$/
const BRIDGE_ID_PATTERN = /^br_[A-Za-z0-9_-]{6,24}$/

export interface BridgeSessionRecord {
  id: string
  name: string
  dxfz: string
  revision: number
  updatedAt: string
  updatedBy: 'browser' | 'mcp-ai'
}

function resolveBlobToken(): string {
  const direct = String(process.env.BLOB_READ_WRITE_TOKEN || '').trim()
  if (direct) return direct
  for (const [key, val] of Object.entries(process.env)) {
    if (key.endsWith('_READ_WRITE_TOKEN') && typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return ''
}

function hasBlobStorage(): boolean {
  return Boolean(
    resolveBlobToken() || String(process.env.BLOB_STORE_ID || '').trim()
  )
}

async function readBlobJson<T>(pathname: string): Promise<T | null> {
  if (!hasBlobStorage()) return null
  const token = resolveBlobToken()
  const authOpts = token ? { token } : {}
  const { get } = await import('@vercel/blob')
  let blobResult = await get(pathname, {
    access: 'private',
    ...authOpts
  }).catch(() => null)
  if (!blobResult) {
    blobResult = await get(pathname, {
      access: 'public',
      ...authOpts
    }).catch(() => null)
  }
  if (!blobResult || !blobResult.stream) return null
  return (await new Response(blobResult.stream).json()) as T
}

async function writeBlobJson(pathname: string, payload: unknown): Promise<void> {
  if (!hasBlobStorage()) {
    throw new Error(
      'Vercel Blob Storage is not connected (missing BLOB_STORE_ID / BLOB_READ_WRITE_TOKEN).'
    )
  }
  const token = resolveBlobToken()
  const authOpts = token ? { token } : {}
  const { put } = await import('@vercel/blob')
  const body = JSON.stringify(payload)
  try {
    await put(pathname, body, {
      access: 'private',
      ...authOpts,
      contentType: 'application/json',
      addRandomSuffix: false,
      allowOverwrite: true
    })
  } catch {
    await put(pathname, body, {
      access: 'public',
      ...authOpts,
      contentType: 'application/json',
      addRandomSuffix: false,
      allowOverwrite: true
    })
  }
}

async function readBridgeSession(
  sessionId: string
): Promise<BridgeSessionRecord | null> {
  const cleanId = sessionId.trim()
  if (!BRIDGE_ID_PATTERN.test(cleanId)) return null
  return await readBlobJson<BridgeSessionRecord>(`web-cad-bridge/${cleanId}.json`)
}

async function writeBridgeSession(
  record: BridgeSessionRecord
): Promise<BridgeSessionRecord> {
  await writeBlobJson(`web-cad-bridge/${record.id}.json`, record)
  return record
}

// --- I. 即時 MCP 橋接端點（POST /api/bridge 推送畫布、GET /api/bridge?id=&since= 輪詢 AI 更新） ---
async function handleBridgeEndpoint(
  req: HttpRequestLike,
  res: HttpResponseLike
) {
  if (!hasBlobStorage()) {
    return res.status(501).json({
      ok: false,
      error: 'BLOB_NOT_CONFIGURED',
      message:
        'Vercel Blob Storage is not connected (missing BLOB_STORE_ID / BLOB_READ_WRITE_TOKEN).'
    })
  }

  if (req.method === 'POST') {
    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as { id?: string; name?: string; dxfz?: string })
        : {}
    const dxfz = typeof body.dxfz === 'string' ? body.dxfz.trim() : ''
    if (!dxfz) {
      return res.status(400).json({ ok: false, error: 'Missing dxfz payload' })
    }
    const rawName =
      typeof body.name === 'string' ? body.name.trim() : 'drawing.dxf'
    const name = rawName.toLowerCase().endsWith('.dxf')
      ? rawName
      : `${rawName}.dxf`

    const requestedId = typeof body.id === 'string' ? body.id.trim() : ''
    const existing =
      requestedId && BRIDGE_ID_PATTERN.test(requestedId)
        ? await readBridgeSession(requestedId)
        : null
    const id =
      requestedId && BRIDGE_ID_PATTERN.test(requestedId)
        ? requestedId
        : `br_${crypto.randomBytes(5).toString('base64url')}`
    const revision = (existing?.revision ?? 0) + 1
    const record: BridgeSessionRecord = {
      id,
      name,
      dxfz,
      revision,
      updatedAt: new Date().toISOString(),
      updatedBy: 'browser'
    }

    await writeBridgeSession(record)
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({
      ok: true,
      id: record.id,
      name: record.name,
      revision: record.revision,
      updatedAt: record.updatedAt
    })
  }

  if (req.method === 'GET') {
    const id = getQueryString(req.query, 'id').trim()
    if (!BRIDGE_ID_PATTERN.test(id)) {
      return res.status(400).json({ ok: false, error: 'Invalid bridge id' })
    }
    const sinceRaw = getQueryString(req.query, 'since').trim()
    const since = sinceRaw ? Number(sinceRaw) : 0
    const record = await readBridgeSession(id)
    if (!record) {
      return res
        .status(404)
        .json({ ok: false, error: 'Bridge session not found' })
    }

    res.setHeader('Cache-Control', 'no-store')
    if (Number.isFinite(since) && since > 0 && record.revision <= since) {
      return res.status(200).json({
        ok: true,
        changed: false,
        id: record.id,
        revision: record.revision,
        updatedAt: record.updatedAt,
        updatedBy: record.updatedBy
      })
    }

    return res.status(200).json({
      ok: true,
      changed: true,
      id: record.id,
      name: record.name,
      dxfz: record.dxfz,
      revision: record.revision,
      updatedAt: record.updatedAt,
      updatedBy: record.updatedBy
    })
  }

  return res.status(405).json({ ok: false, error: 'Method not allowed' })
}

// --- H. 短連結分享端點（POST /api/share 上傳、GET /api/share?id= 讀取，支援 OIDC / Token 及 Private / Public Blob） ---
async function handleShareEndpoint(req: HttpRequestLike, res: HttpResponseLike) {
  const token = resolveBlobToken()
  const hasOidcStore = Boolean(String(process.env.BLOB_STORE_ID || '').trim())
  if (!token && !hasOidcStore) {
    return res.status(501).json({
      ok: false,
      error: 'BLOB_NOT_CONFIGURED',
      message:
        'Vercel Blob Storage is not connected (missing BLOB_STORE_ID / BLOB_READ_WRITE_TOKEN).'
    })
  }

  const { put, get } = await import('@vercel/blob')
  const authOpts = token ? { token } : {}

  if (req.method === 'POST') {
    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as { name?: string; dxfz?: string })
        : {}
    const dxfz = typeof body.dxfz === 'string' ? body.dxfz.trim() : ''
    if (!dxfz) {
      return res.status(400).json({ ok: false, error: 'Missing dxfz payload' })
    }
    const rawName =
      typeof body.name === 'string' ? body.name.trim() : 'drawing.dxf'
    const name = rawName.toLowerCase().endsWith('.dxf')
      ? rawName
      : `${rawName}.dxf`
    const id = crypto.randomBytes(6).toString('base64url')
    const pathname = `web-cad-shares/${id}.json`
    const payload = JSON.stringify({ name, dxfz })

    try {
      await put(pathname, payload, {
        access: 'private',
        ...authOpts,
        contentType: 'application/json',
        addRandomSuffix: false
      })
    } catch {
      await put(pathname, payload, {
        access: 'public',
        ...authOpts,
        contentType: 'application/json',
        addRandomSuffix: false
      })
    }

    const origin = resolveAppOrigin(req)
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({
      ok: true,
      id,
      name,
      shareUrl: `${origin}/?share=${id}`
    })
  }

  if (req.method === 'GET') {
    const id = getQueryString(req.query, 'id').trim()
    if (!SHARE_ID_PATTERN.test(id)) {
      return res.status(400).json({ ok: false, error: 'Invalid share id' })
    }
    const pathname = `web-cad-shares/${id}.json`

    let blobResult = await get(pathname, {
      access: 'private',
      ...authOpts
    }).catch(() => null)
    if (!blobResult) {
      blobResult = await get(pathname, {
        access: 'public',
        ...authOpts
      }).catch(() => null)
    }
    if (!blobResult || !blobResult.stream) {
      return res
        .status(404)
        .json({ ok: false, error: 'Shared drawing not found' })
    }

    const data = (await new Response(blobResult.stream).json()) as {
      name?: string
      dxfz?: string
    }
    res.setHeader('Cache-Control', 'public, max-age=3600')
    return res.status(200).json({
      ok: true,
      id,
      name: data.name || 'shared-drawing.dxf',
      dxfz: data.dxfz || ''
    })
  }

  return res.status(405).json({ ok: false, error: 'Method not allowed' })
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

  const pathOnly = String(req.url || '').split('?')[0]
  const mcpAction = getQueryString(req.query, 'mcpAction').toLowerCase()

  // 0a. 即時 MCP 橋接（瀏覽器畫布與 MCP AI 雙向同步）
  if (mcpAction === 'bridge' || pathOnly === '/api/bridge') {
    return await handleBridgeEndpoint(req, res)
  }

  // 0b. 雲端短連結分享（複用同一 Function，不增加 Vercel Function 數）
  if (mcpAction === 'share' || pathOnly === '/api/share') {
    return await handleShareEndpoint(req, res)
  }

  // 1. Google 登入換取個人專屬 MCP 連結
  if (mcpAction === 'auth' || pathOnly === '/api/mcp-auth') {
    return await handleMcpAuthIssue(req, res)
  }

  // 2. Remote MCP 連線入口（同時相容 umcp.* 個人連結與站長 MCP_API_KEY）
  return await handleRemoteMcp(req, res)
}
