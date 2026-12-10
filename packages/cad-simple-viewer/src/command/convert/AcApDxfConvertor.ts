import { AcApDocManager } from '../../app/index.js'

/**
 * Utility class for exporting the current CAD drawing to DXF format.
 */
export class AcApDxfConvertor {
  /**
   * Exports the current drawing database to a DXF file and downloads it.
   */
  convert() {
    const document = AcApDocManager.instance.curDocument
    const raw = document.database.dxfOut(undefined, 6, 'AC1027')
    const rawText =
      typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
    const dxfContent = this.sanitizeDxfForAutoCad(rawText)
    const baseName = this.getBaseName(document.fileName || document.docTitle)
    this.createFileAndDownloadIt(dxfContent, `${baseName}.dxf`)
  }

  private sanitizeDxfForAutoCad(text: string): string {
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

  private createFileAndDownloadIt(
    dxfContent: string | Uint8Array,
    fileName: string
  ) {
    const blobPart: BlobPart =
      typeof dxfContent === 'string' ? dxfContent : new Uint8Array(dxfContent)
    const dxfBlob = new Blob([blobPart], {
      type: 'application/dxf;charset=utf-8'
    })
    const url = URL.createObjectURL(dxfBlob)
    const downloadLink = document.createElement('a')
    downloadLink.href = url
    downloadLink.download = fileName
    document.body.appendChild(downloadLink)
    downloadLink.click()
    document.body.removeChild(downloadLink)
    URL.revokeObjectURL(url)
  }

  private getBaseName(fileName: string) {
    const normalizedName = fileName?.trim() || 'drawing'
    return normalizedName.replace(/\.[^.]+$/, '') || 'drawing'
  }
}
