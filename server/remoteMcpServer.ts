import zlib from 'node:zlib'

import {
  CAD_SCRIPT_API_SUMMARY,
  createDatabaseSession,
  executeCadScript,
  exportDatabaseToDwg,
  exportDatabaseToDxf,
  getDrawingContext
} from '@mlightcad/cad-script-core'
import { AcDbDatabase, AcDbFileType } from '@mlightcad/data-model'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

/** Authenticated user context injected by dual-track auth. */
export interface McpUserContext {
  uid: string
  email?: string
  isAdmin?: boolean
}

export interface BridgeSessionRecord {
  id: string
  name: string
  dxfz: string
  revision: number
  updatedAt: string
  updatedBy: 'browser' | 'mcp-ai'
}

export interface BridgeStore {
  get(sessionId: string): Promise<BridgeSessionRecord | null>
  put(record: BridgeSessionRecord): Promise<BridgeSessionRecord>
}

/** Options injected by the HTTP / Vercel entry point. */
export interface RemoteMcpServerOptions {
  /** Authenticated user (Google umcp.* user or admin API key). */
  user?: McpUserContext
  /** Public origin of the web app (e.g. `https://web-cad.vercel.app`). */
  appOrigin?: string
  /** Optional cloud bridge store for live browser canvas takeover. */
  bridge?: BridgeStore
}

const EXTERNAL_FETCH_TIMEOUT_MS = 4500
const MAX_URL_COMPRESSED_CHARS = 200_000
const MAX_RETURNED_DXF_CHARS = 120_000

function toTextResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2)
      }
    ],
    ...(isError ? { isError: true } : {})
  }
}

