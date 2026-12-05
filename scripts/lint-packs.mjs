import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SHA256_RE = /^[0-9a-f]{64}$/i
const SHORT_CAPTION_MAX_LEN = 4
const OVERSIZED_PACK_WARN_BYTES = 50 * 1024 * 1024

/** 与 dsh-meme/src/server/search/mood.js 对齐的 6 大情绪桶（含 shocked）。 */
export const MOODS = Object.freeze({
  happy: ['happy', 'like', 'meow', 'givemoney', 'color'],
  angry: ['angry', 'fool', 'baka'],
  sad: ['sad', 'sigh'],
  shy: ['shy'],
  confused: ['confused', 'surprised', 'shocked', 'see'],
  daily: ['daily', 'sleep', 'morning', 'work', 'cpu', 'reply'],
})

export const KNOWN_TAGS = new Set(Object.values(MOODS).flat())

function keywordWords(input) {
  if (Array.isArray(input)) {
    return input.flatMap((item) => String(item || '').split(/[\s,，、;；/|]+/)).filter(Boolean)
  }
  return String(input || '').split(/[\s,，、;；/|]+/).filter(Boolean)
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function pct(part, total) {
  if (!total) return '0.0%'
  return `${((part / total) * 100).toFixed(1)}%`
}

function safeReadJson(filePath, label, errors) {
  if (!existsSync(filePath)) {
    errors.push({ code: 'missing_file', file: label, message: `缺少 ${label}：${filePath}` })
    return null
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (err) {
    errors.push({ code: 'invalid_json', file: label, message: `${label} JSON 解析失败：${err.message}` })
    return null
  }
}

/** 审计 catalog.json（结构错误 + 体积统计 + 超大图库告警）。 */
export function auditCatalog(catalog, errors, warnings) {
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.packs)) {
    errors.push({ code: 'invalid_catalog_schema', file: 'catalog.json', message: 'catalog.json 缺少有效的 packs 数组' })
    return {
      totalPacks: 0,
      archivePacks: 0,
      manifestPacks: 0,
      totalBytes: 0,
      totalCount: 0,
      duplicateIds: [],
      topOversizedPacks: [],
      packIds: new Set(),
      countByPack: new Map(),
    }
  }

  const seenIds = new Map()
  const duplicateIds = []
  let archivePacks = 0
  let manifestPacks = 0
  let totalBytes = 0
  let totalCount = 0
  const sizedPacks = []
  const countByPack = new Map()

  for (let i = 0; i < catalog.packs.length; i++) {
    const pack = catalog.packs[i]
    if (!pack || typeof pack !== 'object') {
      errors.push({ code: 'invalid_pack_entry', file: 'catalog.json', message: `packs[${i}] 不是有效对象` })
      continue
    }

    const id = typeof pack.id === 'string' ? pack.id.trim() : ''
    if (!id) {
      errors.push({ code: 'missing_required_field', file: 'catalog.json', message: `packs[${i}] 缺少必需字段 id` })
    } else {
      const prev = seenIds.get(id) || 0
      seenIds.set(id, prev + 1)
      if (prev === 1) {
        duplicateIds.push(id)
        errors.push({ code: 'duplicate_catalog_id', file: 'catalog.json', packId: id, message: `catalog.json 存在重复图库 ID：${id}` })
      }
    }

    const packLabel = id || `packs[${i}]`
    for (const field of ['name', 'version', 'license']) {
      if (typeof pack[field] !== 'string' || !pack[field].trim()) {
        errors.push({
          code: 'missing_required_field',
          file: 'catalog.json',
          packId: packLabel,
          field,
          message: `图库 ${packLabel} 缺少必需字段 ${field}`,
        })
      }
    }

    if (typeof pack.count !== 'number' || !Number.isInteger(pack.count) || pack.count <= 0) {
      errors.push({
        code: 'invalid_count',
        file: 'catalog.json',
        packId: packLabel,
        message: `图库 ${packLabel} 的 count 必须是正整数（当前为 ${JSON.stringify(pack.count)}）`,
      })
    } else {
      totalCount += pack.count
      if (id) countByPack.set(id, pack.count)
    }

    const hasArchive = typeof pack.archiveUrl === 'string' && pack.archiveUrl.trim().length > 0
    const hasManifest = typeof pack.manifestUrl === 'string' && pack.manifestUrl.trim().length > 0
    if (!hasArchive && !hasManifest) {
      errors.push({
        code: 'missing_source_url',
        file: 'catalog.json',
        packId: packLabel,
        message: `图库 ${packLabel} 必须提供 archiveUrl 或 manifestUrl`,
      })
    }

    if (hasArchive) {
      archivePacks++
      if (typeof pack.sha256 !== 'string' || !SHA256_RE.test(pack.sha256.trim())) {
        errors.push({
          code: 'invalid_sha256',
          file: 'catalog.json',
          packId: packLabel,
          message: `归档图库 ${packLabel} 缺少或包含非法 64 位十六进制 sha256`,
        })
      }
      if (typeof pack.bytes !== 'number' || !Number.isFinite(pack.bytes) || pack.bytes <= 0) {
        warnings.push({
          code: 'missing_or_invalid_bytes',
          file: 'catalog.json',
          packId: packLabel,
          message: `归档图库 ${packLabel} 缺少有效的 bytes 字段`,
        })
      } else {
        totalBytes += pack.bytes
        sizedPacks.push({ id: packLabel, name: pack.name || packLabel, bytes: pack.bytes, count: pack.count || 0 })
        if (pack.bytes > OVERSIZED_PACK_WARN_BYTES) {
          warnings.push({
            code: 'oversized_pack',
            file: 'catalog.json',
            packId: packLabel,
            bytes: pack.bytes,
            message: `图库 ${packLabel} 体积较大：${formatMB(pack.bytes)} (${pack.count || 0} 张)`,
          })
        }
      }
    } else if (hasManifest) {
      manifestPacks++
    }

    if (!pack.description || !String(pack.description).trim()) {
      warnings.push({ code: 'missing_description', file: 'catalog.json', packId: packLabel, message: `图库 ${packLabel} 缺少 description` })
    }
    if (!pack.preview || !String(pack.preview).trim()) {
      warnings.push({ code: 'missing_preview', file: 'catalog.json', packId: packLabel, message: `图库 ${packLabel} 缺少 preview` })
    }
  }

  sizedPacks.sort((a, b) => b.bytes - a.bytes)
  const topOversizedPacks = sizedPacks.slice(0, 5).map((p) => ({
    id: p.id,
    name: p.name,
    bytes: p.bytes,
    mb: Number((p.bytes / (1024 * 1024)).toFixed(2)),
    count: p.count,
    avgKB: p.count > 0 ? Number((p.bytes / p.count / 1024).toFixed(1)) : 0,
  }))

  return {
    totalPacks: catalog.packs.length,
    archivePacks,
    manifestPacks,
    totalBytes,
    totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    totalCount,
    duplicateIds,
    topOversizedPacks,
    packIds: new Set(seenIds.keys()),
    countByPack,
  }
}

