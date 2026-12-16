import { AcApContext, AcApDocManager } from '../../app/index.js'
import { AcEdCommand } from '../../editor/index.js'
import { AcApI18n } from '../../i18n/index.js'
import { exportDatabaseToDxf } from './AcApCadDocumentExporter.js'

// Hash fragments (#dxfz=...) are never sent to the HTTP server, so modern
// browsers safely handle much larger drawings (~1MB+ uncompressed DXF).
const MAX_SHARE_URL_COMPRESSED_CHARS = 200_000

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function compressDeflateRaw(text: string): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('Browser does not support CompressionStream')
  }
  const input = new TextEncoder().encode(text)
  const cs = new CompressionStream('deflate-raw')
  const compressed = await new Response(
    new Blob([input]).stream().pipeThrough(cs)
  ).arrayBuffer()
  return new Uint8Array(compressed)
}

function showShareLinkDialog(url: string, copied: boolean): void {
  const existing = document.getElementById('ml-share-link-dialog')
  if (existing) existing.remove()

  const backdrop = document.createElement('div')
  backdrop.id = 'ml-share-link-dialog'
  backdrop.style.cssText =
    'position:fixed;inset:0;z-index:10000;background:rgba(3,7,18,0.72);display:flex;align-items:center;justify-content:center;padding:16px;font-family:system-ui,-apple-system,sans-serif;'

  const card = document.createElement('div')
  card.style.cssText =
    'width:100%;max-width:520px;background:#111827;color:#f3f4f6;border:1px solid #374151;border-radius:12px;padding:20px;box-shadow:0 20px 45px rgba(0,0,0,0.5);'

  const title = document.createElement('h3')
  title.textContent = copied
    ? AcApI18n.t('main.message.shareLinkCopied')
    : AcApI18n.t('main.message.shareLinkReady')
  title.style.cssText = 'margin:0 0 8px;font-size:16px;font-weight:600;'

  const hint = document.createElement('p')
  hint.textContent = AcApI18n.t('main.message.shareLinkHint')
  hint.style.cssText = 'margin:0 0 12px;font-size:13px;color:#9ca3af;'

  const row = document.createElement('div')
  row.style.cssText = 'display:flex;gap:8px;margin-bottom:14px;'

  const input = document.createElement('input')
  input.type = 'text'
  input.readOnly = true
  input.value = url
  input.style.cssText =
    'flex:1;background:#0b1220;border:1px solid #374151;border-radius:6px;color:#e5e7eb;padding:8px 10px;font-size:12px;font-family:ui-monospace,SFMono-Regular,monospace;'
  input.addEventListener('focus', () => input.select())

  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.textContent = copied
    ? AcApI18n.t('main.message.copied')
    : AcApI18n.t('main.message.copy')
  copyBtn.style.cssText =
    'background:#2563eb;color:#fff;border:none;border-radius:6px;padding:8px 14px;font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap;'
  copyBtn.addEventListener('click', () => {
    void navigator.clipboard?.writeText(url).then(() => {
      copyBtn.textContent = AcApI18n.t('main.message.copied')
    })
  })

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.textContent = AcApI18n.t('main.message.close')
  closeBtn.style.cssText =
    'background:#1f2937;color:#e5e7eb;border:1px solid #374151;border-radius:6px;padding:6px 14px;font-size:13px;cursor:pointer;float:right;'
  closeBtn.addEventListener('click', () => backdrop.remove())

  backdrop.addEventListener('click', e => {
    if (e.target === backdrop) backdrop.remove()
  })

  row.append(input, copyBtn)
  card.append(title, hint, row, closeBtn)
  backdrop.append(card)
  document.body.append(backdrop)
  input.focus()
  input.select()
}

/**
 * Generates a `?dxfz=...&name=...` shareable viewer URL for the current drawing.
 */
export class AcApShareLinkCmd extends AcEdCommand {
  async execute(_context: AcApContext) {
    try {
      await this.withBusyIndicator(async () => {
        const doc = AcApDocManager.instance.curDocument
        const { text } = exportDatabaseToDxf(doc.database, 'AC1027')
        const compressed = await compressDeflateRaw(text)
        const encoded = bytesToBase64Url(compressed)

        if (encoded.length > MAX_SHARE_URL_COMPRESSED_CHARS) {
          window.alert(AcApI18n.t('main.message.shareLinkTooLarge'))
          return
        }

        const rawName = (doc.fileName || doc.docTitle || 'drawing').trim()
        const baseName = rawName.replace(/\.[^.]+$/, '') || 'drawing'
        const fileName = `${baseName}.dxf`

        const params = new URLSearchParams({
          dxfz: encoded,
          name: fileName
        })
        const shareUrl = `${window.location.origin}${window.location.pathname}#${params.toString()}`

        let copied = false
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(shareUrl)
            copied = true
          }
        } catch {
          copied = false
        }

        showShareLinkDialog(shareUrl, copied)
      }, AcApI18n.t('main.message.generatingShareLink'))
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error('[ShareLink] Failed to generate share link:', error)
      window.alert(`Share Link failed: ${msg}`)
    }
  }
}
