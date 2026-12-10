import type { AcDbDatabase } from '@mlightcad/data-model'

import type { ToolResultSavedFile } from '../tools/types.js'
import { CAD_MCP_DXF_OUTBOX_KEY } from './scriptApi.js'

/** Options for `cad.file.saveDxf`. A string is treated as `path`. */
export type CadScriptDxfSaveOptions =
  | string
  | {
      /** File path. MCP writes this path; the in-app agent uses the base name as the download. */
      path?: string
      /** Download name when `path` is omitted. `.dxf` is appended when missing. */
      fileName?: string
    }

/** Queued `cad.file.saveDxf` call. The DXF body is produced after the script returns. */
export interface CadScriptDxfSaveRequest {
  path?: string
  fileName: string
}

interface DxfOutboxItem {
  path?: string
  fileName: string
  text: string
}

/**
 * Normalizes a `cad.file.saveDxf` argument into a file name and optional path.
 *
 * @param docTitle - Current drawing title, used when no name is given.
 * @param options - Path string or `{ path?, fileName? }`.
 */
export function normalizeDxfSaveRequest(
  docTitle: string,
  options?: CadScriptDxfSaveOptions
): CadScriptDxfSaveRequest {
  let requestedPath: string | undefined
  let requestedName: string | undefined

  if (typeof options === 'string') {
    requestedPath = options.trim() || undefined
  } else if (options != null) {
    if (typeof options !== 'object') {
      throw new Error(
        'cad.file.saveDxf expects a path string or { path?, fileName? }'
      )
    }
    if (options.path !== undefined && typeof options.path !== 'string') {
      throw new Error('cad.file.saveDxf path must be a string')
    }
    if (
      options.fileName !== undefined &&
      typeof options.fileName !== 'string'
    ) {
      throw new Error('cad.file.saveDxf fileName must be a string')
    }
    requestedPath = options.path?.trim() || undefined
    requestedName = options.fileName?.trim() || undefined
  }

  const fromPath = requestedPath
    ? requestedPath.split(/[/\\]/).filter(Boolean).pop()
    : undefined
  const fallback = `${stripExtension(docTitle) || 'drawing'}.dxf`
  const rawName = requestedName || fromPath || fallback
  const fileName = rawName.toLowerCase().endsWith('.dxf')
    ? rawName
    : `${rawName}.dxf`

  let pathOut = requestedPath
  if (pathOut && /[/\\]$/.test(pathOut)) {
    pathOut = `${pathOut}${fileName}`
  } else if (pathOut && !pathOut.toLowerCase().endsWith('.dxf')) {
    pathOut = `${pathOut}.dxf`
  }

  return pathOut ? { path: pathOut, fileName } : { fileName }
}

/**
 * Serializes the drawing and hands the DXF to the current host.
 *
 * The MCP runner stashes the text on `window` for Node to write. The in-app
 * agent (and the script panel) starts a browser download. The DXF body is
 * never placed on the tool result.
 *
 * @param database - Drawing to export.
 * @param requests - Saves queued by the script.
 * @returns Summaries safe to return to the model.
 */
export function fulfillDxfSaveRequests(
  database: AcDbDatabase,
  requests: readonly CadScriptDxfSaveRequest[]
): ToolResultSavedFile[] {
  if (!requests.length) return []

  const saved: ToolResultSavedFile[] = []
  for (const request of requests) {
    const raw = database.dxfOut(undefined, 6, 'AC1027')
    const text = sanitizeDxfForAutoCad(dxfToText(raw))
    const bytes = utf8ByteLength(text)
    const delivery = deliverDxf(request, text)
    saved.push({
      fileName: request.fileName,
      path: request.path ?? request.fileName,
      bytes,
      delivery
    })
  }
  return saved
}

