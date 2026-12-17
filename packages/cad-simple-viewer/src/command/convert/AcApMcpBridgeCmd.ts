import { AcApContext, AcApDocManager } from '../../app/index.js'
import { AcEdCommand, AcEdOpenMode } from '../../editor/index.js'
import { exportDatabaseToDxf } from './AcApCadDocumentExporter.js'

const POLL_INTERVAL_MS = 3000
const PANEL_ID = 'ml-mcp-bridge-panel'

interface BridgeState {
  sessionId: string
  fileName: string
  revision: number
  timer: number | null
  busy: boolean
  polling: boolean
}

const bridgeState: BridgeState = {
  sessionId: '',
  fileName: 'drawing.dxf',
  revision: 0,
  timer: null,
  busy: false,
  polling: false
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = (4 - (normalized.length % 4)) % 4
  const binary = atob(normalized + '='.repeat(padding))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function compressDeflateRaw(text: string): Promise<string> {
  const input = new TextEncoder().encode(text)
  const cs = new CompressionStream('deflate-raw')
  const buf = await new Response(
    new Blob([input]).stream().pipeThrough(cs)
  ).arrayBuffer()
  return bytesToBase64Url(new Uint8Array(buf))
}

async function decompressDeflateRaw(dxfz: string): Promise<ArrayBuffer> {
  const compressed = base64UrlToBytes(dxfz)
  const ds = new DecompressionStream('deflate-raw')
  return await new Response(
    new Blob([compressed as BlobPart]).stream().pipeThrough(ds)
  ).arrayBuffer()
}

function stopBridgePolling(): void {
  if (bridgeState.timer !== null) {
    window.clearInterval(bridgeState.timer)
    bridgeState.timer = null
  }
  bridgeState.polling = false
}

function updatePanelStatus(text: string, color = '#93c5fd'): void {
  const el = document.getElementById('ml-mcp-bridge-status')
  if (el) {
    el.textContent = text
    el.style.color = color
  }
}

function updatePanelSessionUi(): void {
  const idInput = document.getElementById(
    'ml-mcp-bridge-id'
  ) as HTMLInputElement | null
  if (idInput) idInput.value = bridgeState.sessionId
  const revEl = document.getElementById('ml-mcp-bridge-rev')
  if (revEl) {
    revEl.textContent = bridgeState.revision > 0 ? `v${bridgeState.revision}` : ''
  }
}

async function pushCurrentDrawingToBridge(): Promise<void> {
  if (bridgeState.busy) return
  bridgeState.busy = true
  updatePanelStatus('正在同步目前畫布到 MCP 橋接…', '#fbbf24')
  try {
    const doc = AcApDocManager.instance.curDocument
    const { text } = exportDatabaseToDxf(doc.database, 'AC1027')
    const dxfz = await compressDeflateRaw(text)
    const rawName = (doc.fileName || doc.docTitle || 'drawing').trim()
    const baseName = rawName.replace(/\.[^.]+$/, '') || 'drawing'
    const fileName = `${baseName}.dxf`

    const resp = await fetch('/api/bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(bridgeState.sessionId ? { id: bridgeState.sessionId } : {}),
        name: fileName,
        dxfz
      })
    })
    const data = (await resp.json()) as {
      ok?: boolean
      id?: string
      name?: string
      revision?: number
      error?: string
      message?: string
    }
    if (!resp.ok || !data.ok || !data.id) {
      throw new Error(data.message || data.error || `HTTP ${resp.status}`)
    }

    bridgeState.sessionId = data.id
    bridgeState.fileName = data.name || fileName
    bridgeState.revision = data.revision ?? bridgeState.revision + 1
    updatePanelSessionUi()
    updatePanelStatus(
      `● 已連線（v${bridgeState.revision}）— 等待 MCP AI 接管編輯`,
      '#34d399'
    )
    startBridgePolling()
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    updatePanelStatus(`同步失敗：${msg}`, '#f87171')
  } finally {
    bridgeState.busy = false
  }
}

