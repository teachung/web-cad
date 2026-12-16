<template>
  <div id="app-root">
    <!-- Upload screen when no drawing is open -->
    <div v-if="!showViewer" class="upload-screen">
      <button
        type="button"
        class="mcp-fab-btn"
        title="Google 登入領取個人 Remote MCP 連結"
        @click="mcpModalOpen = true"
      >
        Remote MCP
      </button>
      <FileUpload
        :landing-manager="landingDataSources"
        @file-select="handleFileSelect"
        @new-drawing="handleNewDrawing"
        @url-select="handleUrlSelect"
      />
    </div>

    <!-- CAD viewer when a file is selected or a new drawing is created -->
    <div v-else-if="viewerPrepared">
      <MlCadViewer
        locale="default"
        :url="store.selectedUrl ?? undefined"
        :local-file="store.selectedFile ?? undefined"
        :mode="selectedMode"
        :use-main-thread-draw="useMainThreadDraw"
        :draw-no-plot-layers="drawNoPlotLayers"
        :progressive-rendering="progressiveRendering"
        :open-view-mode="openViewMode"
        :circle-sides="circleSides"
        :paper-space-background="paperSpaceBackground"
        :theme="viewerTheme"
        :disable-export="disableExport"
        @create="onViewerCreate"
        :base-url="BASE_URL"
      />
    </div>

    <McpAuthModal :open="mcpModalOpen" @close="mcpModalOpen = false" />
  </div>
</template>

<script setup lang="ts">
import {
  AcApMouseBindingError,
  acapResolveMouseBindings,
  AcApSettingManager,
  type AcApSettings
} from '@mlightcad/cad-simple-viewer'
import {
  AcApDataSourceManager,
  AcApOpenViewMode,
  AcEdOpenMode,
  acuiAttachDataSources
} from '@mlightcad/cad-simple-viewer/file-open-panel'
import {
  ACDB_DRAW_CIRCLE_SIDES_DRAFT,
  ACGI_PAPER_SPACE_BACKGROUND,
  log
} from '@mlightcad/data-model'
import { computed, defineAsyncComponent, nextTick, ref } from 'vue'

import FileUpload from './components/FileUpload.vue'
import McpAuthModal from './components/McpAuthModal.vue'
import {
  getGoogleDriveEnvConfig,
  registerGoogleDriveFromEnv
} from './googleDriveEnv'
import type { LandingOpenOptions } from './landing/openOptions'
import { initializeLocale } from './locale'
import { getOneDriveEnvConfig, registerOneDriveFromEnv } from './onedriveEnv'
import { registerLibreDwgConverter } from './registerLibreDwg'
import { store } from './store'

const MlCadViewer = defineAsyncComponent(() =>
  import('@mlightcad/cad-editor').then(m => m.MlCadViewer)
)

initializeLocale()

const oneDriveEnv = getOneDriveEnvConfig()
const googleDriveEnv = getGoogleDriveEnvConfig()

/**
 * Landing-page registry used before DocManager exists.
 * Outlives the upload screen so the same cloud source instances can be
 * attached to DocManager after the viewer mounts.
 */
const landingDataSources = new AcApDataSourceManager()

const setupLandingCloudSources = async () => {
  if (oneDriveEnv) {
    try {
      const { AcApOneDriveDataSource } =
        await import('@mlightcad/cad-onedrive-plugin')
      if (!landingDataSources.get('onedrive')) {
        const source = new AcApOneDriveDataSource(
          oneDriveEnv,
          landingDataSources
        )
        landingDataSources.register(source)
        await source.restoreSession()
      }
    } catch (error) {
      log.warn('Landing OneDrive data source unavailable:', error)
    }
  }

  if (googleDriveEnv) {
    try {
      const { AcApGoogleDriveDataSource } =
        await import('@mlightcad/cad-google-drive-plugin')
      if (!landingDataSources.get('googledrive')) {
        const source = new AcApGoogleDriveDataSource(
          googleDriveEnv,
          landingDataSources
        )
        landingDataSources.register(source)
        await source.restoreSession()
      }
    } catch (error) {
      log.warn('Landing Google Drive data source unavailable:', error)
    }
  }
}

void setupLandingCloudSources()

let oneDriveRegistered = false
let googleDriveRegistered = false
let viewerRuntimeReady = false

const viewerPrepared = ref(false)
const mcpModalOpen = ref(false)

const settingsDefaults: Partial<AcApSettings> = {}
const navigationQuality = (
  import.meta.env.VITE_NAVIGATION_QUALITY as string | undefined
)
  ?.trim()
  .toLowerCase()
