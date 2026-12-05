import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const MAX_RECOMMENDED_FILE_BYTES = 8 * 1024 * 1024
const SHORT_CAPTION_MAX_LEN = 4

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let value = n
    for (let k = 0; k < 8; k++) value = (value & 1) ? (0xEDB88320 ^ (value >>> 1)) : (value >>> 1)
    table[n] = value
  }
  return table
})()

function crc32(buffer) {
  let value = -1
  for (let i = 0; i < buffer.length; i++) value = CRC_TABLE[(value ^ buffer[i]) & 0xFF] ^ (value >>> 8)
  return (value ^ -1) >>> 0
}

function zipStore(files) {
  const parts = []
  const central = []
  let offset = 0
  for (const file of files) {
    const nameBuffer = Buffer.from(file.name, 'utf8')
    const checksum = crc32(file.data)
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0x0800, 6)
    localHeader.writeUInt16LE(0, 8)
    localHeader.writeUInt32LE(0, 10)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(file.data.length, 18)
    localHeader.writeUInt32LE(file.data.length, 22)
    localHeader.writeUInt16LE(nameBuffer.length, 26)
    parts.push(localHeader, nameBuffer, file.data)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(0, 10)
    centralHeader.writeUInt32LE(0, 12)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(file.data.length, 20)
    centralHeader.writeUInt32LE(file.data.length, 24)
    centralHeader.writeUInt16LE(nameBuffer.length, 28)
    centralHeader.writeUInt32LE(offset, 42)
    central.push(centralHeader, nameBuffer)
    offset += localHeader.length + nameBuffer.length + file.data.length
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...central, end])
}

function safeEntry(packRoot, entry) {
  const normalized = String(entry).replaceAll('\\', '/')
  if (!normalized || isAbsolute(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`索引包含非法路径：${entry}`)
  }
  const fullPath = resolve(packRoot, normalized)
  if (fullPath !== packRoot && !fullPath.startsWith(packRoot + sep)) {
    throw new Error(`索引路径越界：${entry}`)
  }
  return { name: normalized, fullPath }
}

/** 关键词分词（保留原大小写，与 repo/src/server/search/denoise.js 保持一致）。 */
export function keywordWords(input) {
  if (Array.isArray(input)) {
    return input.flatMap((item) => String(item || '').split(/[\s,，、;；/|]+/)).filter(Boolean)
  }
  return String(input || '').split(/[\s,，、;；/|]+/).filter(Boolean)
}

/**
 * 全库高频词（>=50%, >=8 条）+ 同 (pack, tag) 组内模板词（>=70%, >=5 条）去噪分析。
 * 若某词出现在条目自身 caption 或 file_name 中，则予以保留不误伤。
 */
export function analyzePackBoilerplate(rows, {
  packThreshold = 0.5,
  minPackRows = 8,
  intraThreshold = 0.7,
  minGroupRows = 5,
} = {}) {
  const list = Array.isArray(rows) ? rows : []
  const total = list.length
  const wordsByRow = list.map((row) => keywordWords(row && row.keywords))

  // 1) Whole-pack >=50% boilerplate
  const droppedPack = []
  const packDropSet = new Set()
  if (total >= minPackRows) {
    const counts = new Map()
    for (const toks of wordsByRow) {
      for (const w of new Set(toks.map((t) => t.toLowerCase()))) {
        counts.set(w, (counts.get(w) || 0) + 1)
      }
    }
    const floor = Math.max(2, Math.ceil(total * packThreshold))
    for (const [w, n] of counts) {
      if (n >= floor) {
        droppedPack.push(w)
        packDropSet.add(w)
      }
    }
    droppedPack.sort()
  }

  // 2) Intra-(pack, tag) >=70% boilerplate (group >=5)
  const byTag = new Map()
  for (let i = 0; i < total; i++) {
    const tagKey = String((list[i] && list[i].tag) || '').trim().toLowerCase()
    let bucket = byTag.get(tagKey)
    if (!bucket) {
      bucket = []
      byTag.set(tagKey, bucket)
    }
    bucket.push(i)
  }

  const droppedByTag = {}
  const tagDropSets = new Map()
  for (const [tagKey, indices] of byTag) {
    if (indices.length < minGroupRows) continue
    const counts = new Map()
    for (const idx of indices) {
      for (const w of new Set(wordsByRow[idx].map((t) => t.toLowerCase()))) {
        counts.set(w, (counts.get(w) || 0) + 1)
      }
    }
    const floor = Math.max(2, Math.ceil(indices.length * intraThreshold))
    const drops = []
    for (const [w, n] of counts) {
      if (n >= floor) drops.push(w)
    }
    if (drops.length > 0) {
      drops.sort()
      droppedByTag[tagKey] = drops
      tagDropSets.set(tagKey, new Set(drops))
    }
  }

  // 3) Compute cleaned keywords per row, respecting caption / file_name evidence
  const denoised = new Array(total)
  const updates = []
  for (let i = 0; i < total; i++) {
    const row = list[i] || {}
    const toks = wordsByRow[i]
    const tagKey = String(row.tag || '').trim().toLowerCase()
    const gDrop = tagDropSets.get(tagKey)
    if (packDropSet.size === 0 && !gDrop) {
      denoised[i] = toks.join(' ')
      continue
    }
    const evidence = (String(row.caption || '') + ' ' + String(row.file_name || '')).toLowerCase()
    const keep = toks.filter((w) => {
      const wl = w.toLowerCase()
      const isNoise = packDropSet.has(wl) || (gDrop && gDrop.has(wl))
      if (!isNoise) return true
      return evidence.includes(wl)
    })
    const nextKeywords = keep.join(' ')
    denoised[i] = nextKeywords
    if (keep.length !== toks.length) {
      updates.push({ path: row.path, keywords: nextKeywords })
    }
  }

  return {
    droppedPack,
    droppedByTag,
    changedRows: updates.length,
    updates,
    denoised,
  }
}

