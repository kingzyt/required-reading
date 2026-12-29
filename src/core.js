/**
 * Pure helpers for the required-reading gate: configuration, file inspection,
 * status evaluation, the durable receipt fold, and reading messages.
 *
 * This module imports only Node built-ins, so the local bundle has no package
 * resolution dependency on the DSH installation.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

export const SOURCE_KIND = 'required-reading'
/**
 * Session-projection key. Bump PROJECTION_VERSION whenever the state shape or
 * receipt-folding semantics change: DSH may otherwise reuse a persisted
 * checkpoint produced by the older rules instead of refolding from the log.
 * Version 2 invalidates version-1 checkpoints from before exact surface-range
 * handling and the rule that unrelated tool-result pruning keeps receipts.
 */
export const PROJECTION_KEY = 'requiredReadingGate'
export const PROJECTION_VERSION = 2
export const ERROR_CODE = 'ERR_REQUIRED_READING_PENDING'
export const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024
export const MAX_TOTAL_BYTES = 4 * 1024 * 1024

const SHA256 = /^[a-f0-9]{64}$/
const COMPACTION_TYPES = new Set([
  'compaction/start',
  'compaction/summary',
  'compaction/end',
])

/** Paths are compared case-insensitively only on Windows. */
const CASE_INSENSITIVE = process.platform === 'win32'

/**
 * Turn a configured option object into the complete runtime shape.
 * Malformed elements are ignored here; explicit user edits are validated first.
 * @param {unknown} raw
 */
export function normalizeOptions(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const lists = normalizeSessionList(source)
  const size = source.maxTotalBytes
  const maxTotalBytes = Number.isSafeInteger(size) && size > 0 && size <= MAX_TOTAL_BYTES
    ? size
    : DEFAULT_MAX_TOTAL_BYTES
  return { ...lists, maxTotalBytes }
}

/** Normalize one Session's private user list, agent additions, and disabled markers. */
export function normalizeSessionList(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const documents = []
  for (const value of Array.isArray(source.documents) ? source.documents : []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || trimmed.includes('\0')) continue
    documents.push(trimmed)
  }
  const agentDocuments = normalizeAgentDocuments(source.agentDocuments)
  const disabledDocuments = normalizeDisabledDocuments(source.disabledDocuments)
  const subagentDocuments = normalizeSubagentDocuments(source.subagentDocuments)
  return {
    documents: uniqueStrings(documents),
    agentDocuments,
    disabledDocuments,
    subagentDocuments,
  }
}

/**
 * Agent additions are absolute document paths owned separately from the
 * user-written list. Relative entries are ignored because their project scope
 * would be ambiguous when several roots are configured.
 */
export function normalizeAgentDocuments(raw) {
  const out = []
  for (const value of Array.isArray(raw) ? raw : []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) continue
    out.push(path.resolve(trimmed))
  }
  return uniqueStrings(out)
}

/** Disabled-required markers are canonical absolute path keys, kept apart from the lists. */
export function normalizeDisabledDocuments(raw) {
  const out = []
  for (const value of Array.isArray(raw) ? raw : []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || !path.isAbsolute(trimmed)) continue
    out.push(pathKeyOf(path.resolve(trimmed)))
  }
  return uniqueStrings(out)
}

/** Canonical absolute-path keys of this Session's documents shared with all its descendants. */
export function normalizeSubagentDocuments(raw) {
  const out = []
  for (const value of Array.isArray(raw) ? raw : []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || !path.isAbsolute(trimmed)) continue
    out.push(pathKeyOf(path.resolve(trimmed)))
  }
  return uniqueStrings(out)
}

/** Case-folded canonical key used for receipts and configured-path deduplication. */
export function pathKeyOf(value) {
  const resolved = path.resolve(value)
  return CASE_INSENSITIVE ? resolved.toLowerCase() : resolved
}

function uniqueStrings(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    const normalized = value.replaceAll('/', path.sep)
    const key = CASE_INSENSITIVE ? normalized.toLowerCase() : normalized
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}

