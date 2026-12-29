/**
 * Host half of the required-reading gate.
 *
 * The gate is deliberately small and synchronous at the enforcement point:
 *  - agent/pre-step appends every missing readable document to the admitted
 *    step before its model request;
 *  - tools.guard rejects every ordinary tool while any current document has no
 *    matching receipt;
 *  - a Session projection folds hash-verified receipts from the durable log
 *    and clears them on compaction or surface replacement;
 *  - the right-side panel talks to Host through two small HTTP routes.
 *
 * The panel and agent share the same force-read path. No agent tool can mark a
 * document read; only a committed message carrying the document body counts.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_MAX_TOTAL_BYTES,
  ERROR_CODE,
  MAX_TOTAL_BYTES,
  PROJECTION_KEY,
  SOURCE_KIND,
  canonicalPathKey,
  createProjectionDefinition,
  describeError,
  evaluateSession,
  findProjectRoot,
  formatDenial,
  inspectDocument,
  isPathInside,
  isSensitiveDocumentPath,
  makeReadingMessage,
  normalizeAgentDocuments,
  normalizeDisabledDocuments,
  normalizeOptions,
  normalizeSessionList,
  publicEvaluation,
  readingGateOf,
  reconcileAgentDocuments,
  resolveAgentCandidate,
  resolveDocuments,
} from './core.js'

export const name = 'required-reading'
export const inject = ['tools', 'agents', 'sessionProjections']

const STATE_ROUTE = '/api/required-reading.state'
const ACTION_ROUTE = '/api/required-reading.action'
const SEARCH_ROUTE = '/api/required-reading.search'
const PICK_ROUTE = '/api/required-reading.pickFiles'
const ADD_TOOL_NAME = 'required_reading_add'
const CHILD_POLICY_TOOL_NAME = 'required_reading_child'
const SUBAGENT_TOOL_NAMES = new Set(['subagent', 'subagent_fork'])
const CHILD_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u
const ALLOWED_WHILE_PENDING = new Set(['ask_user_question', ADD_TOOL_NAME])
/**
 * Provider measurements on this installation were about 2.4 times DSH's fixed
 * per-four-characters text heuristic. Both the node price of an injected
 * message and a pending-message projection go through this same calibration.
 */
export const TOKEN_ESTIMATE_CALIBRATION = 2.4

function calibrateTokenEstimate(heuristicTokens) {
  return Math.round(heuristicTokens * TOKEN_ESTIMATE_CALIBRATION)
}

/**
 * Open the native Windows file dialog for the path fallback button. Paths are
 * passed through the environment, never interpolated into PowerShell source.
 */
function defaultNativeFilePicker(initialDirectory) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('系统文件选择对话框当前只支持 Windows。'))
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    '$d=New-Object System.Windows.Forms.OpenFileDialog',
    "$d.Title='选择必读文档'",
    '$d.InitialDirectory=$env:DSH_REQUIRED_READING_DIR',
    "$d.Filter='文档 (*.md;*.txt;*.markdown;*.json;*.yaml;*.yml;*.toml;*.ini;*.csv;*.log)|*.md;*.txt;*.markdown;*.json;*.yaml;*.yml;*.toml;*.ini;*.csv;*.log|所有文件 (*.*)|*.*'",
    '$d.Multiselect=$true',
    '$d.CheckFileExists=$true',
    '$d.RestoreDirectory=$true',
    "if($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){$d.FileNames | ForEach-Object {[Console]::Out.WriteLine($_)}}",
  ].join('; ')
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      env: { ...process.env, DSH_REQUIRED_READING_DIR: initialDirectory },
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      timeout: 15 * 60 * 1000,
    }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(String(stderr || error.message).trim()))
        return
      }
      const files = String(stdout).replace(/^\uFEFF/, '').split(/\r?\n/u)
        .map(line => line.trim()).filter(line => line.length > 0)
      resolve(files)
    })
  })
}

function recordsFileFor(ctx) {
  const profile = ctx.get('profileContext')
  let dir
  if (typeof profile?.dir === 'string' && profile.dir.length > 0) {
    dir = profile.dir
  } else if (typeof profile?.home === 'string' && profile.home.length > 0
    && typeof profile?.name === 'string' && profile.name.length > 0) {
    dir = path.join(profile.home, 'profiles', profile.name)
  } else {
    dir = process.env.DSH_PROFILE_DIR
  }
  return typeof dir === 'string' && dir.length > 0
    ? path.join(dir, 'required-reading', 'records.json')
    : undefined
}

function readRecordStore(ctx) {
  const store = {
    activeSessions: new Set(),
    sessionLists: new Map(),
    legacyListsMigrated: false,
    delegatedSessions: new Set(),
    legacyInheritanceCandidates: new Set(),
  }
  const file = recordsFileFor(ctx)
  if (file === undefined) return store
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      ctx.logger?.warn?.(`required-reading: could not read session switches from ${file}: ${describeError(error)}`)
    }
    return store
  }
  if (Array.isArray(parsed?.activeSessions)) {
    for (const value of parsed.activeSessions) {
      if (typeof value === 'string' && value.length > 0) store.activeSessions.add(value)
    }
  }
  if (parsed?.sessions !== null && typeof parsed?.sessions === 'object' && !Array.isArray(parsed.sessions)) {
    for (const [sessionId, value] of Object.entries(parsed.sessions)) {
      store.sessionLists.set(sessionId, normalizeSessionList(value))
    }
  }
  store.legacyListsMigrated = parsed?.legacyListsMigrated === true
  if (Array.isArray(parsed?.delegatedSessions)) {
    for (const value of parsed.delegatedSessions) {
      if (typeof value === 'string' && value.length > 0) store.delegatedSessions.add(value)
    }
  }
  if (Array.isArray(parsed?.legacyInheritanceCandidates)) {
    for (const value of parsed.legacyInheritanceCandidates) {
      if (typeof value === 'string' && value.length > 0) store.legacyInheritanceCandidates.add(value)
    }
  } else if (parsed?.version !== 3) {
    // Version 2 copied the parent's gate and list into every new child. Keep
    // those IDs as candidates until the child is live, then clear it once so
    // the new explicit-delegation rule starts without stale inherited state.
    for (const sessionId of store.sessionLists.keys()) store.legacyInheritanceCandidates.add(sessionId)
  }
  return store
}

function emptySessionList() {
  return { documents: [], agentDocuments: [], disabledDocuments: [] }
}

