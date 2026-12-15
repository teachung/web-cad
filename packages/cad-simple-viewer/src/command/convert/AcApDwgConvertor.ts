import { AcApDocManager } from '../../app/index.js'
import {
  type CadExportVersion,
  exportDatabaseToDwg
} from './AcApCadDocumentExporter.js'

/**
 * Utility class for exporting the current CAD drawing to binary AutoCAD DWG format.
 */
export class AcApDwgConvertor {
  /**
   * Exports the current drawing database to a verified `.dwg` file and downloads it.
   */
  convert(version: CadExportVersion = 'AC1027') {
    const document = AcApDocManager.instance.curDocument
    const { buffer } = exportDatabaseToDwg(document.database, version)
    const baseName = this.getBaseName(document.fileName || document.docTitle)
    this.createFileAndDownloadIt(buffer, `${baseName}.dwg`)
  }

  private createFileAndDownloadIt(dwgContent: Uint8Array, fileName: string) {
    const blobPart: BlobPart = new Uint8Array(dwgContent)
    const dwgBlob = new Blob([blobPart], {
      type: 'application/acad'
    })
    const url = URL.createObjectURL(dwgBlob)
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
