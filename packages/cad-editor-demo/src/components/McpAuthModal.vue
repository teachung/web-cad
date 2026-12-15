<template>
  <div v-if="open" class="mcp-modal-backdrop" @click.self="$emit('close')">
    <div class="mcp-modal" role="dialog" aria-modal="true" aria-label="Remote MCP">
      <div class="mcp-modal-header">
        <div>
          <h3>Remote MCP 連接（Gemini / AI Agent）</h3>
          <p class="mcp-subtitle">
            使用 Google 帳號登入即可領取個人專屬 MCP 連結，直接連接 gemini.google.com 或其他 AI 客戶端。
          </p>
        </div>
        <button type="button" class="mcp-close-btn" @click="$emit('close')">✕</button>
      </div>

      <div class="mcp-modal-body">
        <div v-if="!googleClientId" class="mcp-notice mcp-notice-warn">
          尚未設定 <code>VITE_GOOGLE_CLIENT_ID</code>。請在 Vercel Environment Variables 加入
          <code>VITE_GOOGLE_CLIENT_ID</code>、<code>GOOGLE_CLIENT_ID</code> 與
          <code>MCP_SIGNING_SECRET</code> 後重新部署。
        </div>

        <template v-else>
          <div v-if="!mcpInfo" class="mcp-login-box">
            <div ref="googleBtnRef" class="mcp-google-btn-slot"></div>
            <p v-if="loading" class="mcp-status">正在驗證 Google 登入並簽發專屬連結…</p>
          </div>

          <div v-if="errorMsg" class="mcp-notice mcp-notice-error">
            {{ errorMsg }}
          </div>

          <div v-if="mcpInfo" class="mcp-result-box">
            <div class="mcp-account-row">
              <span>已登入：<strong>{{ mcpInfo.email || mcpInfo.uid }}</strong></span>
              <button type="button" class="mcp-link-btn" @click="copyText(mcpInfo.uid, 'uid')">
                {{ copied === 'uid' ? '已複製 UID' : '複製 UID' }}
              </button>
            </div>

            <label class="mcp-label">個人專屬 MCP 伺服器網址（貼到 Gemini 自訂連接器）</label>
            <div class="mcp-url-row">
              <input type="text" readonly :value="mcpInfo.mcpUrl" class="mcp-url-input" />
              <button type="button" class="mcp-primary-btn" @click="copyText(mcpInfo.mcpUrl, 'url')">
                {{ copied === 'url' ? '已複製' : '複製連結' }}
              </button>
            </div>

            <div class="mcp-actions-row">
              <button type="button" class="mcp-secondary-btn" :disabled="loading" @click="rotateLink">
                {{ loading ? '處理中…' : '重設連結（重新簽發）' }}
              </button>
              <button type="button" class="mcp-secondary-btn" @click="signOut">
                切換 Google 帳號
              </button>
            </div>

            <ol class="mcp-steps">
              <li>開啟 <strong>gemini.google.com → 連接器 → + 自訂</strong></li>
              <li>伺服器網址貼上上方專屬連結，驗證方式選擇 <strong>無驗證</strong></li>
              <li>開一個新對話輸入 <code>@Web-CAD</code> 即可直接畫圖並取得預覽連結</li>
            </ol>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'

interface McpAuthInfo {
  uid: string
  email?: string
  token: string
  mcpUrl: string
  mcpBaseUrl: string
}

interface GoogleAccountsId {
  initialize(config: {
    client_id: string
    callback: (response: { credential?: string }) => void
  }): void
  renderButton(
    parent: HTMLElement,
    options: Record<string, string | number>
  ): void
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: GoogleAccountsId
      }
    }
  }
}

const props = defineProps<{ open: boolean }>()
defineEmits<{ (e: 'close'): void }>()

const googleClientId = (
  (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? ''
).trim()

const googleBtnRef = ref<HTMLElement | null>(null)
const idToken = ref('')
const mcpInfo = ref<McpAuthInfo | null>(null)
const loading = ref(false)
const errorMsg = ref('')
const copied = ref<'url' | 'uid' | ''>('')

let gsiScriptPromise: Promise<void> | null = null

function loadGsiScript(): Promise<void> {
  if (window.google?.accounts?.id) return Promise.resolve()
  if (gsiScriptPromise) return gsiScriptPromise
  gsiScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://accounts.google.com/gsi/client'
    script.async = true
    script.defer = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('無法載入 Google 登入元件'))
    document.head.appendChild(script)
  })
  return gsiScriptPromise
}