function writeRecordStore(ctx, store) {
  const file = recordsFileFor(ctx)
  if (file === undefined) return false
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${JSON.stringify({
      version: 3,
      activeSessions: [...store.activeSessions].sort(),
      legacyListsMigrated: store.legacyListsMigrated === true,
      delegatedSessions: [...store.delegatedSessions].sort(),
      legacyInheritanceCandidates: [...store.legacyInheritanceCandidates].sort(),
      sessions: Object.fromEntries([...store.sessionLists.entries()].sort(([a], [b]) => a.localeCompare(b))),
    }, null, 2)}\n`, { mode: 0o600 })
    return true
  } catch (error) {
    ctx.logger?.warn?.(`required-reading: could not save session switches to ${file}: ${describeError(error)}`)
    return false
  }
}

/**
 * @param {import('cordis').Context} ctx
 * @param {unknown} rawConfig
 */
export async function apply(ctx, rawConfig = {}) {
  let options = normalizeOptions(rawConfig)
  const legacyLists = normalizeSessionList(rawConfig)
  const projectionDefinition = createProjectionDefinition()
  const projection = await ctx.sessionProjections.register(projectionDefinition)
  const configEntry = ctx.fiber?.entry
  const store = readRecordStore(ctx)
  const activeSessions = store.activeSessions
  const sessionLists = store.sessionLists
  const sessionSwitchesPersist = recordsFileFor(ctx) !== undefined
  const pendingChildPolicies = new Map()
  const freshChildren = new Set()

  function persistRecordStore() {
    return writeRecordStore(ctx, store)
  }

  function liveAgents() {
    try {
      return typeof ctx.agents.list === 'function' ? ctx.agents.list() : []
    } catch {
      return []
    }
  }

  /**
   * Move pre-session-scoped lists into private copies once. Every live Session
   * gets the effective old list; previously enabled ids not loaded during this
   * apply are included too, so a restart cannot silently lose their old list.
   */
  if (!store.legacyListsMigrated) {
    const hasLegacy = legacyLists.documents.length > 0
      || legacyLists.agentDocuments.length > 0
      || legacyLists.disabledDocuments.length > 0
    const recipientIds = new Set(store.activeSessions)
    for (const candidate of liveAgents()) {
      recipientIds.add(String(candidate.id))
    }
    for (const candidateId of recipientIds) {
      if (sessionLists.has(candidateId)) continue
      if (hasLegacy) sessionLists.set(candidateId, {
        documents: [...legacyLists.documents],
        agentDocuments: [...legacyLists.agentDocuments],
        disabledDocuments: [...legacyLists.disabledDocuments],
      })
    }
    store.legacyListsMigrated = true
    persistRecordStore()
  }

  function sessionListFor(sessionId) {
    const stored = sessionLists.get(String(sessionId))
    return stored === undefined
      ? { documents: [], agentDocuments: [], disabledDocuments: [] }
      : normalizeSessionList(stored)
  }

  function optionsForSession(sessionId) {
    return { ...options, ...sessionListFor(sessionId) }
  }

  function saveSessionList(sessionId, list) {
    sessionLists.set(String(sessionId), normalizeSessionList(list))
    persistRecordStore()
  }

  function clearPendingChildPolicies(parentId) {
    pendingChildPolicies.delete(String(parentId))
  }

  // Version 3 removes the old automatic parent-to-child copy. A live legacy
  // child is cleared once here; a non-live candidate is cleared when resumed.
  {
    let changed = false
    for (const candidate of liveAgents()) {
      const candidateId = String(candidate.id)
      if (!store.legacyInheritanceCandidates.has(candidateId)) continue
      store.legacyInheritanceCandidates.delete(candidateId)
      changed = true
      if (candidate.session?.header?.parentSession === undefined) continue
      if (activeSessions.delete(candidateId)) changed = true
      sessionLists.set(candidateId, emptySessionList())
    }
    if (changed) persistRecordStore()
  }

  ctx.on('agent/created', ({ agent }) => {
    const childId = String(agent.id)
    const parentId = agent.session?.header?.parentSession
    let changed = false
    if (parentId === undefined) {
      if (store.legacyInheritanceCandidates.delete(childId)) changed = true
    } else if (store.legacyInheritanceCandidates.delete(childId)) {
      if (activeSessions.delete(childId)) changed = true
      sessionLists.set(childId, emptySessionList())
      changed = true
    } else if (!sessionLists.has(childId)) {
      // New children start empty and off, independent of the parent's state.
      // The matching subagent/start event may apply the parent's reservation.
      sessionLists.set(childId, emptySessionList())
      freshChildren.add(childId)
      changed = true
    }
    if (changed) persistRecordStore()
  })

  ctx.on('subagent/start', (info = {}) => {
    const childId = String(info.id ?? '')
    if (!freshChildren.delete(childId)) return
    const parentId = String(info.parentSessionId ?? '')
    let name
    try {
      const child = ctx.agents.get(childId)
      const address = child === undefined ? undefined : ctx.get('subagents')?.namesOf?.(child)?.self
      if (typeof address === 'string' && address.length > 0) name = address.split('/').at(-1)
    } catch {
      name = undefined
    }
    const policies = pendingChildPolicies.get(parentId)
    const policy = name === undefined ? undefined : policies?.get(name)
    if (policy === undefined) {
      if (activeSessions.has(parentId)) {
        ctx.logger?.warn?.(
          `required-reading: child ${childId} started without a required_reading_child decision from ${parentId}; `
          + 'keeping its own gate off and its list empty.',
        )
      }
      return
    }
    policies.delete(name)
    if (policies.size === 0) pendingChildPolicies.delete(parentId)
    if (policy.enabled) {
      sessionLists.set(childId, normalizeSessionList(policy.list))
      activeSessions.add(childId)
    } else {
      sessionLists.set(childId, emptySessionList())
      activeSessions.delete(childId)
    }
    store.delegatedSessions.add(childId)
    persistRecordStore()
    ctx.logger?.info?.(
      `required-reading: parent ${parentId} ${policy.enabled ? 'enabled required reading with its own list for' : 'disabled required reading for'} `
      + `child ${name} (${childId})`,
    )
  })

  /**
   * Resolve the Session's project from DSH's Workspace registry, falling back to
   * its effective working directory. No project-root list is configured by the
   * user; `cwd` stays separate for workspace-relative file lookup.
   */
  function scopeForWith(session) {
    const workingDirectory = ctx.get('workingDirectory')
    if (typeof workingDirectory?.host === 'function' && workingDirectory.host(session) !== undefined) {
      return { kind: 'remote' }
    }
    let cwd
    try {
      cwd = path.resolve(workingDirectory?.get?.(session)
        ?? session.header?.cwd
        ?? workingDirectory?.defaultDirectory
        ?? process.cwd())
    } catch (error) {
      return { kind: 'error', message: `无法取得会话目录：${describeError(error)}` }
    }
    let projectRoot = cwd
    try {
      const registry = ctx.get('workspaceRegistry')
      const workspace = typeof registry?.resolveBySession === 'function'
        ? registry.resolveBySession(session.id)
        : undefined
      if (workspace !== undefined && typeof registry?.environments?.mainDirectory === 'function') {
        const directory = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
        if (typeof directory === 'string' && path.isAbsolute(directory)) projectRoot = directory
      }
    } catch {
      // Workspace metadata is optional for embedding hosts; the effective cwd
      // remains a valid deterministic project root.
    }
    const root = findProjectRoot(projectRoot, [projectRoot]) ?? {
      configuredRoot: projectRoot,
      realRoot: projectRoot,
      cwd: projectRoot,
    }
    return { kind: 'project', cwd, root }
  }

  function scopeFor(session) {
    return scopeForWith(session)
  }

  /** Evaluate the current on-disk content against the durable receipts. */
  function evaluateFor(session, { withTokens = false } = {}) {
    const scope = scopeFor(session)
    const projectionState = projection.stateOf(session)
    const result = evaluateSession({
      options: optionsForSession(session.id),
      scope,
      projection: projectionState,
      active: activeSessions.has(String(session.id)),
    })
    if (!withTokens) return { ...result, scope }
    try {
      const tokenMeter = ctx.get('tokenMeter')
      if (tokenMeter === undefined || typeof tokenMeter.measure !== 'function') {
        return { ...result, scope, tokenUsage: { available: false } }
      }
      const measurement = tokenMeter.measure(session)
      const pressure = typeof tokenMeter.contextPressure === 'function'
        ? tokenMeter.contextPressure(session)
        : {}
      const contextWindow = Number.isSafeInteger(pressure?.contextWindow) && pressure.contextWindow > 0
        ? pressure.contextWindow
        : null
      const pricedNodes = new Map()
      for (const node of measurement?.nodes ?? []) {
        if (Number.isFinite(node?.tokens) && node.tokens > 0) pricedNodes.set(Number(node.seq), node.tokens)
      }
      const items = result.items.map((item) => {
        if (!item.valid || item.disabled || typeof item.text !== 'string') return item
        if (item.status === 'read' && Number.isSafeInteger(item.readSeq)) {
          const measured = pricedNodes.get(item.readSeq)
          if (measured !== undefined) {
            return { ...item, contextTokens: calibrateTokenEstimate(measured), contextTokensKind: 'measured' }
          }
        }
        if (typeof tokenMeter.estimateMessage === 'function') {
          try {
            const estimate = tokenMeter.estimateMessage(makeReadingMessage([item], { forced: false }))
            if (Number.isFinite(estimate) && estimate > 0) {
              return { ...item, contextTokens: calibrateTokenEstimate(estimate), contextTokensKind: 'estimated' }
            }
          } catch {
            // A malformed pricing input leaves just this row without a bar.
          }
        }
        return item
      })
      return { ...result, items, scope, tokenUsage: { available: true, contextWindow } }
    } catch (error) {
      return { ...result, scope, tokenUsage: { available: false, error: describeError(error) } }
    }
  }

  function noteInject(session, items, forced) {
    try {
      ctx.logger?.info?.(
        `required-reading: ${forced ? 'force-read message sent' : 'documents injected'} for session ${String(session.id)}: `
        + items.map(item => `${item.key}@${item.sha256.slice(0, 12)}`).join(', '),
      )
    } catch {
      // Logging is advisory and must never affect gating.
    }
  }

  function noteDenial(session, toolName, status) {
    try {
      ctx.logger?.info?.(
        `required-reading: denied ${toolName} for session ${String(session.id)}; `
        + `missing=${status.items.filter(item => item.status !== 'read').map(item => `${item.key}:${item.status}`).join(',')}`,
      )
    } catch {
      // Logging is advisory and must never affect gating.
    }
  }

  // This is the atomic gate. It runs after extensible pre-execute policy, at
  // the last synchronous point before a tool body can have an effect.
  const toolGuard = (exec) => {
    const agent = exec.agent
    if (agent === undefined
      || !activeSessions.has(String(agent.session.id))
      || ALLOWED_WHILE_PENDING.has(exec.name)) return undefined
    try {
      const status = evaluateFor(agent.session)
      if (status.scopeKind !== 'project' || status.ready) return undefined
      noteDenial(agent.session, exec.name, status)
      return {
        reason: formatDenial(status),
        info: { name: 'RequiredReadingPendingError', code: ERROR_CODE },
      }
    } catch (error) {
      return {
        reason: `${ERROR_CODE} 必读门内部出错，本次工具调用已拒绝：${describeError(error)}。请告诉用户，不要绕过或声称已经读过。`,
        info: { name: 'RequiredReadingGateError', code: ERROR_CODE },
      }
    }
  }
  ctx.effect(() => ctx.tools.guard(toolGuard), 'required-reading: tool guard')

  // Append the complete document bodies to the exact step that is about to
  // make its model request. The loop commits them as ordinary user/message
  // entries before calling the model; the projection then records receipts.
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || !activeSessions.has(String(payload.agent.session.id))) return decision
    try {
      const status = evaluateFor(payload.agent.session)
      if (status.scopeKind !== 'project' || status.ready) return decision
      const alreadyDelivered = new Set()
      for (const message of payload.messages) {
        const gate = readingGateOf(message)
        for (const item of gate?.items ?? []) alreadyDelivered.add(item.path)
      }
      const missing = status.injectableMissing.filter(item => !alreadyDelivered.has(item.key))
      if (missing.length === 0) return decision
      // One message per document keeps each document's contribution as one
      // independently priced surface node in DSH's token meter.
      const messages = missing.map(item => makeReadingMessage([item], { forced: false }))
      noteInject(payload.agent.session, missing, false)
      return { ...decision, messages: [...decision.messages, ...messages] }
    } catch (error) {
      // Returning the unchanged decision leaves the gate closed; the next
      // tool attempt gets the diagnostic denial from the guard.
      ctx.logger?.warn?.(`required-reading: pre-step injection failed: ${describeError(error)}`)
      return decision
    }
  })

  /**
   * Agent-only add operation for the current Session. The user-written list is
   * never edited here; every candidate is checked against that Session's
   * current record before it is appended to its agentDocuments.
   */
  async function addRequiredReadingDocuments(agent, rawPaths) {
    if (!activeSessions.has(String(agent.session.id))) {
      throw new Error('本会话的必读门开关没有打开，不能补充文档。请先在右侧“必读门”里启用本会话。')
    }
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 20) {
      throw new Error('paths 必须是包含 1 到 20 个文档路径的字符串数组。')
    }
    if (rawPaths.some(value => typeof value !== 'string' || value.trim() === '')) {
      throw new Error('paths 里的每一项必须是非空字符串。')
    }
    let outcome = { added: [], skipped: [] }
    const sessionId = String(agent.session.id)
    const freshScope = scopeForWith(agent.session)
    if (freshScope.kind !== 'project') {
      throw new Error(freshScope.kind === 'remote'
        ? '当前会话在另一台执行主机上，不能补充本机文档。'
        : '当前会话没有可用的本机项目根目录，不能补充文档。')
    }
    const project = freshScope.root
    const currentList = sessionListFor(sessionId)
    const existingAgent = currentList.agentDocuments
    const userEntries = resolveDocuments({ ...options, ...currentList, agentDocuments: [] }, project)
    const userKeys = new Set(userEntries.map(entry => entry.key))
    const existingKeys = new Set(existingAgent.map(value => canonicalPathKey(value)))
    const additions = []
    const skipped = []
    const requestedKeys = new Set()
    for (const raw of rawPaths) {
      const trimmed = raw.trim()
      const resolved = resolveAgentCandidate(trimmed, project)
      if (resolved.ok === false) throw new Error(`不能补充 ${trimmed}：${resolved.message}`)
      const inspected = inspectDocument(resolved, options.maxTotalBytes)
      if (inspected.ok === false) throw new Error(`不能补充 ${trimmed}：${inspected.message}`)
      if (userKeys.has(inspected.key)) {
        skipped.push(`${trimmed}（已由用户指定，不重复添加）`)
        continue
      }
      if (existingKeys.has(inspected.key)) {
        skipped.push(`${trimmed}（已由 Agent 补充过）`)
        continue
      }
      if (requestedKeys.has(inspected.key)) {
        skipped.push(`${trimmed}（本次请求内重复）`)
        continue
      }
      requestedKeys.add(inspected.key)
      additions.push(inspected.displayPath)
    }
    const nextAgentDocuments = reconcileAgentDocuments(
      [...existingAgent, ...additions],
      { ...options, ...currentList },
      project.realRoot,
    )
    const candidateOptions = { ...options, ...currentList, agentDocuments: nextAgentDocuments }
    if (additions.length > 0) {
      const after = evaluateSession({
        options: candidateOptions,
        scope: freshScope,
        projection: projection.stateOf(agent.session),
        active: true,
      })
      if (after.overLimit) {
        throw new Error(`补充后待读文档合计 ${after.pendingBytes} 字节，超过单次注入上限 ${options.maxTotalBytes} 字节；本次没有添加，请先减少清单或调高上限。`)
      }
    }
    const beforeKeys = new Set(existingAgent.map(value => canonicalPathKey(value)))
    const actuallyAdded = nextAgentDocuments.filter(value => !beforeKeys.has(canonicalPathKey(value)))
    outcome = { added: actuallyAdded, skipped }
    if (additions.length > 0) {
      saveSessionList(sessionId, { ...currentList, agentDocuments: nextAgentDocuments })
    }
    if (outcome.added.length > 0) {
      ctx.logger?.info?.(
        `required-reading: agent added required documents for session ${String(agent.session.id)}: ${outcome.added.join(', ')}`,
      )
    }
    const lines = []
    if (outcome.added.length > 0) lines.push(`已加入 Agent 补充必读清单：\n${outcome.added.map(path => `- ${path}`).join('\n')}`)
    if (outcome.skipped.length > 0) lines.push(`未重复添加：\n${outcome.skipped.map(text => `- ${text}`).join('\n')}`)
    if (outcome.added.length > 0) lines.push('这些文档会在下一次模型请求前自动注入全文；重新加载配置不会删除用户指定的路径。')
    if (outcome.added.length === 0) lines.unshift('没有新增必读文档。')
    return { ...outcome, text: lines.join('\n') }
  }

  /**
   * Parent-authored decision for exactly one future child. The registration is
   * in-memory until subagent/start publishes the child; the child's resulting
   * switch, private list, and explicit-delegation marker are then durable.
   */
  async function registerChildPolicy(agent, args) {
    if (agent === undefined) throw new Error(`${CHILD_POLICY_TOOL_NAME} 需要调用方智能体。`)
    const parentId = String(agent.session.id)
    if (!activeSessions.has(parentId)) {
      throw new Error('当前会话的必读门没有打开，不能为子代理登记必读策略。请先由用户在当前会话打开开关。')
    }
    const name = args?.name
    if (typeof name !== 'string' || !CHILD_NAME_PATTERN.test(name) || name === 'lead') {
      throw new Error('name 必须是 1 到 32 位小写字母、数字或连字符，以字母开头，且不能是保留名 lead。')
    }
    const enabled = args?.enabled
    if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值：true 为子代理启用独立的必读门，false 为不启用。')
    const rawPaths = args?.paths
    if (enabled) {
      if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 20) {
        throw new Error('启用子代理必读门时，paths 必须是包含 1 到 20 个文档路径的字符串数组。')
      }
      if (rawPaths.some(value => typeof value !== 'string' || value.trim() === '')) {
        throw new Error('paths 里的每一项必须是非空字符串。')
      }
    } else if (rawPaths !== undefined && (!Array.isArray(rawPaths) || rawPaths.length > 0)) {
      throw new Error('enabled 为 false 时子代理清单为空，不要传 paths；需要必读文档时请把 enabled 设为 true。')
    }
    const scope = scopeForWith(agent.session)
    if (scope.kind !== 'project') {
      throw new Error(scope.kind === 'remote'
        ? '当前会话在另一台执行主机上，不能在这里为子代理指定本机必读文档。'
        : '当前会话没有可用的本机项目根目录，不能为子代理指定必读文档。')
    }
    const documents = []
    if (enabled) {
      const seen = new Set()
      for (const raw of rawPaths) {
        const trimmed = raw.trim()
        const resolved = resolveAgentCandidate(trimmed, scope.root)
        if (resolved.ok === false) throw new Error(`不能把 ${trimmed} 分配给子代理：${resolved.message}`)
        const inspected = inspectDocument(resolved, options.maxTotalBytes)
        if (inspected.ok === false) throw new Error(`不能把 ${trimmed} 分配给子代理：${inspected.message}`)
        if (seen.has(inspected.key)) continue
        seen.add(inspected.key)
        documents.push(inspected.displayPath)
      }
    }
    const list = enabled ? normalizeSessionList({ agentDocuments: documents }) : emptySessionList()
    if (enabled) {
      const after = evaluateSession({
        options: { ...options, ...list },
        scope,
        projection: { receipts: [] },
        active: true,
      })
      if (after.overLimit) {
        throw new Error(`为子代理指定的清单合计 ${after.pendingBytes} 字节，超过单次注入上限 ${options.maxTotalBytes} 字节；本次没有登记，请减少子代理的文档。`)
      }
    }
    const policies = pendingChildPolicies.get(parentId) ?? new Map()
    policies.set(name, { enabled, list })
    pendingChildPolicies.set(parentId, policies)
    const prefix = `已为即将创建的子代理“${name}”登记必读策略。`
    const text = enabled
      ? `${prefix}启用必读门，只使用下面这份新的独立清单，不继承主代理的清单：\n`
        + `${documents.map(document => `- ${document}`).join('\n')}\n`
        + `现在调用 subagent 或 subagent_fork 时，必须把 name 参数设为 "${name}"。这份登记只用于一次成功的派生，之后需要为下一个子代理重新决定。`
      : `${prefix}不启用必读门；该子代理清单为空，不继承主代理的清单，不会自动注入或拦截工具。`
        + `\n现在调用 subagent 或 subagent_fork 时，必须把 name 参数设为 "${name}"。这份登记只用于一次成功的派生，之后需要为下一个子代理重新决定。`
    return { name, enabled, documents, text }
  }

  /**
   * Add user-owned documents (from file lookup or the native picker) to the
   * current Session only. Paths are stored as absolute canonical paths;
   * evaluation exposes entries inside that Session's project.
   */
  async function addUserDocuments(agent, rawPaths) {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 20) {
      throw new Error('要添加的文档路径数量必须在 1 到 20 之间。')
    }
    if (rawPaths.some(value => typeof value !== 'string' || value.trim() === '')) {
      throw new Error('文档路径必须是非空字符串。')
    }
    let outcome = { added: [], skipped: [] }
    const sessionId = String(agent.session.id)
    const freshScope = scopeForWith(agent.session)
    if (freshScope.kind !== 'project') {
      throw new Error('当前会话没有确定的本机项目根目录，无法添加用户文档。')
    }
    const currentList = sessionListFor(sessionId)
    const currentOptions = { ...options, ...currentList }
    const existingEntries = resolveDocuments({ ...currentOptions, agentDocuments: [] }, freshScope.root)
    const existingKeys = new Set(existingEntries.map(entry => entry.key))
    const additions = []
    const skipped = []
    const requestedKeys = new Set()
    for (const raw of rawPaths) {
      const trimmed = raw.trim()
      const resolved = resolveAgentCandidate(trimmed, freshScope.root)
      if (resolved.ok === false) throw new Error(`不能添加 ${trimmed}：${resolved.message}`)
      const inspected = inspectDocument(resolved, options.maxTotalBytes)
      if (inspected.ok === false) throw new Error(`不能添加 ${trimmed}：${inspected.message}`)
      if (existingKeys.has(inspected.key) || requestedKeys.has(inspected.key)) {
        skipped.push(`${trimmed}（已在用户清单）`)
        continue
      }
      requestedKeys.add(inspected.key)
      additions.push(inspected.displayPath)
    }
    if (additions.length > 0) {
      const nextOptions = { ...currentOptions, documents: [...currentList.documents, ...additions] }
      const nextAgentDocuments = reconcileAgentDocuments(
        currentList.agentDocuments,
        nextOptions,
        freshScope.root.realRoot,
      )
      outcome = { added: additions, skipped }
      saveSessionList(sessionId, {
        ...currentList,
        documents: nextOptions.documents,
        agentDocuments: nextAgentDocuments,
      })
    } else {
      outcome = { added: [], skipped }
    }
    if (outcome.added.length > 0) {
      ctx.logger?.info?.(
        `required-reading: user added required documents for session ${String(agent.session.id)}: ${outcome.added.join(', ')}`,
      )
    }
    return outcome
  }

  async function addUserDocumentAction(body) {
    const sessionId = body?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    if (typeof body?.path !== 'string' || body.path.trim() === '') {
      return jsonResponse({ ok: false, error: '缺少要添加的文档路径。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载。' }, 404)
    }
    try {
      const outcome = await addUserDocuments(agent, [body.path])
      return jsonResponse({ ok: true, ...outcome })
    } catch (error) {
      return jsonResponse({ ok: false, error: describeError(error) }, 422)
    }
  }

  async function removeUserDocument(body) {
    const sessionId = body?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    if (typeof body?.key !== 'string' || body.key.length === 0) {
      return jsonResponse({ ok: false, error: '缺少要移除的用户文档标识。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载。' }, 404)
    }
    const status = evaluateFor(agent.session)
    const target = status.items.find(item => item.key === body.key && item.origin === 'user')
    if (target === undefined) {
      return jsonResponse({ ok: false, error: '这个条目不是当前项目的用户指定文档。' }, 404)
    }
    const currentList = sessionListFor(agent.session.id)
    const freshScope = scopeForWith(agent.session)
    const remaining = currentList.documents.filter((configuredPath) => {
      const entry = resolveAgentCandidate(configuredPath, freshScope.root)
      return entry.key !== target.key
    })
    saveSessionList(agent.session.id, {
      ...currentList,
      documents: remaining,
      disabledDocuments: currentList.disabledDocuments.filter(key => key !== target.key),
    })
    return jsonResponse({ ok: true, removed: target.displayPath })
  }

  async function saveMaxTotalBytes(body) {
    const value = body?.maxTotalBytes
    if (!Number.isSafeInteger(value) || value < 1024 || value > MAX_TOTAL_BYTES) {
      return jsonResponse({ ok: false, error: `单次注入上限必须是 1024 到 ${MAX_TOTAL_BYTES} 之间的整数。` }, 422)
    }
    const editor = ctx.get('configEditor')
    if (editor === undefined || configEntry === undefined) {
      return jsonResponse({ ok: false, error: '当前部署没有可用的配置编辑器。' }, 409)
    }
    await editor.edit(configEntry, current => ({ ...current, maxTotalBytes: value }))
    return jsonResponse({ ok: true, maxTotalBytes: value })
  }

  async function setDocumentDisabled(body) {
    const sessionId = body?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    if (typeof body?.key !== 'string' || body.key.length === 0) {
      return jsonResponse({ ok: false, error: '缺少要设置禁用状态的文档标识。' }, 400)
    }
    if (typeof body?.disabled !== 'boolean') {
      return jsonResponse({ ok: false, error: 'disabled 必须是布尔值。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载。' }, 404)
    }
    const status = evaluateFor(agent.session)
    const target = status.items.find(item => item.key === body.key)
    if (target === undefined) {
      return jsonResponse({ ok: false, error: '当前项目清单里没有这个文档。' }, 404)
    }
    const currentList = sessionListFor(agent.session.id)
    saveSessionList(agent.session.id, {
      ...currentList,
      disabledDocuments: body.disabled
        ? normalizeDisabledDocuments([...currentList.disabledDocuments, target.key])
        : currentList.disabledDocuments.filter(key => key !== target.key),
    })
    return jsonResponse({ ok: true, disabled: body.disabled, key: target.key })
  }

  async function pickNativeDocumentsForSession(body) {
    const sessionId = body?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载。' }, 404)
    }
    const scope = scopeFor(agent.session)
    if (scope.kind !== 'project') {
      return jsonResponse({ ok: false, error: '这个会话没有确定的本机项目根目录，无法打开文件选择对话框。' }, 409)
    }
    let files
    try {
      files = await (ctx.get('requiredReadingNativeFilePicker') ?? defaultNativeFilePicker)(scope.root.realRoot)
    } catch (error) {
      return jsonResponse({ ok: false, error: `无法打开系统文件选择对话框：${describeError(error)}` }, 500)
    }
    if (!Array.isArray(files) || files.length === 0) {
      return jsonResponse({ ok: true, added: [], skipped: [], cancelled: true })
    }
    try {
      const outcome = await addUserDocuments(agent, files)
      return jsonResponse({ ok: true, ...outcome, cancelled: false })
    } catch (error) {
      return jsonResponse({ ok: false, error: describeError(error) }, 422)
    }
  }

  ctx.effect(() => ctx.tools.register({
    name: ADD_TOOL_NAME,
    description: [
      '把额外需要阅读的文档加入当前项目的“Agent 补充”必读清单。',
      '只能新增，不能删除或修改用户手动指定的路径；与用户指定文档或已补充文档重复时不会重复添加。',
      '只接受当前项目根目录内的普通 UTF-8 文档文件；文件必须存在且可完整读取。新文档会在下一次模型请求前注入。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '要补充的文档路径，绝对路径或相对于当前项目根目录；一次 1 到 20 份。',
        },
      },
      required: ['paths'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          added: { type: 'array', items: { type: 'string' }, description: '真正新增的 Agent 补充文档绝对路径。' },
          skipped: { type: 'array', items: { type: 'string' }, description: '因为没有新增而跳过的路径与原因。' },
          text: { type: 'string', description: '给模型看的结果说明。' },
        },
        required: ['added', 'skipped', 'text'],
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }]
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${ADD_TOOL_NAME} 需要调用方智能体。`)
      return addRequiredReadingDocuments(agent, args?.paths)
    },
    isConcurrencySafe: () => false,
    presentCall: () => ({ card: 'generic', title: '补充 Agent 必读文档', kind: 'other' }),
  }), 'required-reading: agent supplement tool')

  ctx.effect(() => ctx.tools.register({
    name: CHILD_POLICY_TOOL_NAME,
    description: [
      '主代理专用的子代理必读委派工具。当前会话的必读门开启时，每次调用 subagent 或 subagent_fork 创建新子代理之前，必须先调用本工具，为主代理即将创建的那个子代理明确决定是否启用必读门。',
      '子代理不继承主代理的开关或必读清单。enabled:true 时必须用 paths 给出这个子代理专用的新清单（1 到 20 份当前项目根目录内的可读 UTF-8 文档），该清单会独立保存到那个子代理；enabled:false 时不要传 paths，子代理不启用必读门且清单为空。',
      '必须为本工具指定一个子代理唯一名称；返回后，紧接着调用 subagent 或 subagent_fork 时把 name 参数设为同一个名称。没有先登记匹配决策的派生会被拒绝。每个名称的登记只供一次成功的派生使用，下一个子代理要重新决定。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          description: '此次子代理的唯一名称：1 到 32 位小写字母、数字或连字符，以字母开头，不能是 lead。随后调用 subagent 或 subagent_fork 时必须传入同一个 name。',
        },
        enabled: {
          type: 'boolean',
          description: 'true：只为这个子代理启用必读门，并用 paths 指定它的独立清单；false：不为这个子代理启用必读门，其清单为空。',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '仅 enabled:true 时必填。这个子代理自己的必读文档路径，绝对路径或相对于当前项目根目录，一次 1 到 20 份；不会读取或继承主代理的清单。',
        },
      },
      required: ['name', 'enabled'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: '已登记的子代理名称；随后调用派生子代理的工具时必须传入这个 name。' },
          enabled: { type: 'boolean', description: '这个子代理是否启用必读门。' },
          documents: { type: 'array', items: { type: 'string' }, description: '这个子代理独立的必读清单绝对路径；未启用时为空。' },
          text: { type: 'string', description: '给模型看的登记结果和下一步必须怎样派生。' },
        },
        required: ['name', 'enabled', 'documents', 'text'],
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }]
      },
    },
    async execute(args, exec) {
      return registerChildPolicy(exec?.agent, args)
    },
    isConcurrencySafe: () => false,
    presentCall: () => ({ card: 'generic', title: '登记子代理必读策略', kind: 'other' }),
  }), 'required-reading: child delegation policy tool')

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.agent === undefined || !SUBAGENT_TOOL_NAMES.has(exec.name)) return next()
    const parent = exec.agent
    const parentId = String(parent.session.id)
    if (!activeSessions.has(parentId)) return next()
    let status
    try {
      status = evaluateFor(parent.session)
    } catch {
      // Leave diagnostics to the required-reading guard, which fails closed.
      return next()
    }
    if (!status.ready) return next()
    const name = exec.arguments?.name
    if (typeof name === 'string' && pendingChildPolicies.get(parentId)?.has(name)) return next()
    return {
      kind: 'deny',
      reason: `当前会话的必读门已开启。每次派生新子代理前，必须先调用 ${CHILD_POLICY_TOOL_NAME}：`
        + '用 enabled:true 并给出这个子代理专用的新 paths 清单，或用 enabled:false 决定不为它启用。'
        + `子代理不继承主代理的开关或清单；调用 ${exec.name} 时还必须把 name 设为 ${CHILD_POLICY_TOOL_NAME} 返回的同一个名称。`
        + '没有先登记这次派生的决策，子代理不会创建。',
    }
  })

  function jsonResponse(value, status = 200) {
    return new Response(JSON.stringify(value), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  /**
   * File picker backend for the panel. It calls the same DSH file-reference
   * provider that powers the composer's `@` completion, then turns its
   * path-only candidates into addable document choices for this project.
   */
  async function searchRequiredReadingFiles(request) {
    const url = new URL(request.url)
    const sessionId = url.searchParams.get('sessionId')
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    const rawQuery = url.searchParams.get('q') ?? ''
    if (rawQuery.length > 240) {
      return jsonResponse({ ok: false, error: '搜索文本过长，请输入 240 个字符以内。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载，无法使用文件查找。' }, 404)
    }
    const status = evaluateFor(agent.session)
    if (status.scopeKind !== 'project') {
      return jsonResponse({ ok: false, error: status.scopeKind === 'remote'
        ? '这个会话运行在另一台执行主机上，第一版只能在本机项目中选择文档。'
        : '当前会话没有可用的本机项目根目录，无法使用本项目文件查找。' }, 409)
    }
    const fileReferences = ctx.get('fileReferences')
    if (typeof fileReferences?.list !== 'function') {
      return jsonResponse({ ok: false, error: '当前 DSH 没有提供 @ 文件查找服务（fileReferences）。' }, 503)
    }
    let candidates
    try {
      candidates = await fileReferences.list(agent, rawQuery, request.signal)
    } catch (error) {
      if (request.signal.aborted) return jsonResponse({ ok: false, error: '文件查找已取消。' }, 499)
      return jsonResponse({ ok: false, error: `文件查找失败：${describeError(error)}` }, 502)
    }
    const root = status.scope.root.realRoot
    const existingByKey = new Map(status.items.map(item => [item.key, item]))
    const seen = new Set()
    const items = []
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      if (candidate === null || typeof candidate !== 'object'
        || typeof candidate.path !== 'string' || candidate.path.length === 0) continue
      const absolute = path.isAbsolute(candidate.path)
        ? path.resolve(candidate.path)
        : path.resolve(status.scope.cwd, candidate.path)
      if (!isPathInside(root, absolute)) continue
      if (candidate.kind === 'directory') {
        items.push({ kind: 'directory', path: candidate.path, action: 'drill' })
        continue
      }
      if (candidate.kind !== 'file' || isSensitiveDocumentPath(absolute)) continue
      const resolved = resolveAgentCandidate(absolute, status.scope.root)
      if (resolved.ok === false) continue
      const inspected = inspectDocument(resolved, options.maxTotalBytes)
      if (seen.has(inspected.key)) continue
      seen.add(inspected.key)
      const existing = existingByKey.get(inspected.key)
      const selectable = inspected.ok !== false
      items.push({
        kind: 'file',
        path: candidate.path,
        absolutePath: absolute,
        addPath: selectable ? inspected.displayPath : absolute,
        relativePath: path.relative(root, absolute),
        selectable,
        alreadyConfigured: existing?.origin === 'user',
        alreadyAgent: existing?.origin === 'agent',
        ...selectable ? {} : { reason: inspected.message },
      })
    }
    return jsonResponse({ ok: true, query: rawQuery, items })
  }

  function snapshot(sessionId) {
    const editor = ctx.get('configEditor')
    let session = null
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) {
        session = { id: sessionId, live: false, status: 'absent', scopeKind: 'absent', active: false, items: [], ready: false, blocking: false }
      } else {
        try {
          const evaluation = evaluateFor(agent.session, { withTokens: true })
          session = {
            id: sessionId,
            live: true,
            status: agent.status,
            ...publicEvaluation(evaluation),
          }
        } catch (error) {
          session = {
            id: sessionId,
            live: true,
            status: agent.status,
            scopeKind: 'error',
            active: activeSessions.has(String(sessionId)),
            items: [],
            ready: false,
            blocking: activeSessions.has(String(sessionId)),
            error: describeError(error),
          }
        }
      }
    }
    return {
      ok: true,
      config: { maxTotalBytes: options.maxTotalBytes },
      editable: editor !== undefined && configEntry !== undefined,
      sessionSwitchStorage: sessionSwitchesPersist,
      session,
    }
  }

  function setSessionActive(body) {
    const sessionId = body?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    if (typeof body?.enabled !== 'boolean') {
      return jsonResponse({ ok: false, error: 'enabled 必须是布尔值。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载。' }, 404)
    }
    if (body.enabled) {
      const scope = scopeFor(agent.session)
      if (scope.kind !== 'project') {
        return jsonResponse({ ok: false, error: scope.kind === 'remote'
          ? '这个会话运行在另一台执行主机上，第一版只支持本机文档。'
          : '当前会话没有可用的本机项目根目录，不能启用必读门。' }, 409)
      }
    }
    if (body.enabled) {
      activeSessions.add(sessionId)
    } else {
      activeSessions.delete(sessionId)
      clearPendingChildPolicies(sessionId)
    }
    persistRecordStore()
    return jsonResponse({
      ok: true,
      active: body.enabled,
      affectedSessions: [sessionId],
      persisted: sessionSwitchesPersist,
    })
  }

  async function removeAgentDocument(body) {
    const sessionId = body?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    if (typeof body?.key !== 'string' || body.key.length === 0) {
      return jsonResponse({ ok: false, error: '缺少要移除的 Agent 补充文档标识。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载。' }, 404)
    }
    const status = evaluateFor(agent.session)
    if (status.scopeKind !== 'project') {
      return jsonResponse({ ok: false, error: '当前会话没有可用的本机项目根目录。' }, 409)
    }
    const target = status.items.find(item => item.key === body.key && item.origin === 'agent')
    if (target === undefined) {
      return jsonResponse({ ok: false, error: '这个条目不是当前项目的 Agent 补充文档。' }, 404)
    }
    const currentList = sessionListFor(agent.session.id)
    const freshScope = scopeForWith(agent.session)
    const remaining = currentList.agentDocuments
      .filter(value => canonicalPathKey(value) !== target.key)
    saveSessionList(agent.session.id, {
      ...currentList,
      agentDocuments: reconcileAgentDocuments(
        remaining,
        { ...options, ...currentList },
        freshScope.root.realRoot,
      ),
      disabledDocuments: currentList.disabledDocuments.filter(key => key !== target.key),
    })
    return jsonResponse({ ok: true, removed: target.displayPath })
  }

  function forceRead(body) {
    const sessionId = body?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return jsonResponse({ ok: false, error: '缺少 sessionId。' }, 400)
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return jsonResponse({ ok: false, error: '这个会话当前没有加载，无法发送阅读消息。' }, 404)
    }
    if (!activeSessions.has(String(sessionId))) {
      return jsonResponse({ ok: false, error: '本会话的必读门开关没有打开，请先在右侧“必读门”里启用本会话。' }, 409)
    }
    let status
    try {
      status = evaluateFor(agent.session)
    } catch (error) {
      return jsonResponse({ ok: false, error: `无法检查必读文档：${describeError(error)}` }, 500)
    }
    if (status.scopeKind !== 'project') {
      return jsonResponse({ ok: false, error: status.scopeKind === 'remote'
        ? '这个会话运行在另一台执行主机上，第一版只读取本机文档。'
        : '当前会话没有可用的本机项目根目录，没有可发送的必读文档。' }, 409)
    }
    if (status.items.length === 0) {
      return jsonResponse({ ok: false, error: '当前会话的必读文档清单为空，请先在上方配置区添加。' }, 409)
    }
    let selected
    if (body?.all === true) {
      selected = status.items.filter(item => !item.disabled)
      if (selected.length === 0) {
        return jsonResponse({ ok: false, error: '当前没有启用的必读文档可以强制阅读。' }, 409)
      }
      const invalid = selected.filter(item => !item.valid)
      if (invalid.length > 0) {
        return jsonResponse({
          ok: false,
          error: `清单里有 ${invalid.length} 个文档当前不可读，先修复它们或从清单移除，再强制阅读全部。`,
          details: invalid.map(item => ({ path: item.relativePath || item.displayPath, message: item.message })),
        }, 409)
      }
      // Disabled documents are intentionally not required; a single explicit
      // "read once" remains available for them, but "read all" skips them.
    } else {
      if (typeof body?.key !== 'string' || body.key.length === 0) {
        return jsonResponse({ ok: false, error: '缺少要强制阅读的文档标识。' }, 400)
      }
      selected = status.items.filter(item => item.key === body.key)
      if (selected.length === 0) {
        return jsonResponse({ ok: false, error: '清单里没有这个文档。' }, 404)
      }
      const invalid = selected.find(item => !item.valid)
      if (invalid !== undefined) {
        return jsonResponse({ ok: false, error: `这份文档当前不能发送：${invalid.message}` }, 409)
      }
    }
    const bytes = selected.reduce((sum, item) => sum + item.bytes, 0)
    if (bytes > options.maxTotalBytes) {
      return jsonResponse({
        ok: false,
        error: `要发送的内容合计 ${bytes} 字节，超过单次注入上限 ${options.maxTotalBytes} 字节。请逐份发送、缩小清单或调高上限。`,
      }, 409)
    }
    const messages = selected.map(item => makeReadingMessage([item], { forced: true }))
    const wasRunning = agent.status === 'running'
    try {
      for (const message of messages) {
        if (wasRunning) agent.steer(message)
        else agent.followup(message)
      }
    } catch (error) {
      return jsonResponse({ ok: false, error: `发送阅读消息失败：${describeError(error)}` }, 500)
    }
    noteInject(agent.session, selected, true)
    return jsonResponse({
      ok: true,
      delivery: wasRunning ? 'steer' : 'followup',
      messageId: messages[0]?.id,
      messageIds: messages.map(message => message.id),
      count: selected.length,
    })
  }

  const connection = ctx.get('connection')
  if (connection !== undefined) {
    const routeDisposers = [
      connection.fetch.register({
        path: STATE_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          const sessionId = new URL(request.url).searchParams.get('sessionId') ?? undefined
          return Promise.resolve(jsonResponse(snapshot(sessionId)))
        },
      }),
      connection.fetch.register({
        path: ACTION_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body
          try {
            body = await request.json()
          } catch {
            return jsonResponse({ ok: false, error: '请求体不是合法 JSON。' }, 400)
          }
          try {
            if (body?.action === 'saveLimit') return await saveMaxTotalBytes(body)
            if (body?.action === 'session') return setSessionActive(body)
            if (body?.action === 'force') return forceRead(body)
            if (body?.action === 'addUser') return await addUserDocumentAction(body)
            if (body?.action === 'removeUser') return await removeUserDocument(body)
            if (body?.action === 'removeAgent') return await removeAgentDocument(body)
            if (body?.action === 'setDocumentDisabled') return await setDocumentDisabled(body)
            return jsonResponse({ ok: false, error: `未知动作：${String(body?.action)}` }, 400)
          } catch (error) {
            return jsonResponse({ ok: false, error: describeError(error) }, 500)
          }
        },
      }),
      connection.fetch.register({
        path: SEARCH_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: request => searchRequiredReadingFiles(request),
      }),
      connection.fetch.register({
        path: PICK_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body
          try {
            body = await request.json()
          } catch {
            return jsonResponse({ ok: false, error: '请求体不是合法 JSON。' }, 400)
          }
          return pickNativeDocumentsForSession(body)
        },
      }),
    ]
    ctx.effect(() => () => Promise.allSettled(routeDisposers.map(dispose => dispose())).then(() => undefined), 'required-reading: HTTP routes')
  }
}

// Kept for smoke tests and for the bundle's declared defaults.
export const defaults = {
  maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
}

// Make the source kind discoverable to tests without importing core separately.
export { PROJECTION_KEY, SOURCE_KIND }
