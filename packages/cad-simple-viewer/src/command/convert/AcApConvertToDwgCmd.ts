import { AcApContext } from '../../app/index.js'
import { AcEdCommand } from '../../editor/index.js'
import { AcApI18n } from '../../i18n/index.js'
import { AcApDwgConvertor } from './AcApDwgConvertor.js'

/**
 * Command for exporting the current CAD drawing to binary DWG format.
 */
export class AcApConvertToDwgCmd extends AcEdCommand {
  async execute(_context: AcApContext) {
    await this.withBusyIndicator(() => {
      const converter = new AcApDwgConvertor()
      converter.convert()
    }, AcApI18n.t('main.message.exportingDwg'))
  }
}
