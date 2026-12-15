import { AcApDocManager } from '../../app/index.js'
import {
  type CadExportVersion,
  exportDatabaseToDxf
} from './AcApCadDocumentExporter.js'

/**
 * Utility class for exporting the current CAD drawing to AutoCAD-compliant DXF format.
 */
export class AcApDxfConvertor {
  /**
   * Exports the current drawing database to a clean DXF file and downloads it.
   */
  convert(version: CadExportVersion = 'AC1027') {
    const document = AcApDocManager.instance.curDocument
    const { text } = exportDatabaseToDxf(document.database, version)
    const baseName = this.getBaseName(document.fileName || document.docTitle)
    this.createFileAndDownloadIt(text, `${baseName}.dxf`)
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