function deliverDxf(
  request: CadScriptDxfSaveRequest,
  text: string
): ToolResultSavedFile['delivery'] {
  const host = globalThis as unknown as Record<string, unknown>
  if (host.__cadMcp) {
    const box = (host[CAD_MCP_DXF_OUTBOX_KEY] as DxfOutboxItem[] | undefined) ?? []
    box.push({
      path: request.path,
      fileName: request.fileName,
      text
    })
    host[CAD_MCP_DXF_OUTBOX_KEY] = box
    return 'mcp'
  }

  const doc = (globalThis as { document?: Document }).document
  if (doc && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    downloadDxf(doc, request.fileName, text)
    return 'download'
  }

  return 'none'
}

function downloadDxf(doc: Document, fileName: string, text: string): void {
  const blob = new Blob([text], { type: 'application/dxf;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = doc.createElement('a')
  link.href = url
  link.download = fileName
  doc.body.appendChild(link)
  link.click()
  doc.body.removeChild(link)
  URL.revokeObjectURL(url)
}

function dxfToText(value: string | Uint8Array): string {
  if (typeof value === 'string') return value
  return new TextDecoder().decode(value)
}

/**
 * Fixes `@mlightcad/data-model` DXF output for strict AutoCAD parsers:
 * 1. Drops dangling header variables (`$UCSBASE`, `$UCSNAME`) whose empty string
 *    values were omitted by `AcDbDxfFiler.writeString`.
 * 2. Normalizes `$DWGCODEPAGE` from `UTF-8` to `ANSI_1252` (AC1027 files are
 *    already UTF-8 encoded on disk, and AutoCAD expects a legacy code page).
 * 3. Fixes invalid `440` transparency values (`0..255`, emitted when `ByLayer`
 *    is serialized as `(0 << 24) | alpha`): strips default `440 = 255` from
 *    layers/entities and converts `0..255` to `0x020000xx` (`33554432 + alpha`).
 * 4. Ensures every `LAYER` record has a `390` PlotStyleName handle (AutoCAD
 *    rejects AC1015+ DXF files with "Did not receive PlotStyleName" otherwise),
 *    adding `ACAD_PLOTSTYLENAME` (`ACDBDICTIONARYWDFLT` + `ACDBPLACEHOLDER`)
 *    in `OBJECTS` when missing.
 * 5. Ensures `$HANDSEED` is strictly greater than the maximum handle in the
 *    drawing (`maxHandle + 1`).
 * 6. Replaces invalid `MTEXT` line-spacing style `73 = 0` with `73 = 1` (At least).
 * 7. Strips invalid `340` reference group code from `AcDbDimension`.
 */
export function sanitizeDxfForAutoCad(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let section = ''
  let currentHeaderVar = ''
  let currentEntity = ''
  let currentSubclass = ''
  let handseedOutIndex = -1
  let existingHandseed = 0
  let maxHandle = 0

  let layerHas390 = false
  const layer390InsertIndices: number[] = []
  let inDimStyleTableHeader = false
  let dimStyleTableHasSubclass = false
  let dimStyleTableCount = '0'
  let dimType = 0
  let dimHasRotatedSubclass = false
  let ellipseStartParam: number | null = null
  let hasAcadPlotStyleName = false
  let rootDictHandle = ''
  let rootDictEndOutIndex = -1
  let objectsEndSecOutIndex = -1

  for (let i = 0; i < lines.length; i += 2) {
    const rawCode = lines[i]
    if (i + 1 >= lines.length) {
      if (rawCode !== '') out.push(rawCode)
      break
    }
    const code = rawCode.trim()
    let value = lines[i + 1]
    const trimmedVal = value.trim()

    if (code === '0' && trimmedVal === 'SECTION' && i + 3 < lines.length) {
      if (lines[i + 2].trim() === '2') {
        section = lines[i + 3].trim()
      }
      currentHeaderVar = ''
      currentEntity = ''
      currentSubclass = ''
    } else if (code === '0' && trimmedVal === 'ENDSEC') {
      if (currentEntity === 'LAYER' && !layerHas390) {
        layer390InsertIndices.push(out.length)
      }
      if (
        currentEntity === 'DIMENSION' &&
        currentSubclass === 'AcDbAlignedDimension' &&
        (dimType & 7) === 0 &&
        !dimHasRotatedSubclass
      ) {
        out.push('100', 'AcDbRotatedDimension')
      }
      if (section === 'OBJECTS') {
        if (currentEntity === 'DICTIONARY' && rootDictEndOutIndex < 0) {
          rootDictEndOutIndex = out.length
        }
        objectsEndSecOutIndex = out.length
      }
      section = ''
      currentHeaderVar = ''
      currentEntity = ''
      currentSubclass = ''
    } else if (section === 'HEADER' && code === '9') {
      if (i + 2 < lines.length) {
        const nextCode = lines[i + 2].trim()
        if (nextCode === '9' || nextCode === '0') {
          continue
        }
      }
      currentHeaderVar = trimmedVal
    } else if (code === '0') {
      if (currentEntity === 'LAYER' && !layerHas390) {
        layer390InsertIndices.push(out.length)
      }
      if (
        currentEntity === 'DIMENSION' &&
        currentSubclass === 'AcDbAlignedDimension' &&
        (dimType & 7) === 0 &&
        !dimHasRotatedSubclass
      ) {
        out.push('100', 'AcDbRotatedDimension')
      }
      if (inDimStyleTableHeader && !dimStyleTableHasSubclass) {
        out.push('100', 'AcDbDimStyleTable', '71', dimStyleTableCount)
      }
      inDimStyleTableHeader = false
      if (
        section === 'OBJECTS' &&
        currentEntity === 'DICTIONARY' &&
        rootDictEndOutIndex < 0
      ) {
        rootDictEndOutIndex = out.length
      }
      currentEntity = trimmedVal
      currentSubclass = ''
      if (currentEntity === 'LAYER') {
        layerHas390 = false
      } else if (currentEntity === 'DIMENSION') {
        dimType = 0
        dimHasRotatedSubclass = false
      } else if (currentEntity === 'ELLIPSE') {
        ellipseStartParam = null
      }
    } else if (code === '100') {
      currentSubclass = trimmedVal
      if (inDimStyleTableHeader && trimmedVal === 'AcDbDimStyleTable') {
        dimStyleTableHasSubclass = true
      }
      if (
        currentEntity === 'DIMENSION' &&
        trimmedVal === 'AcDbRotatedDimension'
      ) {
        dimHasRotatedSubclass = true
      }
    }

    if (
      section === 'TABLES' &&
      currentEntity === 'TABLE' &&
      code === '2' &&
      trimmedVal === 'DIMSTYLE'
    ) {
      inDimStyleTableHeader = true
      dimStyleTableHasSubclass = false
      dimStyleTableCount = '0'
    } else if (inDimStyleTableHeader && code === '70') {
      dimStyleTableCount = trimmedVal
    }

    if (currentEntity === 'LAYER' && code === '390') {
      layerHas390 = true
    }

    if (
      section === 'OBJECTS' &&
      currentEntity === 'DICTIONARY' &&
      !rootDictHandle &&
      code === '5'
    ) {
      rootDictHandle = trimmedVal
    }

    if (
      section === 'OBJECTS' &&
      code === '3' &&
      trimmedVal === 'ACAD_PLOTSTYLENAME'
    ) {
      hasAcadPlotStyleName = true
    }

    if (
      section === 'HEADER' &&
      currentHeaderVar === '$DWGCODEPAGE' &&
      code === '3' &&
      trimmedVal.toUpperCase() === 'UTF-8'
    ) {
      value = 'ANSI_1252'
    }

    if (code === '440' && /^\d+$/.test(trimmedVal)) {
      const alpha = Number.parseInt(trimmedVal, 10)
      if (alpha >= 0 && alpha <= 255) {
        if (section !== 'HEADER' && alpha === 255) {
          continue
        }
        value = String(0x02000000 | alpha)
      }
    }

    if (
      currentEntity === 'DIMENSION' &&
      currentSubclass === 'AcDbDimension' &&
      code === '70'
    ) {
      const parsed = Number.parseInt(trimmedVal, 10)
      if (Number.isFinite(parsed)) {
        dimType = parsed
      }
    }

    if (
      currentEntity === 'DIMENSION' &&
      currentSubclass === 'AcDbDimension' &&
      code === '340'
    ) {
      continue
    }

    if (
      currentEntity === 'DIMENSION' &&
      currentSubclass === 'AcDbAlignedDimension' &&
      (code === '15' ||
        code === '25' ||
        code === '35' ||
        (code === '52' && (dimType & 7) === 0))
    ) {
      continue
    }

    if (
      (currentEntity === 'MTEXT' || currentSubclass === 'AcDbMText') &&
      code === '73' &&
      trimmedVal === '0'
    ) {
      value = '1'
    }

    if (currentEntity === 'ELLIPSE') {
      if (code === '41') {
        const parsed = Number.parseFloat(trimmedVal)
        if (Number.isFinite(parsed)) {
          ellipseStartParam = parsed
        }
      } else if (code === '42' && ellipseStartParam !== null) {
        const endParam = Number.parseFloat(trimmedVal)
        if (
          Number.isFinite(endParam) &&
          Math.abs(endParam - ellipseStartParam) < 1e-9
        ) {
          value = String(ellipseStartParam + Math.PI * 2)
        }
      }
    }

    if (
      section === 'HEADER' &&
      currentHeaderVar === '$HANDSEED' &&
      code === '5'
    ) {
      const parsed = Number.parseInt(trimmedVal, 16)
      if (Number.isFinite(parsed)) {
        existingHandseed = parsed
      }
      out.push(rawCode, value)
      handseedOutIndex = out.length - 1
      continue
    }

    if (
      (code === '5' ||
        code === '105' ||
        code === '330' ||
        code === '340' ||
        code === '350' ||
        code === '360' ||
        code === '390') &&
      /^[0-9A-Fa-f]+$/.test(trimmedVal)
    ) {
      const parsed = Number.parseInt(trimmedVal, 16)
      if (Number.isFinite(parsed) && parsed > maxHandle) {
        maxHandle = parsed
      }
    }

    out.push(rawCode, value)
  }

  // Inject PlotStyleName dictionary + placeholder when layers are missing 390.
  if (
    layer390InsertIndices.length > 0 &&
    !hasAcadPlotStyleName &&
    rootDictHandle &&
    rootDictEndOutIndex >= 0 &&
    objectsEndSecOutIndex >= 0
  ) {
    const dictHandle = (maxHandle + 1).toString(16).toUpperCase()
    const placeholderHandle = (maxHandle + 2).toString(16).toUpperCase()
    maxHandle += 2

    const dictEntry = ['3', 'ACAD_PLOTSTYLENAME', '350', dictHandle]
    const plotStyleObjects = [
      '0',
      'ACDBDICTIONARYWDFLT',
      '5',
      dictHandle,
      '330',
      rootDictHandle,
      '100',
      'AcDbDictionary',
      '281',
      '1',
      '3',
      'Normal',
      '350',
      placeholderHandle,
      '100',
      'AcDbDictionaryWithDefault',
      '340',
      placeholderHandle,
      '0',
      'ACDBPLACEHOLDER',
      '5',
      placeholderHandle,
      '330',
      dictHandle
    ]

    // Insert from back to front so earlier indices stay valid.
    out.splice(objectsEndSecOutIndex, 0, ...plotStyleObjects)
    out.splice(rootDictEndOutIndex, 0, ...dictEntry)
    for (let k = layer390InsertIndices.length - 1; k >= 0; k--) {
      out.splice(layer390InsertIndices[k], 0, '390', placeholderHandle)
    }
  }

  if (handseedOutIndex >= 0) {
    const nextSeed = Math.max(existingHandseed, maxHandle + 1)
    out[handseedOutIndex] = nextSeed.toString(16).toUpperCase()
  }

  return out.join('\r\n') + '\r\n'
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function stripExtension(name: string | undefined): string {
  const trimmed = name?.trim() || ''
  return trimmed.replace(/\.[^.]+$/, '')
}