/** 升级 SQLite index.db 至 Schema v2（非破坏性增加 use_when / ocr_text / phash 及 meme_embeddings 表）。 */
export function ensureSchemaV2(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(memes)').all().map((c) => String(c.name)))
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!cols.has('use_when')) {
      db.exec("ALTER TABLE memes ADD COLUMN use_when TEXT NOT NULL DEFAULT ''")
    }
    if (!cols.has('ocr_text')) {
      db.exec("ALTER TABLE memes ADD COLUMN ocr_text TEXT NOT NULL DEFAULT ''")
    }
    if (!cols.has('phash')) {
      db.exec("ALTER TABLE memes ADD COLUMN phash TEXT NOT NULL DEFAULT ''")
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS meme_embeddings (
        path TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at REAL
      )
    `)
    db.exec('PRAGMA user_version = 2')
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  }
}

/** 对工作副本 index.db 执行全库 + 同 tag 模板关键词去噪。 */
export function denoiseDatabase(dbPath) {
  const db = new DatabaseSync(dbPath)
  try {
    const rows = db.prepare(
      "SELECT path, tag, file_name, COALESCE(caption, '') AS caption, COALESCE(keywords, '') AS keywords FROM memes ORDER BY path"
    ).all()
    const result = analyzePackBoilerplate(rows)
    if (result.updates.length > 0) {
      const stmt = db.prepare('UPDATE memes SET keywords = ? WHERE path = ?')
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const item of result.updates) {
          stmt.run(item.keywords, item.path)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    }
    return {
      droppedPack: result.droppedPack,
      droppedByTag: result.droppedByTag,
      changedRows: result.changedRows,
    }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/** 读取 stickers.json 并向工作副本 index.db 写入 v2 字段 use_when / ocr_text。 */
export function enrichDatabaseFromStickers(dbPath, packId, stickersPath) {
  const raw = JSON.parse(readFileSync(stickersPath, 'utf8'))
  const stickers = Array.isArray(raw && raw.stickers) ? raw.stickers : []
  const packIdLower = String(packId || '').trim().toLowerCase()

  const byPath = new Map()
  const byId = new Map()
  const byTagFile = new Map()
  for (const s of stickers) {
    if (!s || typeof s !== 'object') continue
    if (String(s.pack || '').trim().toLowerCase() !== packIdLower) continue
    const normPath = String(s.path || '').replaceAll('\\', '/')
    if (normPath) byPath.set(normPath, s)
    if (s.id) byId.set(String(s.id).replaceAll('\\', '/'), s)
    const fileName = normPath ? normPath.split('/').pop() : String(s.file || '')
    if (s.tag && fileName) {
      byTagFile.set(`${String(s.tag).trim().toLowerCase()}/${fileName.toLowerCase()}`, s)
    }
  }

  const db = new DatabaseSync(dbPath)
  try {
    ensureSchemaV2(db)
    const rows = db.prepare('SELECT path, tag, file_name FROM memes ORDER BY path').all()
    const updateStmt = db.prepare('UPDATE memes SET use_when = ?, ocr_text = ? WHERE path = ?')
    let matched = 0
    let withUseWhen = 0
    let withOcrText = 0

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const normPath = String(row.path || '').replaceAll('\\', '/')
        const fileName = String(row.file_name || normPath.split('/').pop() || '')
        const entry =
          byPath.get(normPath) ||
          byId.get(`${packId}/${normPath}`) ||
          byTagFile.get(`${String(row.tag || '').trim().toLowerCase()}/${fileName.toLowerCase()}`)
        if (!entry) continue
        matched++
        const useWhen = Array.isArray(entry.useWhen)
          ? entry.useWhen.map((x) => String(x || '').trim()).filter(Boolean).join(' ')
          : String(entry.useWhen || '').trim()
        const ocrText = String(entry.text || '').trim()
        if (useWhen) withUseWhen++
        if (ocrText) withOcrText++
        updateStmt.run(useWhen, ocrText, row.path)
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }

    return {
      schemaVersion: 2,
      matched,
      withUseWhen,
      withOcrText,
      total: rows.length,
      source: relative(process.cwd(), stickersPath).replaceAll('\\', '/'),
    }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/** 审计图库目录质量（只读，不修改原文件、不打包）。 */
export function lintPack(packRoot) {
  const indexPath = join(packRoot, 'index.db')
  const manifestPath = join(packRoot, 'manifest.json')
  if (!existsSync(indexPath)) throw new Error(`找不到 ${indexPath}`)
  if (!existsSync(manifestPath)) throw new Error(`找不到 ${manifestPath}`)

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const id = manifest.id || basename(packRoot)
  const name = manifest.name || basename(packRoot)
  const version = manifest.version || ''

  const db = new DatabaseSync(indexPath, { readOnly: true })
  let rows
  let schemaVersion = 0
  try {
    const uv = db.prepare('PRAGMA user_version').get()
    schemaVersion = Number(uv && uv.user_version) || 0
    rows = db.prepare(
      "SELECT path, tag, file_name, COALESCE(caption, '') AS caption, COALESCE(keywords, '') AS keywords FROM memes ORDER BY path"
    ).all()
  } finally {
    try { db.close() } catch { /* ignore */ }
  }

  const warnings = []
  if (!manifest.id) warnings.push({ code: 'manifest_missing_id', message: 'manifest.json 缺少 id 字段' })
  if (!manifest.name) warnings.push({ code: 'manifest_missing_name', message: 'manifest.json 缺少 name 字段' })
  if (!manifest.version) warnings.push({ code: 'manifest_missing_version', message: 'manifest.json 缺少 version 字段' })

  const emptyCaptions = []
  const shortCaptions = []
  const missingFiles = []
  const invalidPaths = []
  const oversizedFiles = []
  const hashMap = new Map()
  let totalImageBytes = 0

  for (const row of rows) {
    const cap = String(row.caption || '').trim()
    if (!cap) emptyCaptions.push(row.path)
    else if (cap.length <= SHORT_CAPTION_MAX_LEN) shortCaptions.push({ path: row.path, caption: cap })

    let entry
    try {
      entry = safeEntry(packRoot, row.path)
    } catch (err) {
      invalidPaths.push({ path: row.path, error: err.message })
      continue
    }

    if (!existsSync(entry.fullPath)) {
      missingFiles.push(entry.name)
      continue
    }

    const st = statSync(entry.fullPath)
    totalImageBytes += st.size
    if (st.size > MAX_RECOMMENDED_FILE_BYTES) {
      oversizedFiles.push({ path: entry.name, bytes: st.size, mb: Number((st.size / (1024 * 1024)).toFixed(2)) })
    }

    const sha256 = createHash('sha256').update(readFileSync(entry.fullPath)).digest('hex')
    let bucket = hashMap.get(sha256)
    if (!bucket) {
      bucket = []
      hashMap.set(sha256, bucket)
    }
    bucket.push(entry.name)
  }

  const duplicateSha256 = []
  for (const [sha256, paths] of hashMap) {
    if (paths.length > 1) duplicateSha256.push({ sha256, paths })
  }

  const boilerplate = analyzePackBoilerplate(rows)
  const boilerplateRatio = rows.length > 0 ? Number((boilerplate.changedRows / rows.length).toFixed(4)) : 0

  if (emptyCaptions.length > 0) {
    warnings.push({
      code: 'empty_captions',
      count: emptyCaptions.length,
      message: `${emptyCaptions.length} 条记录缺少 caption`,
      samples: emptyCaptions.slice(0, 10),
    })
  }
  if (shortCaptions.length > 0) {
    warnings.push({
      code: 'short_captions',
      count: shortCaptions.length,
      message: `${shortCaptions.length} 条记录 caption 过短 (<= ${SHORT_CAPTION_MAX_LEN} 字)`,
      samples: shortCaptions.slice(0, 10),
    })
  }
  if (invalidPaths.length > 0) {
    warnings.push({
      code: 'invalid_paths',
      count: invalidPaths.length,
      message: `${invalidPaths.length} 条索引路径非法或越界`,
      samples: invalidPaths.slice(0, 10),
    })
  }
  if (missingFiles.length > 0) {
    warnings.push({
      code: 'missing_files',
      count: missingFiles.length,
      message: `${missingFiles.length} 条索引指向的图片文件不存在`,
      samples: missingFiles.slice(0, 10),
    })
  }
  if (duplicateSha256.length > 0) {
    warnings.push({
      code: 'duplicate_file_sha256',
      count: duplicateSha256.length,
      message: `发现 ${duplicateSha256.length} 组 SHA-256 完全相同的重复图片`,
      samples: duplicateSha256.slice(0, 10),
    })
  }
  if (oversizedFiles.length > 0) {
    warnings.push({
      code: 'oversized_files',
      count: oversizedFiles.length,
      message: `${oversizedFiles.length} 个文件超过 8MB 建议上限`,
      samples: oversizedFiles.slice(0, 10),
    })
  }
  if (boilerplate.changedRows > 0) {
    warnings.push({
      code: 'boilerplate_keywords',
      count: boilerplate.changedRows,
      ratio: boilerplateRatio,
      message: `${boilerplate.changedRows}/${rows.length} (${(boilerplateRatio * 100).toFixed(1)}%) 条记录包含高频模板关键词噪音，可用 --denoise 清洗`,
      droppedPack: boilerplate.droppedPack,
      droppedByTag: boilerplate.droppedByTag,
    })
  }

  return {
    mode: 'lint',
    id,
    name,
    version,
    schemaVersion,
    memes: rows.length,
    totalImageBytes,
    warningsCount: warnings.length,
    warnings,
    stats: {
      emptyCaptions: emptyCaptions.length,
      shortCaptions: shortCaptions.length,
      invalidPaths: invalidPaths.length,
      missingFiles: missingFiles.length,
      duplicateSha256Groups: duplicateSha256.length,
      oversizedFiles: oversizedFiles.length,
      boilerplateChangedRows: boilerplate.changedRows,
      boilerplateRatio,
      droppedPack: boilerplate.droppedPack,
      droppedByTag: boilerplate.droppedByTag,
    },
  }
}

export function parseCliArgs(argv) {
  const positional = []
  const opts = {
    denoise: false,
    inPlace: false,
    stickersPath: null,
    lint: false,
    help: false,
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const defaultStickers = resolve(scriptDir, '..', 'stickers.json')

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--denoise') {
      opts.denoise = true
    } else if (arg === '--in-place') {
      opts.inPlace = true
    } else if (arg === '--lint') {
      opts.lint = true
    } else if (arg === '--stickers') {
      const next = argv[++i]
      if (!next || next.startsWith('--')) {
        throw new Error('--stickers 需要指定 stickers.json 路径')
      }
      opts.stickersPath = resolve(next)
    } else if (arg.startsWith('--stickers=')) {
      const val = arg.slice('--stickers='.length)
      if (!val) throw new Error('--stickers 需要指定 stickers.json 路径')
      opts.stickersPath = resolve(val)
    } else if (arg === '--enrich') {
      const next = argv[i + 1]
      if (next && !next.startsWith('--') && next.toLowerCase().endsWith('.json')) {
        opts.stickersPath = resolve(argv[++i])
      } else {
        opts.stickersPath = existsSync(defaultStickers) ? defaultStickers : resolve('stickers.json')
      }
    } else if (arg.startsWith('--enrich=')) {
      const val = arg.slice('--enrich='.length)
      if (!val) throw new Error('--enrich= 需要指定 stickers.json 路径')
      opts.stickersPath = resolve(val)
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`)
    } else {
      positional.push(arg)
    }
  }

  return {
    sourceArgument: positional[0] || null,
    outputArgument: positional[1] || null,
    opts,
  }
}

