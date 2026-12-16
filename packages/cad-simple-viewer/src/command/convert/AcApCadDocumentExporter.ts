import {
  AcDb2dPolyline,
  AcDb3dPolyline,
  AcDbArc,
  AcDbBlockReference,
  AcDbCircle,
  type AcDbDatabase,
  AcDbDimension,
  AcDbEllipse,
  type AcDbEntity,
  AcDbLine,
  AcDbMText,
  AcDbPoint,
  AcDbPolyline,
  AcDbSpline,
  AcDbText
} from '@mlightcad/data-model'
import {
  ACadVersion,
  AcdbPlaceHolder,
  Arc,
  AttachmentPointType,
  BlockRecord,
  CadDictionaryWithDefault,
  CadDocument,
  Circle,
  Color,
  DwgReader,
  DwgWriter,
  DxfWriter,
  Ellipse,
  type Entity,
  Insert,
  Layer,
  Line,
  LineType,
  LineTypeSegment,
  LineWeightType,
  LwPolyline,
  LwPolylineVertex,
  MText,
  Point,
  Spline,
  TextEntity,
  TextHorizontalAlignment,
  TextStyle,
  TextVerticalAlignmentType,
  UnitsType,
  XY,
  XYZ
} from '@node-projects/acad-ts'

/** Supported output versions for DXF / DWG export. */
export type CadExportVersion = 'AC1009' | 'AC1015' | 'AC1027' | 'AC1032'

export interface DwgExportResult {
  buffer: Uint8Array
  entityCount: number
  verifiedEntityCount: number
  version: CadExportVersion
}

export interface DxfExportResult {
  text: string
  entityCount: number
  version: CadExportVersion
}

const VALID_LINEWEIGHTS = new Set<number>([
  LineWeightType.Default, // -3
  LineWeightType.ByBlock, // -2
  LineWeightType.ByLayer, // -1
  0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106,
  120, 140, 158, 200, 211
])

function resolveAcadVersion(version: CadExportVersion): ACadVersion {
  switch (version) {
    case 'AC1009':
      return ACadVersion.AC1009
    case 'AC1015':
      return ACadVersion.AC1015
    case 'AC1032':
      return ACadVersion.AC1032
    case 'AC1027':
    default:
      return ACadVersion.AC1027
  }
}

function sanitizeLineWeight(
  raw: unknown,
  fallback: LineWeightType
): LineWeightType {
  if (typeof raw === 'number' && VALID_LINEWEIGHTS.has(raw)) {
    return raw as LineWeightType
  }
  return fallback
}

function toAcadColor(
  rawColor: {
    isByLayer?: boolean
    isByBlock?: boolean
    colorIndex?: number
    RGB?: number
  } | null | undefined,
  defaultColor: Color,
  allowByLayerOrBlock = true
): Color {
  if (!rawColor) return defaultColor
  if (rawColor.isByLayer) return allowByLayerOrBlock ? Color.byLayer : defaultColor
  if (rawColor.isByBlock) return allowByLayerOrBlock ? Color.byBlock : defaultColor
  const aci = rawColor.colorIndex
  if (typeof aci === 'number' && aci >= 1 && aci <= 255) {
    return new Color(aci)
  }
  const rgb = rawColor.RGB
  if (typeof rgb === 'number' && Number.isFinite(rgb)) {
    return Color.fromTrueColor(rgb & 0xffffff)
  }
  return defaultColor
}

function resolveUnits(insunits: unknown): UnitsType {
  if (
    typeof insunits === 'number' &&
    Number.isInteger(insunits) &&
    insunits >= 0 &&
    insunits <= 23
  ) {
    return insunits === 0 ? UnitsType.Millimeters : (insunits as UnitsType)
  }
  return UnitsType.Millimeters
}

interface BoundsAccumulator {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
  hasPoints: boolean
}

function createBounds(): BoundsAccumulator {
  return {
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
    hasPoints: false
  }
}

function expandBounds(b: BoundsAccumulator, x: number, y: number, z = 0): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return
  if (x < b.minX) b.minX = x
  if (y < b.minY) b.minY = y
  if (z < b.minZ) b.minZ = z
  if (x > b.maxX) b.maxX = x
  if (y > b.maxY) b.maxY = y
  if (z > b.maxZ) b.maxZ = z
  b.hasPoints = true
}