async function fetchDxfWithTimeout(url: string): Promise<string> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('dxfUrl must use http:// or https://')
  }

  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(),
    EXTERNAL_FETCH_TIMEOUT_MS
  )

  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal
    })
    if (!response.ok) {
      throw new Error(`Failed to fetch DXF (${response.status} ${response.statusText})`)
    }
    return await response.text()
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(
        `Timed out fetching DXF after ${EXTERNAL_FETCH_TIMEOUT_MS}ms`
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function loadDatabase(input: {
  dxf?: string
  dxfUrl?: string
}): Promise<AcDbDatabase> {
  const db = new AcDbDatabase()
  let dxfText = input.dxf
  if (!dxfText && input.dxfUrl) {
    dxfText = await fetchDxfWithTimeout(input.dxfUrl)
  }
  if (dxfText && dxfText.trim()) {
    await db.read(dxfText, { readOnly: false }, AcDbFileType.DXF)
  }
  return db
}

function exportDxfText(db: AcDbDatabase): string {
  return exportDatabaseToDxf(db, 'AC1027').text
}

function compressDxfToBase64Url(dxfText: string): string {
  return zlib
    .deflateRawSync(Buffer.from(dxfText, 'utf-8'), { level: 9 })
    .toString('base64url')
}

function decompressDxfFromBase64Url(dxfz: string): string {
  const compressed = Buffer.from(dxfz, 'base64url')
  return zlib.inflateRawSync(compressed).toString('utf-8')
}

function buildViewerShareUrl(
  appOrigin: string | undefined,
  dxfText: string,
  title: string
): { viewerUrl?: string; urlTooLarge?: boolean } {
  if (!appOrigin) return {}
  const compressed = zlib
    .deflateRawSync(Buffer.from(dxfText, 'utf-8'), { level: 9 })
    .toString('base64url')
  if (compressed.length > MAX_URL_COMPRESSED_CHARS) {
    return { urlTooLarge: true }
  }
  const cleanOrigin = appOrigin.replace(/\/+$/, '')
  const params = new URLSearchParams({
    dxfz: compressed,
    name: title
  })
  return { viewerUrl: `${cleanOrigin}/#${params.toString()}` }
}

/**
 * Creates a stateless Remote MCP Server for Web-CAD.
 *
 * Designed for Vercel Hobby (10s limit) and cloud AI clients such as
 * gemini.google.com, Antigravity, Claude, and Cursor.
 */
export function createRemoteMcpServer(
  options: RemoteMcpServerOptions = {}
): McpServer {
  const user: McpUserContext = options.user ?? {
    uid: 'anonymous',
    isAdmin: false
  }
  const server = new McpServer({
    name: 'web-cad-remote-mcp',
    version: '1.1.0'
  })

  // Loose shim to avoid TS2589 with MCP SDK + zod generics.
  const register = server.registerTool.bind(server) as (
    name: string,
    config: {
      description: string
      inputSchema: Record<string, z.ZodTypeAny>
    },
    handler: (
      input: Record<string, unknown>
    ) => Promise<ReturnType<typeof toTextResult>>
  ) => void

  register(
    'get_cad_api',
    {
      description:
        'Return a concise reference of the cad.* JavaScript API supported by draw_and_share, plus minimal examples for creating layers, lines, circles, polylines, and text.',
      inputSchema: {}
    },
    async () => {
      return toTextResult({
        ok: true,
        uid: user.uid,
        isAdmin: Boolean(user.isAdmin),
        summary: CAD_SCRIPT_API_SUMMARY,
        example: [
          "cad.edit.transaction('Draw', tx => {",
          "  tx.createLayer('Walls');",
          "  tx.drawRectangle({ corner1: { x: 0, y: 0 }, corner2: { x: 5000, y: 3000 }, layer: 'Walls' });",
          "  tx.drawCircle({ center: { x: 2500, y: 1500 }, radius: 600, layer: 'Walls' });",
          "  tx.drawText({ position: { x: 2100, y: 1450 }, text: 'Room A', height: 200, layer: 'Walls' });",
          '});',
          'return { entities: cad.entities.count(() => true) };'
        ].join('\n')
      })
    }
  )

  register(
    'inspect_dxf',
    {
      description:
        'Parse a DXF string or remote http(s) DXF URL (4.5s timeout) and return a compact drawing summary (layers, entity counts, extents).',
      inputSchema: {
        dxf: z
          .string()
          .optional()
          .describe('Raw DXF file text to inspect.'),
        dxfUrl: z
          .string()
          .url()
          .optional()
          .describe('Public http(s) URL to a .dxf file (4.5s fetch timeout).'),
        title: z
          .string()
          .optional()
          .describe('Optional display name for the drawing.')
      }
    },
    async input => {
      try {
        const dxf = input.dxf as string | undefined
        const dxfUrl = input.dxfUrl as string | undefined
        const title = (input.title as string | undefined)?.trim() || 'drawing.dxf'
        if (!dxf && !dxfUrl) {
          return toTextResult(
            { ok: false, error: 'Provide either dxf or dxfUrl.' },
            true
          )
        }
        const db = await loadDatabase({ dxf, dxfUrl })
        const session = createDatabaseSession(db, { title })
        const context = getDrawingContext(session)
        return toTextResult({
          ok: true,
          title,
          context
        })
      } catch (error) {
        return toTextResult(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          },
          true
        )
      }
    }
  )

  register(
    'draw_and_share',
    {
      description:
        'One-shot CAD drawing tool: optionally loads a starting DXF (string or URL), executes a cad.* JavaScript script, exports DXF, and returns a drawing summary plus a direct viewerUrl that opens the result in Web-CAD.',
      inputSchema: {
        code: z
          .string()
          .min(1)
          .describe(
            "JavaScript function body using cad.* (e.g. cad.edit.transaction('Draw', tx => { tx.drawLine({ start: { x: 0, y: 0 }, end: { x: 100, y: 0 } }); tx.drawCircle({ center: { x: 50, y: 50 }, radius: 25 }); })). Call get_cad_api if unsure of method signatures."
          ),
        title: z
          .string()
          .optional()
          .describe('Output filename, e.g. floorplan.dxf (default: drawing.dxf).'),
        dxf: z
          .string()
          .optional()
          .describe('Optional starting DXF text to edit instead of a blank drawing.'),
        dxfUrl: z
          .string()
          .url()
          .optional()
          .describe('Optional http(s) URL of a starting .dxf file (4.5s timeout).'),
        includeDxf: z
          .boolean()
          .optional()
          .describe(
            'Set true to include the raw DXF text in the response (truncated if >120KB). Default false.'
          ),
        includeDwgBase64: z
          .boolean()
          .optional()
          .describe(
            'Set true to also export and verify a binary AutoCAD .DWG file (base64-encoded). Default false.'
          )
      }
    },
    async input => {
      try {
        const code = String(input.code || '')
        const rawTitle = (input.title as string | undefined)?.trim() || 'drawing.dxf'
        const title = rawTitle.toLowerCase().endsWith('.dxf')
          ? rawTitle
          : `${rawTitle}.dxf`
        const db = await loadDatabase({
          dxf: input.dxf as string | undefined,
          dxfUrl: input.dxfUrl as string | undefined
        })
        const session = createDatabaseSession(db, { title })
        const scriptResult = await executeCadScript({ code }, session)
        const dxfText = exportDxfText(db)
        const context = getDrawingContext(session)
        const { viewerUrl, urlTooLarge } = buildViewerShareUrl(
          options.appOrigin,
          dxfText,
          title
        )

        const includeDxf = Boolean(input.includeDxf)
        const dxfTruncated = includeDxf && dxfText.length > MAX_RETURNED_DXF_CHARS
        const includeDwgBase64 = Boolean(input.includeDwgBase64)
        const dwgExport = includeDwgBase64
          ? exportDatabaseToDwg(db, 'AC1027')
          : undefined

        return toTextResult({
          ok: scriptResult.success,
          uid: user.uid,
          isAdmin: Boolean(user.isAdmin),
          title,
          viewerUrl,
          ...(urlTooLarge
            ? {
                viewerUrlNote:
                  'Drawing DXF exceeded URL share limit; set includeDxf=true to retrieve raw DXF.'
              }
            : {}),
          dxfBytes: Buffer.byteLength(dxfText, 'utf-8'),
          ...(dwgExport
            ? {
                dwgBytes: dwgExport.buffer.byteLength,
                dwgVerifiedEntities: dwgExport.verifiedEntityCount,
                dwgBase64: Buffer.from(dwgExport.buffer).toString('base64')
              }
            : {}),
          summary: context,
          scriptResult: {
            success: scriptResult.success,
            message: scriptResult.message,
            value: scriptResult.value,
            log: scriptResult.log,
            error: scriptResult.error
          },
          ...(includeDxf
            ? {
                dxf: dxfTruncated
                  ? dxfText.slice(0, MAX_RETURNED_DXF_CHARS)
                  : dxfText,
                dxfTruncated
              }
            : {})
        })
      } catch (error) {
        return toTextResult(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          },
          true
        )
      }
    }
  )

  register(
    'inspect_bridge',
    {
      description:
        "Inspect the user's live browser CAD drawing via MCP Bridge (sessionId like br_xxxx). Returns layers, entity counts, extents, and current revision.",
      inputSchema: {
        sessionId: z
          .string()
          .min(1)
          .describe(
            'Bridge Session ID shown in the Web-CAD MCP Bridge panel (e.g. br_8k3m9p2x).'
          )
      }
    },
    async input => {
      try {
        if (!options.bridge) {
          return toTextResult(
            { ok: false, error: 'Bridge storage is not available on this server.' },
            true
          )
        }
        const sessionId = String(input.sessionId || '').trim()
        const record = await options.bridge.get(sessionId)
        if (!record) {
          return toTextResult(
            {
              ok: false,
              error: `Bridge session "${sessionId}" not found. Ask the user to click "MCP Bridge" in Web-CAD.`
            },
            true
          )
        }
        const dxfText = decompressDxfFromBase64Url(record.dxfz)
        const db = await loadDatabase({ dxf: dxfText })
        const session = createDatabaseSession(db, { title: record.name })
        const context = getDrawingContext(session)
        return toTextResult({
          ok: true,
          uid: user.uid,
          sessionId: record.id,
          revision: record.revision,
          title: record.name,
          updatedBy: record.updatedBy,
          updatedAt: record.updatedAt,
          context
        })
      } catch (error) {
        return toTextResult(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          },
          true
        )
      }
    }
  )

  register(
    'edit_bridge',
    {
      description:
        "Take over and edit the user's LIVE browser CAD drawing via MCP Bridge (sessionId like br_xxxx). Executes a cad.* JavaScript script directly on the user's current drawing and pushes the updated drawing back so their browser canvas auto-reloads in real time.",
      inputSchema: {
        sessionId: z
          .string()
          .min(1)
          .describe(
            'Bridge Session ID shown in the Web-CAD MCP Bridge panel (e.g. br_8k3m9p2x).'
          ),
        code: z
          .string()
          .min(1)
          .describe(
            "JavaScript function body using cad.* (e.g. cad.edit.transaction('Edit', tx => { tx.drawLine(...); tx.drawCircle(...); })). Call get_cad_api if unsure of method signatures."
          ),
        intent: z
          .string()
          .max(200)
          .optional()
          .describe('Optional short summary of the edit performed.')
      }
    },
    async input => {
      try {
        if (!options.bridge) {
          return toTextResult(
            { ok: false, error: 'Bridge storage is not available on this server.' },
            true
          )
        }
        const sessionId = String(input.sessionId || '').trim()
        const code = String(input.code || '')
        const record = await options.bridge.get(sessionId)
        if (!record) {
          return toTextResult(
            {
              ok: false,
              error: `Bridge session "${sessionId}" not found. Ask the user to click "MCP Bridge" in Web-CAD.`
            },
            true
          )
        }

        const currentDxf = decompressDxfFromBase64Url(record.dxfz)
        const db = await loadDatabase({ dxf: currentDxf })
        const session = createDatabaseSession(db, { title: record.name })
        const scriptResult = await executeCadScript({ code }, session)
        if (!scriptResult.success) {
          return toTextResult(
            {
              ok: false,
              sessionId: record.id,
              revision: record.revision,
              error: scriptResult.error || scriptResult.message || 'Script failed',
              log: scriptResult.log
            },
            true
          )
        }

        const updatedDxf = exportDxfText(db)
        const updatedDxfz = compressDxfToBase64Url(updatedDxf)
        const nextRecord: BridgeSessionRecord = {
          id: record.id,
          name: record.name,
          dxfz: updatedDxfz,
          revision: record.revision + 1,
          updatedAt: new Date().toISOString(),
          updatedBy: 'mcp-ai'
        }
        await options.bridge.put(nextRecord)

        const context = getDrawingContext(session)
        return toTextResult({
          ok: true,
          uid: user.uid,
          sessionId: nextRecord.id,
          revision: nextRecord.revision,
          title: nextRecord.name,
          intent: input.intent,
          dxfBytes: Buffer.byteLength(updatedDxf, 'utf-8'),
          summary: context,
          scriptResult: {
            success: scriptResult.success,
            message: scriptResult.message,
            value: scriptResult.value,
            log: scriptResult.log
          },
          note: "Updated drawing pushed to the live bridge; the user's browser canvas will auto-refresh within ~3 seconds."
        })
      } catch (error) {
        return toTextResult(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          },
          true
        )
      }
    }
  )

  return server
}