function realpathOrResolve(value) {
  try {
    return realpathSync.native(value)
  } catch {
    return path.resolve(value)
  }
}

/** Canonical case-folded key, following a symlink when the target exists. */
export function canonicalPathKey(value) {
  return pathKeyOf(realpathOrResolve(path.resolve(value)))
}

/** Return whether a candidate path is equal to or below a directory. */
export function isPathInside(root, candidate) {
  const a = path.resolve(root)
  const b = path.resolve(candidate)
  const rel = path.relative(CASE_INSENSITIVE ? a.toLowerCase() : a, CASE_INSENSITIVE ? b.toLowerCase() : b)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * Match a Session directory to the most specific candidate root.
 * Both lexical and real paths are considered so a symlinked workspace keeps
 * the same project identity as its configured root.
 * @param {string} cwd
 * @param {readonly string[]} projectRoots
 */
export function findProjectRoot(cwd, projectRoots) {
  const cwdAbs = path.resolve(cwd)
  const cwdReal = realpathOrResolve(cwdAbs)
  let best
  for (const configured of projectRoots) {
    const rootAbs = path.resolve(configured)
    const rootReal = realpathOrResolve(rootAbs)
    if (!isPathInside(rootAbs, cwdAbs) && !isPathInside(rootReal, cwdReal)) continue
    if (best === undefined || rootReal.length > best.realRoot.length) {
      best = { configuredRoot: rootAbs, realRoot: rootReal, cwd: cwdReal }
    }
  }
  return best
}

/**
 * Whether a configured document names material this plugin must never read.
 * The rules intentionally cover only obvious credential/private-key locations.
 */
export function isSensitiveDocumentPath(filePath) {
  const parts = path.resolve(filePath).split(/[\\/]+/u).filter(Boolean).map(part => part.toLowerCase())
  if (parts.includes('keys')) return true
  const base = path.basename(filePath).toLowerCase()
  if (base === '.env' || base.startsWith('.env.')) return true
  return /\.(?:pem|key|p12|pfx|jks|keystore)$/iu.test(base)
}

function failure(code, message) {
  return { ok: false, code, message }
}

/**
 * Resolve configured documents for one project root. Paths outside that root
 * and obvious credential files are represented as invalid rows, never read.
 */
function resolveEntry(configuredPath, origin, project) {
    const lexical = path.isAbsolute(configuredPath)
      ? path.resolve(configuredPath)
      : path.resolve(project.realRoot, configuredPath)
    const insideLexically = isPathInside(project.realRoot, lexical)
    const initial = {
      key: pathKeyOf(lexical),
      configuredPath,
      displayPath: lexical,
      relativePath: path.relative(project.realRoot, lexical),
      absPath: lexical,
      origin,
    }
    if (!insideLexically) {
      return { ...initial, ...failure('outside', '路径不在当前项目根目录内，不会读取。') }
    }
    if (isSensitiveDocumentPath(lexical)) {
      return { ...initial, ...failure('secret', '路径落在密钥或环境凭据位置，插件不会读取这类文件。') }
    }
    const actual = realpathOrResolve(lexical)
    const key = pathKeyOf(actual)
    if (!isPathInside(project.realRoot, actual)) {
      return { ...initial, key, displayPath: actual, ...failure('outside', '符号链接目标不在当前项目根目录内，不会读取。') }
    }
    return { ...initial, key, displayPath: actual, relativePath: path.relative(project.realRoot, actual), absPath: actual }
}

/**
 * Resolve inherited subagent documents, user documents, and agent additions
 * for one project. An inherited requirement wins a path collision so a child
 * cannot hide a common document by duplicating it locally. Entries outside
 * this Session's project root belong to other projects (or are unusable paths)
 * and are not displayed here.
 */
export function resolveDocuments(options, project) {
  const entries = []
  const seen = new Set()
  const groups = [
    { origin: 'inherited', paths: options.inheritedDocuments ?? [] },
    { origin: 'user', paths: options.documents ?? [] },
    { origin: 'agent', paths: options.agentDocuments ?? [] },
  ]
  for (const group of groups) {
    for (const configuredPath of group.paths) {
      const entry = resolveEntry(configuredPath, group.origin, project)
      if (entry.code === 'outside') continue
      if (seen.has(entry.key)) continue
      seen.add(entry.key)
      entries.push(entry)
    }
  }
  return entries
}

/**
 * Validate one agent-supplied path candidate against the current root. The
 * caller still inspects the returned entry before persisting it.
 */
export function resolveAgentCandidate(inputPath, project) {
  const trimmed = typeof inputPath === 'string' ? inputPath.trim() : ''
  if (!trimmed || trimmed.includes('\0')) {
    return { ...failure('invalid', '文档路径为空或包含非法字符。'), origin: 'agent', configuredPath: String(inputPath ?? '') }
  }
  return resolveEntry(trimmed, 'agent', project)
}

/**
 * Drop agent additions that duplicate the user's documents for the given
 * project root. Agent additions for other roots remain stored for their own
 * Sessions. Used whenever either list changes so the displayed list never
 * contains the same document twice.
 */
export function reconcileAgentDocuments(agentDocuments, options, rootReal) {
  const normalized = normalizeAgentDocuments(agentDocuments)
  const userKeys = new Set()
  for (const entry of resolveDocuments({ ...options, agentDocuments: [] }, { realRoot: rootReal })) {
    userKeys.add(entry.key)
  }
  const accepted = []
  const seen = new Set()
  for (const documentPath of normalized) {
    const canonical = realpathOrResolve(documentPath)
    const key = canonicalPathKey(canonical)
    if (seen.has(key) || userKeys.has(key)) continue
    seen.add(key)
    accepted.push(canonical)
  }
  return uniqueStrings(accepted)
}

/**
 * Read and verify one regular UTF-8 document in full. The returned text is the
 * exact decoded content whose UTF-8 bytes hash to `sha256`.
 */
export function inspectDocument(entry, maxBytes) {
  if (entry.ok === false) return entry
  let stat
  try {
    stat = statSync(entry.absPath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { ...entry, ...failure('missing', '文件不存在；修复文件后会在下一次模型请求前重新检查。') }
    }
    return { ...entry, ...failure('unreadable', `无法访问文件：${error?.code ?? String(error)}`) }
  }
  if (!stat.isFile()) {
    return { ...entry, ...failure('not-file', '这不是普通文档文件；第一版只支持必读文档文件，不支持文件夹。') }
  }
  if (stat.size > maxBytes) {
    return { ...entry, ...failure('too-large', `文件有 ${stat.size} 字节，超过单次注入上限 ${maxBytes} 字节。`) }
  }
  let buffer
  try {
    buffer = readFileSync(entry.absPath)
  } catch (error) {
    return { ...entry, ...failure('unreadable', `读取失败：${error?.code ?? String(error)}`) }
  }
  if (buffer.length > maxBytes) {
    return { ...entry, ...failure('too-large', `文件有 ${buffer.length} 字节，超过单次注入上限 ${maxBytes} 字节。`) }
  }
  const text = buffer.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(buffer)) {
    return { ...entry, ...failure('invalid-encoding', '文件不是合法的 UTF-8 文本，无法保证完整交付正文。') }
  }
  if (text.includes('\u0000')) {
    return { ...entry, ...failure('binary', '文件含有空字节，看起来是二进制文件，不能作为必读文档。') }
  }
  if (text.trim().length === 0) {
    return { ...entry, ...failure('empty', '文件没有可读正文；空内容不能算完成必读。') }
  }
  return {
    ...entry,
    ok: true,
    bytes: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    text,
  }
}