function applyCommonEntityProps(
  target: Entity,
  source: AcDbEntity,
  ctx: ConvertContext
): void {
  const { layerMap, defaultLayer, lineTypeMap } = ctx
  const layerName = (source.layer || '0').trim()
  const layer =
    layerMap.get(layerName) ??
    layerMap.get(layerName.toLowerCase()) ??
    defaultLayer
  target.layer = layer
  target.color = toAcadColor(
    source.color as {
      isByLayer?: boolean
      isByBlock?: boolean
      colorIndex?: number
      RGB?: number
    },
    Color.byLayer
  )
  target.lineWeight = sanitizeLineWeight(
    source.lineWeight,
    LineWeightType.ByLayer
  )
  try {
    const ltName = (source.lineType || '').trim()
    if (ltName) {
      const lt =
        lineTypeMap.get(ltName) ?? lineTypeMap.get(ltName.toLowerCase())
      if (lt) target.lineType = lt
    }
    const ltScale = source.linetypeScale
    if (typeof ltScale === 'number' && Number.isFinite(ltScale) && ltScale > 0) {
      target.lineTypeScale = ltScale
    }
  } catch {
    // Ignore if entity has no attached database for linetype lookup.
  }
}

interface ConvertContext {
  doc: CadDocument
  database: AcDbDatabase
  layerMap: Map<string, Layer>
  defaultLayer: Layer
  lineTypeMap: Map<string, LineType>
  textStyleMap: Map<string, TextStyle>
  blockMap: Map<string, BlockRecord>
  buildingBlocks: Set<string>
}

function getOrCreateBlockRecord(
  blockName: string,
  srcBlock:
    | {
        name?: string
        origin?: { x: number; y: number; z?: number }
        newIterator(): Iterable<AcDbEntity>
      }
    | undefined,
  ctx: ConvertContext
): BlockRecord | undefined {
  const cleanName = (blockName || srcBlock?.name || '').trim()
  if (!cleanName || cleanName.startsWith('*Model_Space') || cleanName.startsWith('*Paper_Space')) {
    return undefined
  }
  const key = cleanName.toLowerCase()
  const existing = ctx.blockMap.get(key)
  if (existing) return existing
  if (!srcBlock || ctx.buildingBlocks.has(key)) return undefined

  ctx.buildingBlocks.add(key)
  try {
    const blockRecord = new BlockRecord(cleanName)
    if (srcBlock.origin && blockRecord.blockEntity) {
      blockRecord.blockEntity.basePoint = new XYZ(
        srcBlock.origin.x || 0,
        srcBlock.origin.y || 0,
        srcBlock.origin.z || 0
      )
    }
    ctx.doc.blockRecords?.add(blockRecord)
    ctx.blockMap.set(key, blockRecord)

    const dummyBounds = createBounds()
    for (const sub of srcBlock.newIterator()) {
      const converted = convertEntity(sub, ctx, dummyBounds)
      for (const item of converted) {
        blockRecord.entities.add(item)
      }
    }
    return blockRecord
  } finally {
    ctx.buildingBlocks.delete(key)
  }
}

