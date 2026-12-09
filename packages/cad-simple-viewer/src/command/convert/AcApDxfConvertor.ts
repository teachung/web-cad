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
    let currentEntity = ''
    let currentSubclass = ''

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
        currentEntity = ''
        currentSubclass = ''
      } else if (code === '0' && trimmedVal === 'ENDSEC') {
        section = ''
        currentEntity = ''
        currentSubclass = ''
      } else if (code === '0') {
        currentEntity = trimmedVal
        currentSubclass = ''
      } else if (code === '100') {
        currentSubclass = trimmedVal
      }

      if (section === 'HEADER' && code === '9' && i + 2 < lines.length) {
        const nextCode = lines[i + 2].trim()
        if (nextCode === '9' || nextCode === '0') {
          continue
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
        (currentEntity === 'MTEXT' || currentSubclass === 'AcDbMText') &&
        code === '73' &&
        trimmedVal === '0'
      ) {
        value = '1'
      }

      out.push(rawCode, value)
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
