import {
  AcDbAlignedDimension,
  AcDbCircle,
  AcDbDatabase,
  AcDbLine,
  AcDbMText
} from '@mlightcad/data-model'

import { sanitizeDxfForAutoCad } from '../src/script/saveDxf.js'

describe('sanitizeDxfForAutoCad', () => {
  it('fixes $HANDSEED when it is less than or equal to max handle', () => {
    const dxf = [
      '0',
      'SECTION',
      '2',
      'HEADER',
      '9',
      '$HANDSEED',
      '5',
      '30',
      '0',
      'ENDSEC',
      '0',
      'SECTION',
      '2',
      'ENTITIES',
      '0',
      'LINE',
      '5',
      '30',
      '0',
      'ENDSEC',
      '0',
      'EOF',
      ''
    ].join('\n')

    const sanitized = sanitizeDxfForAutoCad(dxf)
    expect(sanitized).toContain('$HANDSEED\r\n5\r\n31\r\n')
  })

  it('fixes invalid 440 transparency values and $DWGCODEPAGE UTF-8', () => {
    const dxf = [
      '0',
      'SECTION',
      '2',
      'HEADER',
      '9',
      '$DWGCODEPAGE',
      '3',
      'UTF-8',
      '9',
      '$CETRANSPARENCY',
      '440',
      '255',
      '9',
      '$UCSBASE',
      '0',
      'ENDSEC',
      '0',
      'SECTION',
      '2',
      'TABLES',
      '0',
      'LAYER',
      '5',
      '19',
      '440',
      '255',
      '0',
      'ENDSEC',
      '0',
      'SECTION',
      '2',
      'ENTITIES',
      '0',
      'LINE',
      '5',
      '20',
      '440',
      '255',
      '0',
      'CIRCLE',
      '5',
      '21',
      '440',
      '128',
      '0',
      'ENDSEC',
      '0',
      'EOF',
      ''
    ].join('\n')

    const sanitized = sanitizeDxfForAutoCad(dxf)
    expect(sanitized).toContain('$DWGCODEPAGE\r\n3\r\nANSI_1252\r\n')
    expect(sanitized).toContain('$CETRANSPARENCY\r\n440\r\n33554687\r\n')
    expect(sanitized).not.toContain('$UCSBASE')
    expect(sanitized).not.toContain('440\r\n255')
    expect(sanitized).toContain('440\r\n33554560\r\n')
  })

  it('produces valid AutoCAD AC1027 DXF from AcDbDatabase', () => {
    const db = new AcDbDatabase()
    db.createDefaultData()
    const ms = db.tables.blockTable.modelSpace
    ms.appendEntity(new AcDbLine({ x: 0, y: 0, z: 0 }, { x: 100, y: 100, z: 0 }))
    ms.appendEntity(new AcDbCircle({ x: 50, y: 50, z: 0 }, 25))
    const mt = new AcDbMText()
    mt.contents = 'Hello'
    mt.location = { x: 10, y: 10, z: 0 }
    mt.height = 5
    ms.appendEntity(mt)
    ms.appendEntity(
      new AcDbAlignedDimension(
        { x: 0, y: 0, z: 0 },
        { x: 100, y: 0, z: 0 },
        { x: 50, y: -20, z: 0 }
      )
    )

    const raw = db.dxfOut(undefined, 6, 'AC1027')
    const rawText = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
    const sanitized = sanitizeDxfForAutoCad(rawText)

    expect(sanitized).not.toContain('440\r\n255')
    expect(sanitized).toContain('$DWGCODEPAGE\r\n3\r\nANSI_1252\r\n')
    expect(sanitized).not.toContain('$UCSBASE')
    expect(sanitized).not.toContain('$UCSNAME')
    expect(sanitized).not.toContain('73\r\n0\r\n44\r\n1')
    expect(sanitized).toContain('100\r\nAcDbDimStyleTable\r\n71\r\n1\r\n')
    expect(sanitized).toContain('3\r\nACAD_PLOTSTYLENAME\r\n')
    expect(sanitized).toContain('0\r\nACDBDICTIONARYWDFLT\r\n')
    expect(sanitized).toContain('0\r\nACDBPLACEHOLDER\r\n')
    expect(sanitized).toContain('100\r\nAcDbRotatedDimension\r\n')

    const lines = sanitized.split('\r\n')
    let handseed = 0
    let maxHandle = 0
    let inHeader = false
    let headerVar = ''
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const code = lines[i].trim()
      const val = lines[i + 1].trim()
      if (code === '0' && val === 'SECTION' && lines[i + 3]?.trim() === 'HEADER') {
        inHeader = true
      } else if (code === '0' && val === 'ENDSEC') {
        inHeader = false
        headerVar = ''
      } else if (inHeader && code === '9') {
        headerVar = val
      } else if (inHeader && headerVar === '$HANDSEED' && code === '5') {
        handseed = Number.parseInt(val, 16)
      } else if (
        (code === '5' || code === '105') &&
        /^[0-9A-Fa-f]+$/.test(val)
      ) {
        maxHandle = Math.max(maxHandle, Number.parseInt(val, 16))
      }
    }
    expect(handseed).toBeGreaterThan(maxHandle)
  })

  it('fixes degenerate ELLIPSE where start and end parameters are equal', () => {
    const dxf = [
      '0',
      'SECTION',
      '2',
      'ENTITIES',
      '0',
      'ELLIPSE',
      '5',
      '20',
      '41',
      '0',
      '42',
      '0',
      '0',
      'ENDSEC',
      '0',
      'EOF',
      ''
    ].join('\n')

    const sanitized = sanitizeDxfForAutoCad(dxf)
    expect(sanitized).toContain(`41\r\n0\r\n42\r\n${Math.PI * 2}\r\n`)
  })
})