function convertEntity(
  entity: AcDbEntity,
  ctx: ConvertContext,
  bounds: BoundsAccumulator
): Entity[] {
  const { database, textStyleMap } = ctx
  if (entity instanceof AcDbLine) {
    const s = entity.startPoint
    const e = entity.endPoint
    const line = new Line(
      new XYZ(s.x, s.y, s.z ?? 0),
      new XYZ(e.x, e.y, e.z ?? 0)
    )
    applyCommonEntityProps(line, entity, ctx)
    expandBounds(bounds, s.x, s.y, s.z ?? 0)
    expandBounds(bounds, e.x, e.y, e.z ?? 0)
    return [line]
  }

  if (entity instanceof AcDbCircle) {
    const c = entity.center
    const r = Math.abs(entity.radius)
    if (!(r > 0) || !Number.isFinite(r)) return []
    const circle = new Circle()
    circle.center = new XYZ(c.x, c.y, c.z ?? 0)
    circle.radius = r
    applyCommonEntityProps(circle, entity, ctx)
    expandBounds(bounds, c.x - r, c.y - r, c.z ?? 0)
    expandBounds(bounds, c.x + r, c.y + r, c.z ?? 0)
    return [circle]
  }

  if (entity instanceof AcDbArc) {
    const c = entity.center
    const r = Math.abs(entity.radius)
    if (!(r > 0) || !Number.isFinite(r)) return []
    const arc = new Arc()
    arc.center = new XYZ(c.x, c.y, c.z ?? 0)
    arc.radius = r
    arc.startAngle = Number.isFinite(entity.startAngle) ? entity.startAngle : 0
    arc.endAngle = Number.isFinite(entity.endAngle)
      ? entity.endAngle
      : Math.PI * 2
    applyCommonEntityProps(arc, entity, ctx)
    expandBounds(bounds, c.x - r, c.y - r, c.z ?? 0)
    expandBounds(bounds, c.x + r, c.y + r, c.z ?? 0)
    return [arc]
  }

  if (entity instanceof AcDbPolyline) {
    const count = entity.numberOfVertices
    if (count < 2) return []
    const lwp = new LwPolyline()
    lwp.isClosed = Boolean(entity.closed)
    lwp.elevation = Number.isFinite(entity.elevation) ? entity.elevation : 0
    for (let i = 0; i < count; i++) {
      const pt = entity.getPoint2dAt(i)
      const bulge = entity.getBulgeAt(i)
      const v = new LwPolylineVertex(new XY(pt.x, pt.y))
      if (Number.isFinite(bulge) && bulge !== 0) {
        v.bulge = bulge
      }
      lwp.vertices.push(v)
      expandBounds(bounds, pt.x, pt.y, lwp.elevation)
    }
    applyCommonEntityProps(lwp, entity, ctx)
    return [lwp]
  }

  if (entity instanceof AcDb2dPolyline) {
    const count = entity.numberOfVertices
    if (count < 2) return []
    const lwp = new LwPolyline()
    lwp.isClosed = Boolean(entity.closed)
    lwp.elevation = Number.isFinite(entity.elevation) ? entity.elevation : 0
    for (let i = 0; i < count; i++) {
      const pt = entity.getPointAt(i)
      const bulge = entity.getBulgeAt(i)
      const v = new LwPolylineVertex(new XY(pt.x, pt.y))
      if (Number.isFinite(bulge) && bulge !== 0) {
        v.bulge = bulge
      }
      lwp.vertices.push(v)
      expandBounds(bounds, pt.x, pt.y, lwp.elevation)
    }
    applyCommonEntityProps(lwp, entity, ctx)
    return [lwp]
  }

  if (entity instanceof AcDb3dPolyline) {
    const count = entity.numberOfVertices
    if (count < 2) return []
    const lwp = new LwPolyline()
    lwp.isClosed = Boolean(entity.closed)
    for (let i = 0; i < count; i++) {
      const pt = entity.getPointAt(i)
      lwp.vertices.push(new LwPolylineVertex(new XY(pt.x, pt.y)))
      expandBounds(bounds, pt.x, pt.y, pt.z ?? 0)
    }
    applyCommonEntityProps(lwp, entity, ctx)
    return [lwp]
  }

  if (entity instanceof AcDbSpline) {
    const nurbs = (
      entity as unknown as {
        nurbsData?: () => {
          degree?: number
          knots?: number[]
          controlPoints?: Array<{ x: number; y: number; z?: number }>
          weights?: number[]
        }
      }
    ).nurbsData?.()
    if (!nurbs || !nurbs.controlPoints || nurbs.controlPoints.length < 2) {
      return []
    }
    const spline = new Spline()
    spline.degree =
      typeof nurbs.degree === 'number' && nurbs.degree >= 1 ? nurbs.degree : 3
    for (const cp of nurbs.controlPoints) {
      spline.controlPoints.push(new XYZ(cp.x, cp.y, cp.z ?? 0))
      expandBounds(bounds, cp.x, cp.y, cp.z ?? 0)
    }
    if (Array.isArray(nurbs.knots)) {
      for (const k of nurbs.knots) {
        if (Number.isFinite(k)) spline.knots.push(k)
      }
    }
    if (Array.isArray(nurbs.weights) && nurbs.weights.length === nurbs.controlPoints.length) {
      for (const w of nurbs.weights) {
        spline.weights.push(Number.isFinite(w) && w > 0 ? w : 1)
      }
    }
    applyCommonEntityProps(spline, entity, ctx)
    return [spline]
  }

  if (entity instanceof AcDbEllipse) {
    const c = entity.center
    const majorR = Math.abs(entity.majorAxisRadius)
    const minorR = Math.abs(entity.minorAxisRadius)
    if (!(majorR > 0) || !(minorR > 0)) return []
    const axis = entity.majorAxis
    const axisLen = Math.hypot(axis.x, axis.y, axis.z ?? 0) || 1
    const ux = axis.x / axisLen
    const uy = axis.y / axisLen
    const uz = (axis.z ?? 0) / axisLen
    const ell = new Ellipse()
    ell.center = new XYZ(c.x, c.y, c.z ?? 0)
    ell.majorAxisEndPoint = new XYZ(ux * majorR, uy * majorR, uz * majorR)
    ell.radiusRatio = Math.min(1, Math.max(1e-6, minorR / majorR))
    let startParam = Number.isFinite(entity.startAngle) ? entity.startAngle : 0
    let endParam = Number.isFinite(entity.endAngle)
      ? entity.endAngle
      : Math.PI * 2
    if (Math.abs(endParam - startParam) < 1e-9) {
      startParam = 0
      endParam = Math.PI * 2
    }
    ell.startParameter = startParam
    ell.endParameter = endParam
    applyCommonEntityProps(ell, entity, ctx)
    expandBounds(bounds, c.x - majorR, c.y - majorR, c.z ?? 0)
    expandBounds(bounds, c.x + majorR, c.y + majorR, c.z ?? 0)
    return [ell]
  }

  if (entity instanceof AcDbMText) {
    const loc = entity.location
    const rot = Number.isFinite(entity.rotation) ? entity.rotation : 0
    const dir = entity.direction
    const dirLen =
      dir && Number.isFinite(dir.x) && Number.isFinite(dir.y)
        ? Math.hypot(dir.x, dir.y, dir.z ?? 0)
        : 0
    const mt = new MText()
    mt.insertPoint = new XYZ(loc.x, loc.y, loc.z ?? 0)
    // Always set a non-zero unit direction vector to satisfy AutoCAD MTEXT spec.
    mt.alignmentPoint =
      dirLen > 1e-6
        ? new XYZ(dir.x / dirLen, dir.y / dirLen, (dir.z ?? 0) / dirLen)
        : new XYZ(Math.cos(rot), Math.sin(rot), 0)
    mt.value = entity.contents ?? ''
    mt.height =
      Number.isFinite(entity.height) && entity.height > 0 ? entity.height : 2.5
    mt.rectangleWidth =
      Number.isFinite(entity.width) && entity.width > 0 ? entity.width : 0
    const rawAp = entity.attachmentPoint as unknown as number
    let mappedAp = rawAp
    if (rawAp === 10) mappedAp = 7 // BaselineLeft -> BottomLeft
    else if (rawAp === 11) mappedAp = 8 // BaselineCenter -> BottomCenter
    else if (rawAp === 12) mappedAp = 9 // BaselineRight -> BottomRight
    mt.attachmentPoint =
      typeof mappedAp === 'number' && mappedAp >= 1 && mappedAp <= 9
        ? (mappedAp as unknown as AttachmentPointType)
        : AttachmentPointType.TopLeft
    const styleName = (entity.styleName || '').trim()
    if (styleName) {
      const st =
        textStyleMap.get(styleName) ?? textStyleMap.get(styleName.toLowerCase())
      if (st) mt.style = st
    }
    applyCommonEntityProps(mt, entity, ctx)
    expandBounds(bounds, loc.x, loc.y, loc.z ?? 0)
    expandBounds(bounds, loc.x + mt.height, loc.y + mt.height, loc.z ?? 0)
    return [mt]
  }

  if (entity instanceof AcDbText) {
    const pos = entity.position
    const txt = new TextEntity()
    txt.insertPoint = new XYZ(pos.x, pos.y, pos.z ?? 0)
    txt.value = entity.textString ?? ''
    txt.height =
      Number.isFinite(entity.height) && entity.height > 0 ? entity.height : 2.5
    txt.rotation = Number.isFinite(entity.rotation) ? entity.rotation : 0
    if (Number.isFinite(entity.widthFactor) && entity.widthFactor > 0) {
      txt.widthFactor = entity.widthFactor
    }
    if (Number.isFinite(entity.oblique)) {
      txt.obliqueAngle = entity.oblique
    }
    const hMode = entity.horizontalMode as unknown as number
    const vMode = entity.verticalMode as unknown as number
    if (typeof hMode === 'number' && hMode >= 0 && hMode <= 5) {
      txt.horizontalAlignment = hMode as unknown as TextHorizontalAlignment
    }
    if (typeof vMode === 'number' && vMode >= 0 && vMode <= 3) {
      txt.verticalAlignment = vMode as unknown as TextVerticalAlignmentType
    }
    const styleName = (entity.styleName || '').trim()
    if (styleName) {
      const st =
        textStyleMap.get(styleName) ?? textStyleMap.get(styleName.toLowerCase())
      if (st) txt.style = st
    }
    const ap = entity.alignmentPoint
    if (
      ap &&
      (entity.hasAlignmentPoint || hMode !== 0 || vMode !== 0) &&
      Number.isFinite(ap.x) &&
      Number.isFinite(ap.y)
    ) {
      txt.alignmentPoint = new XYZ(ap.x, ap.y, ap.z ?? 0)
      expandBounds(bounds, ap.x, ap.y, ap.z ?? 0)
    } else {
      expandBounds(bounds, pos.x, pos.y, pos.z ?? 0)
      expandBounds(bounds, pos.x + txt.height, pos.y + txt.height, pos.z ?? 0)
    }
    applyCommonEntityProps(txt, entity, ctx)
    return [txt]
  }

  if (entity instanceof AcDbBlockReference) {
    const srcBlock =
      entity.blockTableRecord ??
      (entity.blockName
        ? database.tables.blockTable.getAt(entity.blockName)
        : undefined)
    const blockRecord = getOrCreateBlockRecord(
      entity.blockName,
      srcBlock as
        | {
            name?: string
            origin?: { x: number; y: number; z?: number }
            newIterator(): Iterable<AcDbEntity>
          }
        | undefined,
      ctx
    )
    if (!blockRecord) return []
    const pos = entity.position
    const sf = entity.scaleFactors
    const ins = new Insert(blockRecord)
    ins.insertPoint = new XYZ(pos.x, pos.y, pos.z ?? 0)
    ins.xScale = sf && Number.isFinite(sf.x) && sf.x !== 0 ? sf.x : 1
    ins.yScale = sf && Number.isFinite(sf.y) && sf.y !== 0 ? sf.y : 1
    ins.zScale = sf && Number.isFinite(sf.z) && sf.z !== 0 ? sf.z : 1
    ins.rotation = Number.isFinite(entity.rotation) ? entity.rotation : 0
    applyCommonEntityProps(ins, entity, ctx)
    try {
      const ext = entity.geometricExtents
      if (ext && !ext.isEmpty()) {
        expandBounds(bounds, ext.min.x, ext.min.y, ext.min.z ?? 0)
        expandBounds(bounds, ext.max.x, ext.max.y, ext.max.z ?? 0)
      } else {
        expandBounds(bounds, pos.x, pos.y, pos.z ?? 0)
      }
    } catch {
      expandBounds(bounds, pos.x, pos.y, pos.z ?? 0)
    }
    return [ins]
  }

  if (entity instanceof AcDbPoint) {
    const pos = entity.position
    const pt = new Point(new XYZ(pos.x, pos.y, pos.z ?? 0))
    applyCommonEntityProps(pt, entity, ctx)
    expandBounds(bounds, pos.x, pos.y, pos.z ?? 0)
    return [pt]
  }

  if (entity instanceof AcDbDimension) {
    // Convert the dimension's visual block entities (*D#) so dimensions render
    // cleanly in AutoCAD without broken 340 block references.
    const dimBlockId = (entity as unknown as { dimBlockId?: string }).dimBlockId
    if (dimBlockId) {
      const blockRecord = database.tables.blockTable.getIdAt(dimBlockId)
      if (blockRecord) {
        const subEntities: Entity[] = []
        const iter = blockRecord.newIterator()
        for (const sub of iter) {
          subEntities.push(...convertEntity(sub, ctx, bounds))
        }
        if (subEntities.length > 0) return subEntities
      }
    }
    return []
  }

  return []
}