async function issueMcpLink(token: string, rotate = false) {
  loading.value = true
  errorMsg.value = ''
  try {
    const res = await fetch(`/api/mcp-auth${rotate ? '?rotate=1' : ''}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ rotate })
    })
    const data = (await res.json()) as Partial<McpAuthInfo> & { error?: string }
    if (!res.ok || !data.mcpUrl || !data.uid || !data.token) {
      throw new Error(data.error || `領取 MCP 連結失敗（HTTP ${res.status}）`)
    }
    mcpInfo.value = {
      uid: data.uid,
      email: data.email,
      token: data.token,
      mcpUrl: data.mcpUrl,
      mcpBaseUrl: data.mcpBaseUrl ?? `${window.location.origin}/api/mcp`
    }
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '領取 MCP 連結失敗'
  } finally {
    loading.value = false
  }
}

async function renderGoogleButton() {
  if (!googleClientId || mcpInfo.value) return
  try {
    await loadGsiScript()
    await nextTick()
    if (!googleBtnRef.value || !window.google?.accounts?.id) return
    googleBtnRef.value.innerHTML = ''
    window.google.accounts.id.initialize({
      client_id: googleClientId,
      callback: response => {
        if (!response.credential) {
          errorMsg.value = '未取得 Google 登入憑證'
          return
        }
        idToken.value = response.credential
        void issueMcpLink(response.credential, false)
      }
    })
    window.google.accounts.id.renderButton(googleBtnRef.value, {
      theme: 'filled_blue',
      size: 'large',
      text: 'signin_with',
      shape: 'rectangular',
      width: 280
    })
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : 'Google 登入初始化失敗'
  }
}

function rotateLink() {
  if (!idToken.value) return
  void issueMcpLink(idToken.value, true)
}

function signOut() {
  idToken.value = ''
  mcpInfo.value = null
  errorMsg.value = ''
  void renderGoogleButton()
}

async function copyText(text: string, kind: 'url' | 'uid') {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = kind
    setTimeout(() => {
      if (copied.value === kind) copied.value = ''
    }, 2000)
  } catch {
    errorMsg.value = '複製失敗，請手動選取複製'
  }
}

watch(
  () => props.open,
  isOpen => {
    if (isOpen && !mcpInfo.value) {
      void renderGoogleButton()
    }
  }
)
</script>

<style scoped>
.mcp-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(3, 7, 18, 0.72);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.mcp-modal {
  width: 100%;
  max-width: 540px;
  background: #111827;
  color: #f3f4f6;
  border: 1px solid #374151;
  border-radius: 12px;
  box-shadow: 0 20px 45px rgba(0, 0, 0, 0.5);
  overflow: hidden;
  font-family: system-ui, -apple-system, sans-serif;
}

.mcp-modal-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 18px 20px;
  border-bottom: 1px solid #1f2937;
}

.mcp-modal-header h3 {
  margin: 0 0 4px;
  font-size: 16px;
  font-weight: 600;
}

.mcp-subtitle {
  margin: 0;
  font-size: 13px;
  color: #9ca3af;
}

.mcp-close-btn {
  background: transparent;
  border: none;
  color: #9ca3af;
  font-size: 18px;
  cursor: pointer;
  padding: 2px 6px;
}

.mcp-close-btn:hover {
  color: #ffffff;
}

.mcp-modal-body {
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.mcp-login-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 16px 0;
  gap: 12px;
}

.mcp-status {
  margin: 0;
  font-size: 13px;
  color: #93c5fd;
}

.mcp-notice {
  padding: 12px 14px;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.5;
}

.mcp-notice-warn {
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(245, 158, 11, 0.4);
  color: #fde68a;
}

.mcp-notice-error {
  background: rgba(239, 68, 68, 0.14);
  border: 1px solid rgba(239, 68, 68, 0.4);
  color: #fecaca;
}

.mcp-account-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 13px;
  margin-bottom: 10px;
}

.mcp-label {
  display: block;
  font-size: 12px;
  color: #9ca3af;
  margin-bottom: 6px;
}

.mcp-url-row {
  display: flex;
  gap: 8px;
}

.mcp-url-input {
  flex: 1;
  background: #0b1220;
  border: 1px solid #374151;
  border-radius: 6px;
  color: #e5e7eb;
  padding: 8px 10px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, monospace;
}

.mcp-primary-btn {
  background: #2563eb;
  color: #fff;
  border: none;
  border-radius: 6px;
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.mcp-primary-btn:hover {
  background: #1d4ed8;
}

.mcp-actions-row {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.mcp-secondary-btn {
  background: #1f2937;
  color: #e5e7eb;
  border: 1px solid #374151;
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 12px;
  cursor: pointer;
}

.mcp-secondary-btn:hover {
  background: #374151;
}

.mcp-link-btn {
  background: transparent;
  color: #60a5fa;
  border: none;
  font-size: 12px;
  cursor: pointer;
}

.mcp-steps {
  margin: 14px 0 0;
  padding-left: 18px;
  font-size: 12px;
  color: #9ca3af;
  line-height: 1.7;
}
</style>