/** 审计 stickers.json（模板噪音、短/空 caption、跨包 caption 碰撞、useWhen/text 覆盖率、孤立 tag）。 */
export function auditStickers(stickersData, errors, warnings, { intraThreshold = 0.7, minGroupRows = 5 } = {}) {
  if (!stickersData || typeof stickersData !== 'object' || !Array.isArray(stickersData.stickers)) {
    errors.push({ code: 'invalid_stickers_schema', file: 'stickers.json', message: 'stickers.json 缺少有效的 stickers 数组' })
    return {
      totalPacks: 0,
      totalStickers: 0,
      boilerplate: { pollutedGroups: 0, affectedStickers: 0, affectedRatio: 0, topGroups: [] },
      captions: { emptyCount: 0, shortCount: 0, emptySamples: [], shortSamples: [] },
      crossPackCaptionCollisions: { collisionGroups: 0, totalStickersInvolved: 0, samples: [] },
      coverage: { useWhenCount: 0, useWhenRate: 0, textCount: 0, textRate: 0 },
      orphanTags: {},
      countByPack: new Map(),
      packIds: new Set(),
    }
  }

  const list = stickersData.stickers
  const totalStickers = list.length
  const packIds = new Set(Object.keys(stickersData.packs || {}))
  const countByPack = new Map()

  const emptySamples = []
  let emptyCount = 0
  const shortSamples = []
  let shortCount = 0
  let useWhenCount = 0
  let textCount = 0

  const orphanTags = new Map() // tag -> { count, packs: Set }
  const captionToPacks = new Map() // normCaption -> Map<pack, count>
  const groups = new Map() // pack|tag -> indices
  const wordsByRow = new Array(totalStickers)

  for (let i = 0; i < totalStickers; i++) {
    const s = list[i] || {}
    const pack = String(s.pack || '').trim()
    if (pack) {
      packIds.add(pack)
      countByPack.set(pack, (countByPack.get(pack) || 0) + 1)
    }

    const tag = String(s.tag || '').trim().toLowerCase()
    if (!tag || !KNOWN_TAGS.has(tag)) {
      const label = tag || '(empty)'
      let entry = orphanTags.get(label)
      if (!entry) {
        entry = { count: 0, packs: new Set() }
        orphanTags.set(label, entry)
      }
      entry.count++
      if (pack) entry.packs.add(pack)
    }

    const cap = String(s.caption || '').trim()
    if (!cap) {
      emptyCount++
      if (emptySamples.length < 10) emptySamples.push({ id: s.id || s.path, pack })
    } else {
      if (cap.length <= SHORT_CAPTION_MAX_LEN) {
        shortCount++
        if (shortSamples.length < 10) shortSamples.push({ id: s.id || s.path, pack, caption: cap })
      }
      const normCap = cap.toLowerCase()
      let byPack = captionToPacks.get(normCap)
      if (!byPack) {
        byPack = new Map()
        captionToPacks.set(normCap, byPack)
      }
      byPack.set(pack, (byPack.get(pack) || 0) + 1)
    }

    const hasUseWhen = Array.isArray(s.useWhen)
      ? s.useWhen.some((x) => String(x || '').trim().length > 0)
      : String(s.useWhen || '').trim().length > 0
    if (hasUseWhen) useWhenCount++

    if (typeof s.text === 'string' && s.text.trim().length > 0) textCount++

    wordsByRow[i] = keywordWords(s.keywords)
    const groupKey = `${pack.toLowerCase()}|${tag}`
    let bucket = groups.get(groupKey)
    if (!bucket) {
      bucket = []
      groups.set(groupKey, bucket)
    }
    bucket.push(i)
  }

  // Intra-(pack, tag) boilerplate analysis (>=70%, group >=5)
  const pollutedGroupDetails = []
  let affectedStickers = 0
  for (const [groupKey, indices] of groups) {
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
    if (drops.length === 0) continue
    drops.sort()
    const dropSet = new Set(drops)
    let groupAffected = 0
    for (const idx of indices) {
      const s = list[idx] || {}
      const fileName = String(s.path || '').split('/').pop() || String(s.file || '')
      const evidence = (String(s.caption || '') + ' ' + fileName).toLowerCase()
      const hasNoise = wordsByRow[idx].some((w) => {
        const wl = w.toLowerCase()
        return dropSet.has(wl) && !evidence.includes(wl)
      })
      if (hasNoise) groupAffected++
    }
    affectedStickers += groupAffected
    const [pack, tag] = groupKey.split('|')
    pollutedGroupDetails.push({
      pack,
      tag,
      groupSize: indices.length,
      boilerplateWordCount: drops.length,
      boilerplateWords: drops,
      affectedRows: groupAffected,
    })
  }

  pollutedGroupDetails.sort((a, b) => (b.affectedRows * b.boilerplateWordCount) - (a.affectedRows * a.boilerplateWordCount))

  // Cross-pack caption collisions
  const collisions = []
  let collisionStickers = 0
  for (const [caption, byPack] of captionToPacks) {
    if (byPack.size < 2) continue
    const totalInGroup = [...byPack.values()].reduce((sum, n) => sum + n, 0)
    collisionStickers += totalInGroup
    collisions.push({
      caption,
      packCount: byPack.size,
      stickerCount: totalInGroup,
      packs: [...byPack.keys()].sort(),
    })
  }
  collisions.sort((a, b) => b.packCount - a.packCount || b.stickerCount - a.stickerCount)

  // Orphan tags report
  const orphanTagsObj = {}
  for (const [tag, info] of orphanTags) {
    orphanTagsObj[tag] = { count: info.count, packs: [...info.packs].sort() }
  }

  if (pollutedGroupDetails.length > 0) {
    warnings.push({
      code: 'intra_tag_boilerplate',
      file: 'stickers.json',
      groups: pollutedGroupDetails.length,
      affectedStickers,
      message: `发现 ${pollutedGroupDetails.length} 个 (pack, tag) 分组存在 >=70% 模板关键词污染（波及 ${affectedStickers}/${totalStickers} 条）`,
    })
  }
  if (emptyCount > 0) {
    warnings.push({
      code: 'empty_captions',
      file: 'stickers.json',
      count: emptyCount,
      message: `${emptyCount} 条贴纸缺少 caption`,
    })
  }
  if (shortCount > 0) {
    warnings.push({
      code: 'short_captions',
      file: 'stickers.json',
      count: shortCount,
      message: `${shortCount} 条贴纸 caption 过短 (<= ${SHORT_CAPTION_MAX_LEN} 字)`,
    })
  }
  if (collisions.length > 0) {
    warnings.push({
      code: 'cross_pack_caption_collisions',
      file: 'stickers.json',
      groups: collisions.length,
      stickers: collisionStickers,
      message: `发现 ${collisions.length} 组跨图库 caption 完全重复（涉及 ${collisionStickers} 条贴纸）`,
    })
  }
  if (orphanTags.size > 0) {
    warnings.push({
      code: 'orphan_tags',
      file: 'stickers.json',
      tags: Object.keys(orphanTagsObj),
      message: `发现 ${orphanTags.size} 个不在 6 大 MOODS + shocked 内的孤立 tag：${Object.keys(orphanTagsObj).join(', ')}`,
    })
  }

  return {
    totalPacks: packIds.size,
    totalStickers,
    boilerplate: {
      pollutedGroups: pollutedGroupDetails.length,
      affectedStickers,
      affectedRatio: totalStickers > 0 ? Number((affectedStickers / totalStickers).toFixed(4)) : 0,
      topGroups: pollutedGroupDetails.slice(0, 10),
    },
    captions: {
      emptyCount,
      shortCount,
      emptySamples,
      shortSamples,
    },
    crossPackCaptionCollisions: {
      collisionGroups: collisions.length,
      totalStickersInvolved: collisionStickers,
      samples: collisions.slice(0, 10),
    },
    coverage: {
      useWhenCount,
      useWhenRate: totalStickers > 0 ? Number((useWhenCount / totalStickers).toFixed(4)) : 0,
      textCount,
      textRate: totalStickers > 0 ? Number((textCount / totalStickers).toFixed(4)) : 0,
    },
    orphanTags: orphanTagsObj,
    countByPack,
    packIds,
  }
}