/**
 * Evaluate all configured documents for one Session.
 * @param {object} args
 * @param {ReturnType<typeof normalizeOptions>} args.options
 * @param {{kind: 'project', root: object} | {kind: string}} args.scope
 * @param {{receipts: Array<{path: string, sha256: string, bytes: number, seq: number, time: number, via: string}>} | undefined} args.projection
 * @param {boolean} args.active whether the user has switched this Session on
 */
export function evaluateSession({ options, scope, projection, active = false }) {
  const isActive = active === true && scope.kind === 'project'
  if (scope.kind !== 'project') {
    return {
      active: false,
      scopeKind: scope.kind,
      projectRoot: null,
      items: [],
      ready: true,
      blocking: false,
      missingCount: 0,
      pendingBytes: 0,
      maxTotalBytes: options.maxTotalBytes,
      overLimit: false,
      requiredCount: 0,
      disabledCount: 0,
      injectableMissing: [],
    }
  }
  const receipts = new Map((projection?.receipts ?? []).map(receipt => [receipt.path, receipt]))
  const disabledKeys = new Set(options.disabledDocuments ?? [])
  const subagentKeys = new Set(options.subagentDocuments ?? [])
  const entries = resolveDocuments(options, scope.root)
  let pendingBytes = 0
  const missingValid = []
  const items = []
  for (const entry of entries) {
    const inspected = inspectDocument(entry, options.maxTotalBytes)
    const inherited = entry.origin === 'inherited'
    // A shared child requirement is controlled by the ancestor that declared
    // it. A child's own disabled marker never hides it; the two scopes are
    // independent.
    const disabled = !inherited && disabledKeys.has(entry.key)
    const subagentRequired = inherited || subagentKeys.has(entry.key)
    if (!inspected.ok) {
      items.push({
        ...publicItem(inspected, 'unreadable'),
        status: disabled ? 'disabled' : 'unreadable',
        disabled,
        inherited,
        subagentRequired,
      })
      continue
    }
    const receipt = receipts.get(inspected.key)
    let status
    if (receipt === undefined) {
      status = 'pending'
    } else if (receipt.sha256 === inspected.sha256 && receipt.bytes === inspected.bytes) {
      status = 'read'
    } else {
      status = 'changed'
    }
    if (disabled) status = 'disabled'
    if (status !== 'read' && status !== 'disabled') {
      pendingBytes += inspected.bytes
      missingValid.push(inspected)
    }
    items.push({ ...publicItem(inspected, status, receipt), disabled, inherited, subagentRequired })
  }
  const overLimit = pendingBytes > options.maxTotalBytes
  const requiredItems = items.filter(item => !item.disabled)
  const ready = requiredItems.every(item => item.status === 'read')
  return {
    active: isActive,
    scopeKind: 'project',
    projectRoot: scope.root,
    items,
    ready,
    blocking: isActive && !ready,
    missingCount: requiredItems.filter(item => item.status !== 'read').length,
    requiredCount: requiredItems.length,
    disabledCount: items.length - requiredItems.length,
    pendingBytes,
    maxTotalBytes: options.maxTotalBytes,
    overLimit,
    injectableMissing: overLimit ? [] : missingValid,
  }
}