function printUsage(stream = console.error) {
  stream(
    '用法：node scripts/build-pack.mjs <图库目录> <输出.zip> [--denoise] [--stickers <stickers.json> | --enrich] [--in-place]\n' +
    '      node scripts/build-pack.mjs <图库目录> --lint'
  )
}

export function buildPack(sourceArgument, outputArgument, opts = {}) {
  const packRoot = resolve(sourceArgument)
  const indexPath = join(packRoot, 'index.db')
  const manifestPath = join(packRoot, 'manifest.json')
  if (!existsSync(indexPath)) throw new Error(`找不到 ${indexPath}`)
  if (!existsSync(manifestPath)) throw new Error(`找不到 ${manifestPath}`)

  if (opts.lint) {
    return lintPack(packRoot)
  }

  const outputPath = resolve(outputArgument)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const packId = manifest.id || basename(packRoot)

  const needModifyDb = Boolean(opts.denoise || opts.stickersPath)
  let tempDir = null
  let workingIndexPath = indexPath
  let denoiseSummary = null
  let enrichSummary = null

  try {
    if (needModifyDb) {
      if (opts.stickersPath && !existsSync(opts.stickersPath)) {
        throw new Error(`找不到 stickers 文件：${opts.stickersPath}`)
      }
      tempDir = mkdtempSync(join(tmpdir(), 'dsh-build-pack-'))
      workingIndexPath = join(tempDir, 'index.db')
      copyFileSync(indexPath, workingIndexPath)

      if (opts.denoise) {
        denoiseSummary = denoiseDatabase(workingIndexPath)
      }
      if (opts.stickersPath) {
        enrichSummary = enrichDatabaseFromStickers(workingIndexPath, packId, opts.stickersPath)
      }
      if (opts.inPlace) {
        copyFileSync(workingIndexPath, indexPath)
      }
    }

    const database = new DatabaseSync(workingIndexPath, { readOnly: true })
    let rows
    try {
      rows = database.prepare('SELECT path FROM memes ORDER BY path').all()
    } finally {
      try { database.close() } catch { /* ignore */ }
    }

    const files = [
      { name: 'index.db', data: readFileSync(workingIndexPath) },
      { name: 'manifest.json', data: readFileSync(manifestPath) },
    ]
    const seen = new Set(files.map((file) => file.name))
    for (const row of rows) {
      const entry = safeEntry(packRoot, row.path)
      if (seen.has(entry.name)) continue
      if (!existsSync(entry.fullPath)) throw new Error(`索引图片不存在：${entry.name}`)
      seen.add(entry.name)
      files.push({ name: entry.name, data: readFileSync(entry.fullPath) })
    }

    const zip = zipStore(files)
    mkdirSync(dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, zip)

    const summary = {
      id: packId,
      name: manifest.name || basename(packRoot),
      version: manifest.version || '',
      memes: rows.length,
      files: files.length,
      bytes: zip.length,
      sha256: createHash('sha256').update(zip).digest('hex'),
      output: relative(process.cwd(), outputPath).replaceAll('\\', '/'),
    }
    if (denoiseSummary) summary.denoise = denoiseSummary
    if (enrichSummary) summary.enrich = enrichSummary
    if (needModifyDb && opts.inPlace) summary.inPlace = true
    return summary
  } finally {
    if (tempDir) {
      try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

function isMainModule() {
  if (!process.argv[1]) return false
  const self = resolve(fileURLToPath(import.meta.url))
  const entry = resolve(process.argv[1])
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry
}

if (isMainModule()) {
  let parsed
  try {
    parsed = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    printUsage(console.error)
    process.exit(2)
  }

  if (parsed.opts.help) {
    printUsage(console.log)
    process.exit(0)
  }

  if (!parsed.sourceArgument || (!parsed.opts.lint && !parsed.outputArgument)) {
    printUsage(console.error)
    process.exit(2)
  }

  const summary = buildPack(parsed.sourceArgument, parsed.outputArgument, parsed.opts)
  console.log(JSON.stringify(summary, null, 2))
}