/** 运行完整的 dsh-meme-packs 仓库质量审计。 */
export function runLintPacks(rootDir) {
  const root = resolve(rootDir)
  const errors = []
  const warnings = []

  const catalogData = safeReadJson(join(root, 'catalog.json'), 'catalog.json', errors)
  const stickersData = safeReadJson(join(root, 'stickers.json'), 'stickers.json', errors)

  const catalogAudit = catalogData ? auditCatalog(catalogData, errors, warnings) : null
  const stickersAudit = stickersData ? auditStickers(stickersData, errors, warnings) : null

  // 交叉校验 catalog.json 与 stickers.json 的图库集合与条数
  const crossCheck = { missingInStickers: [], missingInCatalog: [], countMismatches: [] }
  if (catalogAudit && stickersAudit) {
    for (const id of catalogAudit.packIds) {
      if (!stickersAudit.packIds.has(id)) {
        crossCheck.missingInStickers.push(id)
        warnings.push({ code: 'pack_missing_in_stickers', packId: id, message: `图库 ${id} 存在于 catalog.json 但未出现在 stickers.json` })
      } else {
        const catCount = catalogAudit.countByPack.get(id)
        const stCount = stickersAudit.countByPack.get(id) || 0
        if (typeof catCount === 'number' && catCount !== stCount) {
          crossCheck.countMismatches.push({ id, catalogCount: catCount, stickersCount: stCount })
          warnings.push({
            code: 'pack_count_mismatch',
            packId: id,
            message: `图库 ${id} 条数不一致：catalog.json=${catCount} vs stickers.json=${stCount}`,
          })
        }
      }
    }
    for (const id of stickersAudit.packIds) {
      if (!catalogAudit.packIds.has(id)) {
        crossCheck.missingInCatalog.push(id)
        warnings.push({ code: 'pack_missing_in_catalog', packId: id, message: `图库 ${id} 存在于 stickers.json 但未在 catalog.json 注册` })
      }
    }
  }

  return {
    root,
    ok: errors.length === 0,
    errorsCount: errors.length,
    warningsCount: warnings.length,
    catalog: catalogAudit ? {
      totalPacks: catalogAudit.totalPacks,
      archivePacks: catalogAudit.archivePacks,
      manifestPacks: catalogAudit.manifestPacks,
      totalBytes: catalogAudit.totalBytes,
      totalMB: catalogAudit.totalMB,
      totalCount: catalogAudit.totalCount,
      duplicateIds: catalogAudit.duplicateIds,
      topOversizedPacks: catalogAudit.topOversizedPacks,
    } : null,
    stickers: stickersAudit ? {
      totalPacks: stickersAudit.totalPacks,
      totalStickers: stickersAudit.totalStickers,
      boilerplate: stickersAudit.boilerplate,
      captions: stickersAudit.captions,
      crossPackCaptionCollisions: stickersAudit.crossPackCaptionCollisions,
      coverage: stickersAudit.coverage,
      orphanTags: stickersAudit.orphanTags,
    } : null,
    crossCheck,
    errors,
    warnings,
  }
}