async function pollBridgeOnce(): Promise<void> {
  if (!bridgeState.sessionId || bridgeState.busy || bridgeState.polling) return
  bridgeState.polling = true
  try {
    const url = `/api/bridge?id=${encodeURIComponent(bridgeState.sessionId)}&since=${bridgeState.revision}`
    const resp = await fetch(url, { cache: 'no-store' })
    if (!resp.ok) return
    const data = (await resp.json()) as {
      ok?: boolean
      changed?: boolean
      dxfz?: string
      name?: string
      revision?: number
      updatedBy?: string
    }
    if (
      data.ok &&
      data.changed &&
      data.dxfz &&
      typeof data.revision === 'number' &&
      data.revision > bridgeState.revision
    ) {
      bridgeState.busy = true
      try {
        updatePanelStatus(
          `收到 MCP AI 更新（v${data.revision}），正在載入畫布…`,
          '#60a5fa'
        )
        const dxfBuffer = await decompressDeflateRaw(data.dxfz)
        const targetName = data.name || bridgeState.fileName
        await AcApDocManager.instance.openDocument(targetName, dxfBuffer, {
          mode: AcEdOpenMode.Write
        })
        bridgeState.revision = data.revision
        bridgeState.fileName = targetName
        updatePanelSessionUi()
        updatePanelStatus(
          `● AI 已即時更新畫布（v${bridgeState.revision}）`,
          '#34d399'
        )
      } finally {
        bridgeState.busy = false
      }
    }
  } catch {
    // Ignore transient network errors during background polling.
  } finally {
    bridgeState.polling = false
  }
}

function startBridgePolling(): void {
  if (bridgeState.timer !== null) return
  bridgeState.timer = window.setInterval(() => {
    void pollBridgeOnce()
  }, POLL_INTERVAL_MS)
}