function publicItem(item, status, receipt) {
  const valid = item.ok !== false
  return {
    key: item.key,
    origin: item.origin ?? 'user',
    configuredPath: item.configuredPath,
    displayPath: item.displayPath,
    relativePath: item.relativePath,
    status,
    valid,
    bytes: valid ? item.bytes : undefined,
    sha256: valid ? item.sha256 : undefined,
    message: valid
      ? status === 'disabled'
        ? '该文档已禁用，不会自动要求阅读。'
        : status === 'changed'
        ? '磁盘内容已经变化，旧阅读回执失效。'
        : status === 'pending'
          ? '尚未以当前内容进入本会话上下文。'
          : '当前内容已进入本会话上下文。'
      : item.message,
    code: valid ? undefined : item.code,
    readAt: receipt?.time,
    readSeq: receipt?.seq,
    via: receipt?.via,
    // Kept only on the host-side evaluation; snapshots strip it before transport.
    text: valid ? item.text : undefined,
  }
}

/** Strip full document bodies and other oversized fields before sending a snapshot. */
export function publicEvaluation(evaluation) {
  return {
    ...evaluation,
    injectableMissing: undefined,
    items: evaluation.items.map(item => {
      const { text: _text, ...publicFields } = item
      return publicFields
    }),
  }
}