/**
 * Builds a clean, AutoCAD-compliant `@node-projects/acad-ts` {@link CadDocument}
 * from an `@mlightcad/data-model` {@link AcDbDatabase}.
 */
export function buildCadDocumentFromDatabase(
  database: AcDbDatabase,
  version: CadExportVersion = 'AC1027'
): { doc: CadDocument; entityCount: number } {
  const doc = new CadDocument(resolveAcadVersion(version))
  const header = doc.header!
  const textStyles = doc.textStyles!
  const lineTypes = doc.lineTypes!
  const rootDictionary = doc.rootDictionary!
  const layers = doc.layers!
  const entities = doc.entities!
  const vPorts = doc.vPorts!

  // Header settings: metric millimeters, Model space active (TILEMODE=1).
  header.insUnits = resolveUnits(database.insunits)
  header.measurementUnits = 1
  header.showModelSpace = true
  header.tileModeEnabled = true
  if (typeof database.ltscale === 'number' && Number.isFinite(database.ltscale) && database.ltscale > 0) {
    header.lineTypeScale = database.ltscale
  }

  // Copy all linetypes (dashed, center, hidden, etc.) so dashed lines stay dashed.
  const lineTypeMap = new Map<string, LineType>()
  for (const existingLt of lineTypes) {
    lineTypeMap.set(existingLt.name, existingLt)
    lineTypeMap.set(existingLt.name.toLowerCase(), existingLt)
  }
  const ltIter = database.tables.linetypeTable.newIterator()
  for (const srcLt of ltIter) {
    const name = (srcLt.name || '').trim()
    if (!name) continue
    if (lineTypeMap.has(name) || lineTypeMap.has(name.toLowerCase())) continue
    const lt = new LineType(name)
    lt.description = srcLt.comments ?? ''
    const numDashes = srcLt.numDashes ?? 0
    for (let i = 0; i < numDashes; i++) {
      const len = srcLt.dashLengthAt(i)
      if (Number.isFinite(len)) {
        const seg = new LineTypeSegment()
        seg.length = len
        lt.addSegment(seg)
      }
    }
    lineTypes.add(lt)
    lineTypeMap.set(name, lt)
    lineTypeMap.set(name.toLowerCase(), lt)
  }

  // Copy all text styles so fonts & bigfonts are preserved (fallback Standard -> txt.shx).
  const textStyleMap = new Map<string, TextStyle>()
  for (const style of textStyles) {
    if (style.name.toLowerCase() === 'standard' && !style.filename) {
      style.filename = 'txt.shx'
    }
    textStyleMap.set(style.name, style)
    textStyleMap.set(style.name.toLowerCase(), style)
  }
  const tsIter = database.tables.textStyleTable.newIterator()
  for (const srcTs of tsIter) {
    const name = (srcTs.name || '').trim()
    if (!name) continue
    const existing = textStyleMap.get(name) ?? textStyleMap.get(name.toLowerCase())
    const target = existing ?? new TextStyle(name)
    const rawFile = (srcTs.fileName || '').trim()
    if (rawFile) {
      target.filename = rawFile
    } else if (!target.filename) {
      target.filename = 'txt.shx'
    }
    const bigFont = (srcTs.bigFontFileName || '').trim()
    if (bigFont) target.bigFontFilename = bigFont
    if (Number.isFinite(srcTs.textSize) && srcTs.textSize >= 0) {
      target.height = srcTs.textSize
    }
    if (Number.isFinite(srcTs.xScale) && srcTs.xScale > 0) {
      target.width = srcTs.xScale
    }
    if (Number.isFinite(srcTs.obliquingAngle)) {
      target.obliqueAngle = srcTs.obliquingAngle
    }
    if (!existing) {
      textStyles.add(target)
      textStyleMap.set(name, target)
      textStyleMap.set(name.toLowerCase(), target)
    }
  }

  // Ensure ACAD_PLOTSTYLENAME dictionary with Normal AcdbPlaceHolder exists.
  const existingPlotDict = [...rootDictionary].find(
    entry => entry.name === 'ACAD_PLOTSTYLENAME'
  )
  if (!existingPlotDict) {
    const plotDict = new CadDictionaryWithDefault('ACAD_PLOTSTYLENAME')
    const placeholder = new AcdbPlaceHolder()
    placeholder.name = 'Normal'
    plotDict.add(placeholder)
    plotDict.defaultEntry = placeholder
    rootDictionary.add(plotDict)
  }

  // Build layers with legal lineweight (-3 Default) and explicit ACI/RGB color.
  const layerMap = new Map<string, Layer>()
  let defaultLayer: Layer | undefined
  for (const existing of layers) {
    existing.lineWeight = LineWeightType.Default
    layerMap.set(existing.name, existing)
    layerMap.set(existing.name.toLowerCase(), existing)
    if (existing.name === '0') defaultLayer = existing
  }
  if (!defaultLayer) {
    defaultLayer = new Layer('0')
    defaultLayer.color = new Color(7)
    defaultLayer.lineWeight = LineWeightType.Default
    layers.add(defaultLayer)
    layerMap.set('0', defaultLayer)
  }

  const layerIter = database.tables.layerTable.newIterator()
  for (const srcLayer of layerIter) {
    const name = (srcLayer.name || '').trim()
    if (!name) continue
    const existing = layerMap.get(name) ?? layerMap.get(name.toLowerCase())
    const target = existing ?? new Layer(name)
    target.color = toAcadColor(
      srcLayer.color as {
        isByLayer?: boolean
        isByBlock?: boolean
        colorIndex?: number
        RGB?: number
      },
      new Color(7),
      false
    )
    target.lineWeight = sanitizeLineWeight(
      srcLayer.lineWeight,
      LineWeightType.Default
    )
    const layerLtName = (srcLayer.linetype || '').trim()
    if (layerLtName) {
      const lt =
        lineTypeMap.get(layerLtName) ??
        lineTypeMap.get(layerLtName.toLowerCase())
      if (lt) target.lineType = lt
    }
    target.isOn = !srcLayer.isOff
    if (!existing) {
      layers.add(target)
      layerMap.set(name, target)
      layerMap.set(name.toLowerCase(), target)
    }
  }

  // Convert all model-space entities and compute bounding box.
  const bounds = createBounds()
  const blockMap = new Map<string, BlockRecord>()
  for (const existingBlock of doc.blockRecords ?? []) {
    blockMap.set(existingBlock.name.toLowerCase(), existingBlock)
  }
  const convertCtx: ConvertContext = {
    doc,
    database,
    layerMap,
    defaultLayer,
    lineTypeMap,
    textStyleMap,
    blockMap,
    buildingBlocks: new Set<string>()
  }
  let entityCount = 0
  const modelSpace = database.tables.blockTable.modelSpace
  if (modelSpace) {
    const entityIter = modelSpace.newIterator()
    for (const srcEntity of entityIter) {
      const converted = convertEntity(srcEntity, convertCtx, bounds)
      for (const item of converted) {
        entities.add(item)
        entityCount++
      }
    }
  }

  // Write model-space extents, limits, and update *Active VPORT for auto Zoom Extents.
  if (bounds.hasPoints) {
    const width = Math.max(bounds.maxX - bounds.minX, 1)
    const height = Math.max(bounds.maxY - bounds.minY, 1)
    const padX = width * 0.1
    const padY = height * 0.1

    header.modelSpaceExtMin = new XYZ(bounds.minX, bounds.minY, bounds.minZ)
    header.modelSpaceExtMax = new XYZ(bounds.maxX, bounds.maxY, bounds.maxZ)
    header.modelSpaceLimitsMin = new XY(bounds.minX - padX, bounds.minY - padY)
    header.modelSpaceLimitsMax = new XY(bounds.maxX + padX, bounds.maxY + padY)

    const cx = (bounds.minX + bounds.maxX) / 2
    const cy = (bounds.minY + bounds.maxY) / 2
    const viewHeight = Math.max(height * 1.2, width * 0.75, 10)
    for (const vp of vPorts) {
      if (vp.name.toLowerCase() === '*active') {
        vp.center = new XY(cx, cy)
        vp.viewHeight = viewHeight
      }
    }
  }

  return { doc, entityCount }
}