if (
  navigationQuality === 'performance' ||
  navigationQuality === 'balanced' ||
  navigationQuality === 'quality'
) {
  settingsDefaults.navigationQuality = navigationQuality
} else if (navigationQuality) {
  throw new Error(
    'VITE_NAVIGATION_QUALITY must be performance, balanced, or quality.'
  )
}
const mouseBindingsEnv = (
  import.meta.env.VITE_MOUSE_BINDINGS as string | undefined
)?.trim()
if (mouseBindingsEnv) {
  try {
    settingsDefaults.mouseBindings = acapResolveMouseBindings(
      JSON.parse(mouseBindingsEnv)
    )
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof AcApMouseBindingError
    ) {
      throw new Error(`Invalid VITE_MOUSE_BINDINGS: ${error.message}`)
    }
    throw error
  }
}

// Configure before FileUpload reads preferences for the opening screen.
AcApSettingManager.configure({
  storageKey: 'mlightcad.settings.cad-viewer',
  defaults: settingsDefaults
})

const ensureViewerRuntime = async () => {
  if (viewerRuntimeReady) {
    viewerPrepared.value = true
    return
  }
  const { LIBREDWG_PARSER_WORKER_FILE } =
    await import('@mlightcad/cad-simple-viewer')
  registerLibreDwgConverter(`./assets/${LIBREDWG_PARSER_WORKER_FILE}`)
  viewerRuntimeReady = true
  viewerPrepared.value = true
}

const registerOneDriveIfConfigured = async (
  pluginManager: import('@mlightcad/cad-simple-viewer').AcApPluginManager
) => {
  if (oneDriveRegistered || !oneDriveEnv) return
  try {
    const registered = await registerOneDriveFromEnv(pluginManager)
    oneDriveRegistered = registered
    if (registered) {
      log.info('[example] OneDrive data source registered')
    }
  } catch (error) {
    log.warn('OneDrive plugin not available:', error)
  }
}

const registerGoogleDriveIfConfigured = async (
  pluginManager: import('@mlightcad/cad-simple-viewer').AcApPluginManager
) => {
  if (googleDriveRegistered || !googleDriveEnv) return
  try {
    const registered = await registerGoogleDriveFromEnv(pluginManager)
    googleDriveRegistered = registered
    if (registered) {
      log.info('[example] Google Drive data source registered')
    }
  } catch (error) {
    log.warn('Google Drive plugin not available:', error)
  }
}

const initialize = async () => {
  const { AcApDocManager, AcEdCommandStack } =
    await import('@mlightcad/cad-simple-viewer')
  const { AcApQuitCmd } = await import('./commands')
  if (import.meta.env.DEV) {
    ;(
      window as Window & { AcApDocManager?: typeof AcApDocManager }
    ).AcApDocManager = AcApDocManager
  }
  const register = AcApDocManager.instance.commandManager
  register.addCommand(
    AcEdCommandStack.SYSTEMT_COMMAND_GROUP_NAME,
    'quit',
    'quit',
    new AcApQuitCmd()
  )
  register.addCommand(
    AcEdCommandStack.SYSTEMT_COMMAND_GROUP_NAME,
    'exit',
    'exit',
    new AcApQuitCmd()
  )
}

const BASE_URL = 'https://cdn.jsdelivr.net/gh/mlightcad/cad-data@main/'

const showViewer = computed(
  () =>
    store.selectedFile != null ||
    store.selectedUrl != null ||
    store.isNewDrawing
)

const selectedMode = ref<AcEdOpenMode>(AcEdOpenMode.Write)
const useMainThreadDraw = ref(true)
const drawNoPlotLayers = ref(false)
const progressiveRendering = ref(false)
const openViewMode = ref<AcApOpenViewMode | undefined>(undefined)
const circleSides = ref(ACDB_DRAW_CIRCLE_SIDES_DRAFT)
const paperSpaceBackground = ref(ACGI_PAPER_SPACE_BACKGROUND)
const disableExport = ref(false)
const viewerTheme = ref<LandingOpenOptions['theme']>('dark')

const createNewDrawing = async () => {
  const { AcApDocManager, layoutBackgroundColorFromRgb } =
    await import('@mlightcad/cad-simple-viewer')
  const success = await AcApDocManager.instance.newDocument({
    mode: selectedMode.value,
    drawNoPlotLayers: drawNoPlotLayers.value,
    progressiveRendering: progressiveRendering.value,
    circleSides: circleSides.value,
    sysVars: {
      paperbkcolor: layoutBackgroundColorFromRgb(paperSpaceBackground.value)
    },
    ...(openViewMode.value != null ? { openViewMode: openViewMode.value } : {})
  })
  if (!success) {
    log.error('Failed to create new drawing')
  }
}