export function formatTextReport(report) {
  const lines = []
  lines.push('========================================================================')
  lines.push('dsh-meme-packs Audit Report')
  lines.push('========================================================================')

  if (report.catalog) {
    const c = report.catalog
    lines.push('\n[1] Catalog Audit (catalog.json)')
    lines.push(`  Packs         : ${c.totalPacks} (${c.archivePacks} archive, ${c.manifestPacks} manifest)`)
    lines.push(`  Declared Memes: ${c.totalCount}`)
    lines.push(`  Total Size    : ${formatMB(c.totalBytes)} (${c.totalBytes.toLocaleString('en-US')} bytes)`)
    lines.push(`  Duplicate IDs : ${c.duplicateIds.length}`)
    if (c.topOversizedPacks.length > 0) {
      lines.push('  Top Oversized Packs:')
      for (const p of c.topOversizedPacks) {
        lines.push(`    - ${p.id} (${p.name}): ${p.mb.toFixed(2)} MB | ${p.count} memes | avg ${p.avgKB} KB/meme`)
      }
    }
  }

  if (report.stickers) {
    const s = report.stickers
    lines.push('\n[2] Stickers Audit (stickers.json)')
    lines.push(`  Packs / Memes : ${s.totalPacks} packs / ${s.totalStickers} stickers`)
    lines.push(`  useWhen Cov.  : ${s.coverage.useWhenCount}/${s.totalStickers} (${pct(s.coverage.useWhenCount, s.totalStickers)})`)
    lines.push(`  OCR text Cov. : ${s.coverage.textCount}/${s.totalStickers} (${pct(s.coverage.textCount, s.totalStickers)})`)
    lines.push(`  Captions      : ${s.captions.emptyCount} empty, ${s.captions.shortCount} short (<= ${SHORT_CAPTION_MAX_LEN} chars)`)
    if (s.captions.shortSamples.length > 0) {
      lines.push(`    Short samples: ${s.captions.shortSamples.slice(0, 5).map((x) => `${x.pack}:"${x.caption}"`).join(', ')}`)
    }
    lines.push(`  Cross-Pack Caption Collisions: ${s.crossPackCaptionCollisions.collisionGroups} groups (${s.crossPackCaptionCollisions.totalStickersInvolved} stickers)`)
    for (const col of s.crossPackCaptionCollisions.samples.slice(0, 5)) {
      lines.push(`    - "${col.caption}" (${col.packCount} packs: ${col.packs.join(', ')})`)
    }
    lines.push(`  Intra-(pack, tag) Boilerplate (>=70%, group >=5): ${s.boilerplate.pollutedGroups} groups, ${s.boilerplate.affectedStickers}/${s.totalStickers} (${pct(s.boilerplate.affectedStickers, s.totalStickers)}) stickers affected`)
    for (const g of s.boilerplate.topGroups.slice(0, 6)) {
      lines.push(`    - ${g.pack} | ${g.tag} (${g.affectedRows}/${g.groupSize} rows, ${g.boilerplateWordCount} words): ${g.boilerplateWords.join(' ')}`)
    }
    const orphanKeys = Object.keys(s.orphanTags)
    lines.push(`  Orphan Tags (outside 6 MOODS + shocked): ${orphanKeys.length}${orphanKeys.length ? ' -> ' + orphanKeys.join(', ') : ' (none)'}`)
  }

  lines.push('\n[3] Summary')
  lines.push(`  Structural Errors : ${report.errorsCount}`)
  lines.push(`  Quality Warnings  : ${report.warningsCount}`)
  if (report.errors.length > 0) {
    lines.push('  Errors:')
    for (const e of report.errors) lines.push(`    [ERROR] (${e.code}) ${e.message}`)
  }
  if (report.warnings.length > 0) {
    lines.push('  Warnings:')
    for (const w of report.warnings) lines.push(`    [WARN]  (${w.code}) ${w.message}`)
  }
  return lines.join('\n')
}

function parseCliArgs(argv) {
  const defaultRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const opts = { json: false, strict: false, root: defaultRoot, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') opts.json = true
    else if (arg === '--strict') opts.strict = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--root') {
      const next = argv[++i]
      if (!next || next.startsWith('--')) throw new Error('--root 需要指定目录路径')
      opts.root = resolve(next)
    } else if (arg.startsWith('--root=')) {
      opts.root = resolve(arg.slice('--root='.length))
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return opts
}

function isMainModule() {
  if (!process.argv[1]) return false
  const self = resolve(fileURLToPath(import.meta.url))
  const entry = resolve(process.argv[1])
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry
}

if (isMainModule()) {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err.message)
    console.error('用法：node scripts/lint-packs.mjs [--json] [--strict] [--root <dir>]')
    process.exit(2)
  }

  if (opts.help) {
    console.log('用法：node scripts/lint-packs.mjs [--json] [--strict] [--root <dir>]')
    process.exit(0)
  }

  const report = runLintPacks(opts.root)
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatTextReport(report))
  }

  if (opts.strict && report.errorsCount > 0) {
    process.exit(1)
  }
}