/** Create a durable, hash-bearing reading message. */
export function makeReadingMessage(items, { forced = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) throw new Error('reading message needs at least one inspected document')
  for (const item of items) {
    if (item.ok === false || typeof item.text !== 'string' || typeof item.sha256 !== 'string') {
      throw new Error(`cannot build a reading message for an unreadable document: ${item.displayPath}`)
    }
  }
  const blocks = [{
    type: 'text',
    text: forced
      ? '【必读门·强制阅读】用户要求你现在完整阅读下面的文档一次。正文已经完整附在本消息里，不需要回复，也不用另找文件。'
      : '【必读门】插件已从当前磁盘完整注入下列必读文档。开始实际工作前请先阅读它们，不需要单独回复确认。',
  }]
  const manifest = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    blocks.push({
      type: 'text',
      text: `--- 必读文档 ${index + 1}/${items.length}：${item.relativePath || item.displayPath}（${item.bytes} 字节；SHA-256 ${item.sha256}）---`,
    })
    const contentIndex = blocks.length
    blocks.push({ type: 'text', text: item.text })
    manifest.push({
      path: item.key,
      sha256: item.sha256,
      bytes: item.bytes,
      contentIndex,
    })
  }
  return {
    id: randomUUID(),
    role: 'user',
    content: blocks,
    source: {
      kind: SOURCE_KIND,
      form: 'notice',
      summary: forced ? '强制阅读一次（不需要回复）' : '必读文档已进入上下文',
      readingGate: { version: 1, forced, items: manifest },
    },
  }
}

/** Extract the gate receipt payload carried by a message, if it is one of ours. */
export function readingGateOf(message) {
  const source = message?.source
  if (source?.kind !== SOURCE_KIND) return undefined
  const gate = source.readingGate
  if (gate === null || typeof gate !== 'object' || gate.version !== 1 || !Array.isArray(gate.items)) return undefined
  return gate
}

/**
 * Pure fold for per-Session reading receipts.
 *
 * A full compaction invalidates the current receipts. Tool-result pruning and
 * other surface replacements only invalidate the receipts whose own reading
 * message lies inside the replaced sequence range; pruning an unrelated tool
 * result must not make retained documents look missing. An injected message
 * contributes a receipt only when the content block named by its manifest
 * actually hashes to the recorded value. Fork-inherited events are ignored
 * through the cut.
 */
export function createProjectionDefinition() {
  return {
    key: PROJECTION_KEY,
    stateVersion: PROJECTION_VERSION,
    stateSchema: { parse: parseProjectionState },
    init(_header, inheritedEventCount) {
      return { cut: Number(inheritedEventCount) || 0, receipts: [] }
    },
    apply(state, event) {
      if (Number(event.seq) < state.cut) return state
      if (COMPACTION_TYPES.has(event.type)) {
        return state.receipts.length === 0 ? state : { ...state, receipts: [] }
      }
      const replace = event.surfaceOp !== undefined && typeof event.surfaceOp === 'object'
        ? event.surfaceOp
        : undefined
      if (replace !== undefined) {
        const start = Number(replace.startSeq)
        const end = Number(replace.endSeq)
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
          // An unknown surface shape cannot prove any receipt survived.
          return state.receipts.length === 0 ? state : { ...state, receipts: [] }
        }
        const receipts = state.receipts.filter(receipt => receipt.seq < start || receipt.seq > end)
        if (receipts.length !== state.receipts.length) state = { ...state, receipts }
      }
      if (event.type !== 'user/message') return state
      const gate = readingGateOf(event.data)
      if (gate === undefined) return state
      const receipts = new Map(state.receipts.map(receipt => [receipt.path, receipt]))
      let changed = false
      for (const item of gate.items) {
        const entry = validManifestItem(item, event.data)
        if (entry === undefined) continue
        const previous = receipts.get(entry.path)
        const receipt = {
          path: entry.path,
          sha256: entry.sha256,
          bytes: entry.bytes,
          seq: Number(event.seq),
          time: Number(event.time) || 0,
          via: gate.forced === true ? 'force' : 'auto',
        }
        if (previous === undefined
          || previous.sha256 !== receipt.sha256
          || previous.bytes !== receipt.bytes
          || previous.seq !== receipt.seq
          || previous.via !== receipt.via) {
          receipts.set(entry.path, receipt)
          changed = true
        }
      }
      return changed ? { ...state, receipts: [...receipts.values()] } : state
    },
  }
}