const onViewerCreate = async () => {
  await initialize()
  const { AcApDocManager } = await import('@mlightcad/cad-simple-viewer')
  // Reuse landing MSAL / GIS clients — a second client for the same app id
  // splits the cache and can block interactive login.
  acuiAttachDataSources(
    landingDataSources,
    AcApDocManager.instance.dataSourceManager
  )
  if (landingDataSources.get('onedrive')) oneDriveRegistered = true
  if (landingDataSources.get('googledrive')) googleDriveRegistered = true
  await registerOneDriveIfConfigured(AcApDocManager.instance.pluginManager)
  await registerGoogleDriveIfConfigured(AcApDocManager.instance.pluginManager)
  if (store.isNewDrawing) {
    await nextTick()
    await createNewDrawing()
  }
}

const applyOpenOptions = (options: LandingOpenOptions) => {
  selectedMode.value = options.mode
  useMainThreadDraw.value = options.useMainThreadDraw
  drawNoPlotLayers.value = options.drawNoPlotLayers
  progressiveRendering.value = options.progressiveRendering
  openViewMode.value = options.openViewMode
  circleSides.value = options.circleSides
  paperSpaceBackground.value = options.paperSpaceBackground
  disableExport.value = options.disableExport
  viewerTheme.value = options.theme
}

const openViewer = async (apply: () => void) => {
  await ensureViewerRuntime()
  apply()
}

const handleFileSelect = (file: File, options: LandingOpenOptions) => {
  void openViewer(() => {
    store.isNewDrawing = false
    store.selectedUrl = null
    store.selectedFile = file
    applyOpenOptions(options)
  })
}

const handleUrlSelect = (url: string, options: LandingOpenOptions) => {
  void openViewer(() => {
    store.isNewDrawing = false
    store.selectedFile = null
    store.selectedUrl = url
    applyOpenOptions(options)
  })
}

const handleNewDrawing = (options: LandingOpenOptions) => {
  void openViewer(() => {
    store.selectedFile = null
    store.selectedUrl = null
    store.isNewDrawing = true
    applyOpenOptions(options)
  })
}

const decodeBase64UrlToBytes = (value: string): Uint8Array => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = (4 - (normalized.length % 4)) % 4
  const binary = atob(normalized + '='.repeat(padding))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

const openCompressedDxf = async (dxfz: string, rawName: string) => {
  if (!dxfz || typeof DecompressionStream === 'undefined') return false
  try {
    const compressed = decodeBase64UrlToBytes(dxfz)
    const ds = new DecompressionStream('deflate-raw')
    const decompressed = await new Response(
      new Blob([compressed as BlobPart]).stream().pipeThrough(ds)
    ).arrayBuffer()
    const fileName = rawName.toLowerCase().endsWith('.dxf')
      ? rawName
      : `${rawName}.dxf`
    const file = new File([decompressed], fileName, {
      type: 'application/dxf'
    })
    await openViewer(() => {
      store.isNewDrawing = false
      store.selectedUrl = null
      store.selectedFile = file
    })
    return true
  } catch (error) {
    log.warn('Failed to decode compressed drawing:', error)
    return false
  }
}

const openFromQueryParams = async () => {
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const queryParams = new URLSearchParams(window.location.search)
  const shareId = queryParams.get('share') || hashParams.get('share')
  const dxfz = hashParams.get('dxfz') || queryParams.get('dxfz')
  const urlParam = hashParams.get('url') || queryParams.get('url')

  if (shareId) {
    try {
      const resp = await fetch(`/api/share?id=${encodeURIComponent(shareId)}`)
      if (resp.ok) {
        const data = (await resp.json()) as { name?: string; dxfz?: string }
        if (
          data.dxfz &&
          (await openCompressedDxf(
            data.dxfz,
            data.name?.trim() || 'shared-drawing.dxf'
          ))
        ) {
          return
        }
      }
    } catch (error) {
      log.warn('Failed to load ?share= drawing:', error)
    }
  }

  if (dxfz) {
    const rawName =
      (hashParams.get('name') || queryParams.get('name'))?.trim() ||
      'shared-drawing.dxf'
    if (await openCompressedDxf(dxfz, rawName)) {
      return
    }
  }

  if (urlParam && /^https?:\/\//i.test(urlParam.trim())) {
    await openViewer(() => {
      store.isNewDrawing = false
      store.selectedFile = null
      store.selectedUrl = urlParam.trim()
    })
  }
}

void openFromQueryParams()
</script>

<style scoped>
#app-root {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  background: #070c16;
}

.upload-screen {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  overflow-x: hidden;
  overflow-y: auto;
  margin: 0;
  padding: 0;
  box-sizing: border-box;
  background: #070c16;
  z-index: 1000;
  pointer-events: auto;
}

.mcp-fab-btn {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 1200;
  background: #2563eb;
  color: #ffffff;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 999px;
  padding: 10px 16px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 8px 24px rgba(37, 99, 235, 0.35);
}

.mcp-fab-btn:hover {
  background: #1d4ed8;
}
</style>