/**
 * Patches ASCII DXF output from `DxfWriter` to guarantee:
 * 1. Every `LAYER` record's group `390` points to the `Normal` `ACDBPLACEHOLDER` handle.
 * 2. `$TILEMODE = 1` is explicitly present in `HEADER`.
 * 3. Standard `\r\n` (CRLF) line endings.
 */
function postProcessAcadDxf(dxfText: string): string {
  const rawLines = dxfText.replace(/\r\n/g, '\n').split('\n')
  const pairs: Array<[string, string]> = []
  for (let i = 0; i < rawLines.length - 1; i += 2) {
    pairs.push([rawLines[i], rawLines[i + 1]])
  }

  // Locate the handle (group 5) of the first ACDBPLACEHOLDER in OBJECTS.
  let placeholderHandle = ''
  let inObjects = false
  for (let i = 0; i < pairs.length; i++) {
    const code = pairs[i][0].trim()
    const val = pairs[i][1].trim()
    if (code === '0' && val === 'SECTION' && pairs[i + 1]?.[1].trim() === 'OBJECTS') {
      inObjects = true
    } else if (inObjects && code === '0' && val === 'ENDSEC') {
      inObjects = false
    } else if (inObjects && code === '0' && val === 'ACDBPLACEHOLDER') {
      for (let j = i + 1; j < pairs.length && pairs[j][0].trim() !== '0'; j++) {
        if (pairs[j][0].trim() === '5') {
          placeholderHandle = pairs[j][1].trim()
          break
        }
      }
      if (placeholderHandle) break
    }
  }

  // Check if $TILEMODE exists in HEADER.
  let hasTileMode = false
  let inHeader = false
  for (let i = 0; i < pairs.length; i++) {
    const code = pairs[i][0].trim()
    const val = pairs[i][1].trim()
    if (code === '0' && val === 'SECTION' && pairs[i + 1]?.[1].trim() === 'HEADER') {
      inHeader = true
    } else if (inHeader && code === '0' && val === 'ENDSEC') {
      inHeader = false
    } else if (inHeader && code === '9' && val === '$TILEMODE') {
      hasTileMode = true
      if (pairs[i + 1]?.[0].trim() === '70') {
        pairs[i + 1][1] = '1'
      }
    }
  }

  // Patch LAYER 390 handles and ensure $TILEMODE = 1 in HEADER.
  const out: string[] = []
  let section = ''
  let inLayerRecord = false
  for (let i = 0; i < pairs.length; i++) {
    const [rawCode, rawVal] = pairs[i]
    const code = rawCode.trim()
    const val = rawVal.trim()

    if (code === '0' && val === 'SECTION' && i + 1 < pairs.length) {
      section = pairs[i + 1][1].trim()
      inLayerRecord = false
    } else if (code === '0' && val === 'ENDSEC') {
      if (section === 'HEADER' && !hasTileMode) {
        out.push('  9', '$TILEMODE', ' 70', '1')
        hasTileMode = true
      }
      section = ''
      inLayerRecord = false
    } else if (section === 'TABLES' && code === '0') {
      inLayerRecord = val === 'LAYER'
    }

    if (inLayerRecord && code === '390' && placeholderHandle) {
      out.push(rawCode, placeholderHandle)
      continue
    }

    out.push(rawCode, rawVal)
  }

  return out.join('\r\n') + '\r\n'
}