function validManifestItem(item, message) {
  if (item === null || typeof item !== 'object') return undefined
  if (typeof item.path !== 'string' || !SHA256.test(item.sha256)) return undefined
  if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0) return undefined
  if (!Number.isSafeInteger(item.contentIndex) || item.contentIndex < 0) return undefined
  const block = message.content?.[item.contentIndex]
  if (block?.type !== 'text' || typeof block.text !== 'string') return undefined
  const bytes = Buffer.byteLength(block.text, 'utf8')
  if (bytes !== item.bytes) return undefined
  const sha256 = createHash('sha256').update(block.text, 'utf8').digest('hex')
  if (sha256 !== item.sha256) return undefined
  return { path: item.path, sha256, bytes }
}

function parseProjectionState(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('requiredReadingGate state must be an object')
  }
  if (!Number.isSafeInteger(value.cut) || value.cut < 0 || !Array.isArray(value.receipts)) {
    throw new Error('requiredReadingGate state has an invalid shape')
  }
  for (const receipt of value.receipts) {
    if (receipt === null || typeof receipt !== 'object'
      || typeof receipt.path !== 'string' || !SHA256.test(receipt.sha256)
      || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0
      || !Number.isSafeInteger(receipt.seq) || receipt.seq < 0
      || !Number.isFinite(receipt.time)
      || (receipt.via !== 'auto' && receipt.via !== 'force')) {
      throw new Error('requiredReadingGate receipt has an invalid shape')
    }
  }
  return value
}

/** Human/model-readable denial used both as tool content and UI diagnostics. */
export function formatDenial(evaluation) {
  const lines = []
  for (const item of evaluation.items) {
    if (item.status === 'read' || item.status === 'disabled') continue
    const label = item.relativePath || item.displayPath || item.configuredPath
    const source = item.origin === 'agent'
      ? '（Agent 补充）'
      : item.origin === 'inherited' ? '（主会话指定给子代理）' : ''
    if (item.status === 'pending') lines.push(`- ${label}${source}：尚未注入当前内容。`)
    else if (item.status === 'changed') lines.push(`- ${label}${source}：磁盘内容已变化，旧回执失效。`)
    else lines.push(`- ${label}${source}：${item.message || '当前不可读。'}`)
  }
  if (evaluation.items.length === 0) lines.push('- 尚未配置必读文档。')
  if (evaluation.overLimit) {
    lines.push(`- 待注入文档合计 ${evaluation.pendingBytes} 字节，超过单次注入上限 ${evaluation.maxTotalBytes} 字节；请缩小清单、拆分文档或调高上限。`)
  }
  return [
    `${ERROR_CODE} 必读门尚未放行，本次工具调用已拒绝。`,
    '以下必读文档还没有在当前必读周期内以当前内容进入本会话上下文：',
    ...lines,
    '处理方式：可读取的缺失项会在下一次模型请求前自动注入；若提示缺失、不可读、为空、不是文件或超过上限，请把具体问题告诉用户，等文件或配置修好后再继续。不要声称已经读过，也不要改用其它工具绕过。',
  ].join('\n')
}

export function describeError(error) {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return '未知错误'
  }
}