function openOrShowBridgePanel(): void {
  const existing = document.getElementById(PANEL_ID)
  if (existing) {
    existing.style.display = 'block'
    void pushCurrentDrawingToBridge()
    return
  }

  const panel = document.createElement('div')
  panel.id = PANEL_ID
  panel.style.cssText =
    'position:fixed;top:116px;right:18px;z-index:9500;width:360px;max-width:calc(100vw - 32px);background:#111827;color:#f3f4f6;border:1px solid #374151;border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,0.55);font-family:system-ui,-apple-system,sans-serif;overflow:hidden;'

  const header = document.createElement('div')
  header.style.cssText =
    'display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #1f2937;background:#0f172a;'

  const titleWrap = document.createElement('div')
  titleWrap.style.cssText = 'display:flex;align-items:center;gap:8px;'
  const title = document.createElement('strong')
  title.textContent = 'MCP Bridge（AI 即時接管）'
  title.style.cssText = 'font-size:14px;'
  const revBadge = document.createElement('span')
  revBadge.id = 'ml-mcp-bridge-rev'
  revBadge.style.cssText =
    'font-size:11px;padding:2px 6px;border-radius:999px;background:#1e3a8a;color:#bfdbfe;'
  titleWrap.append(title, revBadge)

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.textContent = '✕'
  closeBtn.title = '隱藏面板（背景仍維持連線）'
  closeBtn.style.cssText =
    'background:transparent;border:none;color:#9ca3af;font-size:15px;cursor:pointer;padding:2px 6px;'
  closeBtn.addEventListener('click', () => {
    panel.style.display = 'none'
  })

  header.append(titleWrap, closeBtn)

  const body = document.createElement('div')
  body.style.cssText =
    'padding:14px;display:flex;flex-direction:column;gap:10px;font-size:12px;'

  const status = document.createElement('div')
  status.id = 'ml-mcp-bridge-status'
  status.textContent = '準備連線…'
  status.style.cssText = 'font-size:12px;color:#93c5fd;line-height:1.4;'

  const idLabel = document.createElement('div')
  idLabel.textContent = 'Bridge Session ID'
  idLabel.style.cssText = 'color:#9ca3af;font-size:11px;'

  const idRow = document.createElement('div')
  idRow.style.cssText = 'display:flex;gap:6px;'

  const idInput = document.createElement('input')
  idInput.id = 'ml-mcp-bridge-id'
  idInput.type = 'text'
  idInput.readOnly = true
  idInput.style.cssText =
    'flex:1;background:#0b1220;border:1px solid #374151;border-radius:6px;color:#e5e7eb;padding:6px 8px;font-size:12px;font-family:ui-monospace,SFMono-Regular,monospace;'

  const copyIdBtn = document.createElement('button')
  copyIdBtn.type = 'button'
  copyIdBtn.textContent = '複製 ID'
  copyIdBtn.style.cssText =
    'background:#1f2937;color:#e5e7eb;border:1px solid #374151;border-radius:6px;padding:6px 10px;font-size:12px;cursor:pointer;white-space:nowrap;'
  copyIdBtn.addEventListener('click', () => {
    if (!bridgeState.sessionId) return
    void navigator.clipboard?.writeText(bridgeState.sessionId).then(() => {
      copyIdBtn.textContent = '已複製'
      setTimeout(() => (copyIdBtn.textContent = '複製 ID'), 1500)
    })
  })
  idRow.append(idInput, copyIdBtn)

  const copyPromptBtn = document.createElement('button')
  copyPromptBtn.type = 'button'
  copyPromptBtn.textContent = '一鍵複製給 Gemini / AI 的接管指令'
  copyPromptBtn.style.cssText =
    'background:#2563eb;color:#ffffff;border:none;border-radius:6px;padding:8px 12px;font-size:12px;font-weight:600;cursor:pointer;'
  copyPromptBtn.addEventListener('click', () => {
    if (!bridgeState.sessionId) return
    const prompt = `@Web-CAD 請接管我目前正在畫的圖紙（Bridge ID: ${bridgeState.sessionId}），先用 inspect_bridge 查看現有圖紙，再用 edit_bridge 直接在上面幫我修改：`
    void navigator.clipboard?.writeText(prompt).then(() => {
      copyPromptBtn.textContent = '已複製接管指令！直接貼給 Gemini 即可'
      setTimeout(
        () => (copyPromptBtn.textContent = '一鍵複製給 Gemini / AI 的接管指令'),
        2000
      )
    })
  })

  const actionsRow = document.createElement('div')
  actionsRow.style.cssText = 'display:flex;gap:8px;'

  const pushBtn = document.createElement('button')
  pushBtn.type = 'button'
  pushBtn.textContent = '推送目前畫布給 AI'
  pushBtn.style.cssText =
    'flex:1;background:#1f2937;color:#e5e7eb;border:1px solid #374151;border-radius:6px;padding:6px 10px;font-size:12px;cursor:pointer;'
  pushBtn.addEventListener('click', () => {
    void pushCurrentDrawingToBridge()
  })

  const stopBtn = document.createElement('button')
  stopBtn.type = 'button'
  stopBtn.textContent = '停止橋接'
  stopBtn.style.cssText =
    'background:#7f1d1d;color:#fecaca;border:1px solid #991b1b;border-radius:6px;padding:6px 10px;font-size:12px;cursor:pointer;'
  stopBtn.addEventListener('click', () => {
    stopBridgePolling()
    bridgeState.sessionId = ''
    bridgeState.revision = 0
    panel.remove()
  })

  actionsRow.append(pushBtn, stopBtn)

  const tip = document.createElement('p')
  tip.textContent =
    '開啟後每 3 秒自動偵測 MCP AI 的修改並即時更新畫布；若您手動改完圖，按「推送目前畫布給 AI」即可同步。'
  tip.style.cssText = 'margin:2px 0 0;color:#9ca3af;font-size:11px;line-height:1.5;'

  body.append(status, idLabel, idRow, copyPromptBtn, actionsRow, tip)
  panel.append(header, body)
  document.body.append(panel)

  void pushCurrentDrawingToBridge()
}

/**
 * Opens the live MCP Bridge panel so external MCP AI clients (Gemini, Claude,
 * Antigravity) can inspect and edit the user's active browser CAD canvas.
 */
export class AcApMcpBridgeCmd extends AcEdCommand {
  async execute(_context: AcApContext) {
    openOrShowBridgePanel()
  }
}