/**
 * Exports an `@mlightcad/data-model` {@link AcDbDatabase} to a verified binary
 * `.DWG` buffer using `@node-projects/acad-ts` (`DwgWriter` + `DwgReader`
 * in-memory round-trip verification).
 */
export function exportDatabaseToDwg(
  database: AcDbDatabase,
  version: CadExportVersion = 'AC1027'
): DwgExportResult {
  const { doc, entityCount } = buildCadDocumentFromDatabase(database, version)
  const buffer = DwgWriter.writeToBuffer(doc)

  // Verify in-memory with DwgReader so corrupt DWGs are caught immediately.
  const verifiedDoc = DwgReader.readFromStream(
    buffer as unknown as ArrayBuffer
  )
  const verifiedEntityCount = verifiedDoc.entities
    ? [...verifiedDoc.entities].length
    : 0

  return {
    buffer,
    entityCount,
    verifiedEntityCount,
    version
  }
}

/**
 * Exports an `@mlightcad/data-model` {@link AcDbDatabase} to a clean,
 * AutoCAD-compliant ASCII `.DXF` string using `@node-projects/acad-ts`.
 */
export function exportDatabaseToDxf(
  database: AcDbDatabase,
  version: CadExportVersion = 'AC1027'
): DxfExportResult {
  const { doc, entityCount } = buildCadDocumentFromDatabase(database, version)
  const chunks: Uint8Array[] = []
  const encoder = new TextEncoder()
  const stream = {
    write(data: string | Uint8Array) {
      chunks.push(
        typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data)
      )
    },
    end() {}
  }

  DxfWriter.writeToStream(stream as never, doc, false)
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }

  const rawText = new TextDecoder('utf-8').decode(bytes)
  const text = postProcessAcadDxf(rawText)

  return {
    text,
    entityCount,
    version
  }
}
