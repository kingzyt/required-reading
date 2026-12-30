import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { ERROR_CODE, SOURCE_KIND, createProjectionDefinition, readingGateOf } from '../src/core.js'
import { apply } from '../src/index.js'

const base = mkdtempSync(join(import.meta.dirname, '.tmp-host-'))
const root = join(base, 'project')
mkdirSync(root, { recursive: true })
const outside = join(base, 'outside')
mkdirSync(outside, { recursive: true })
const docPath = join(root, 'guide.md')
writeFileSync(docPath, 'guide body one\n', 'utf8')
test.after(() => rmSync(base, { recursive: true, force: true }))
test.beforeEach(() => { writeFileSync(docPath, 'guide body one\n', 'utf8') })

const userMessage = (text, id = 'user-1') => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

async function harness(config, cwd = root, options = {}) {
  let guard
  let definition
  let seq = 0
  const startConfig = { ...config }
  delete startConfig.enabled
  let savedConfig = structuredClone(startConfig)
  const handlers = new Map()
  const preExecuteListeners = []
  const routes = new Map()
  const tools = new Map()
  const states = new Map()
  const childNames = new Map()
  const calls = { info: [], warn: [], followup: [], steer: [], edits: [] }
  const profileDir = options.profileDir ?? mkdtempSync(join(base, 'profile-'))
  if (options.records !== undefined) {
    const file = join(profileDir, 'required-reading', 'records.json')
    mkdirSync(join(profileDir, 'required-reading'), { recursive: true })
    writeFileSync(file, JSON.stringify(options.records), 'utf8')
  }
  const session = {
    id: options.sessionId ?? 'session-1',
    header: {
      cwd,
      ...options.parentSession === undefined ? {} : { parentSession: options.parentSession },
    },
    inheritedEventCount: 0,
  }
  const agent = {
    id: session.id,
    session,
    status: 'idle',
    followup(message) { calls.followup.push(message) },
    steer(message) { calls.steer.push(message) },
  }
  const agents = new Map([[agent.id, agent]])
  const subagents = options.subagents ?? {
    namesOf(forAgent) {
      const name = childNames.get(forAgent.id)
      if (name === undefined) throw new Error(`subagent ${forAgent.id} has no name in this test`)
      return { self: name }
    },
  }
  const ctx = {
    fiber: { entry: { id: 'required-reading' } },
    get(name) {
      if (name === 'workingDirectory') {
        return { host: () => undefined, get: () => cwd, defaultDirectory: cwd }
      }
      if (name === 'configEditor') {
        return {
          async edit(entry, change) {
            const next = change(structuredClone(savedConfig), {})
            calls.edits.push({ entry, next })
            savedConfig = next
          },
        }
      }
      if (name === 'connection') {
        return {
          fetch: {
            register(route) {
              routes.set(route.path, route.fetch)
              return () => {}
            },
          },
        }
      }
      if (name === 'profileContext') return { dir: profileDir }
      if (name === 'fileReferences') return options.fileReferences
      if (name === 'workspaceRegistry') return options.workspaceRegistry
      if (name === 'requiredReadingNativeFilePicker') return options.nativeFilePicker
      if (name === 'tokenMeter') return options.tokenMeter
      if (name === 'subagents') return subagents
      return undefined
    },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    sessionProjections: {
      async register(registered) {
        definition = registered
        states.set(session.id, registered.init(session.header, 0))
        return {
          stateOf(forSession) {
            let current = states.get(forSession.id)
            if (current === undefined) {
              current = registered.init(forSession.header, forSession.inheritedEventCount ?? 0)
              states.set(forSession.id, current)
            }
            return current
          },
        }
      },
    },
    tools: {
      guard(fn) {
        guard = fn
        return () => {}
      },
      register(tool) {
        tools.set(tool.name, tool)
        return () => { tools.delete(tool.name) }
      },
    },
    effect(fn) {
      const disposer = fn()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    on(name, fn) {
      if (name === 'tools/pre-execute') {
        preExecuteListeners.push(fn)
        return () => {
          const index = preExecuteListeners.indexOf(fn)
          if (index >= 0) preExecuteListeners.splice(index, 1)
        }
      }
      handlers.set(name, fn)
      return () => {}
    },
    logger: {
      info(message) { calls.info.push(message) },
      warn(message) { calls.warn.push(message) },
    },
  }
  await apply(ctx, startConfig)
  savedConfig = startConfig.maxTotalBytes === undefined
    ? {}
    : { maxTotalBytes: startConfig.maxTotalBytes }

  function storedRecords() {
    try {
      return JSON.parse(readFileSync(join(profileDir, 'required-reading', 'records.json'), 'utf8'))
    } catch {
      return { activeSessions: [], sessions: {} }
    }
  }

  function commit(type, data, extra = {}, forAgent = agent) {
    const event = { seq, time: seq + 100, type, data, ...extra }
    seq += 1
    const current = states.get(forAgent.id) ?? definition.init(forAgent.session.header, 0)
    states.set(forAgent.id, definition.apply(current, event))
    return event
  }

  async function preStep(messages, preserveSeries = true, forAgent = agent) {
    const listener = handlers.get('agent/pre-step')
    assert.equal(typeof listener, 'function')
    return listener({
      agent: forAgent,
      messages,
      turn: 1,
      step: 1,
      modelSelection: {},
      signal: new AbortController().signal,
    }, async () => ({
      kind: 'enter',
      messages,
      ...preserveSeries ? { startsRequestSeries: true } : {},
    }))
  }

  async function preExecute(name, args = {}, forAgent = agent) {
    const exec = {
      name,
      arguments: args,
      agent: forAgent,
      signal: new AbortController().signal,
      callId: `test-${name}`,
    }
    let next = async () => ({ kind: 'allow' })
    for (let index = preExecuteListeners.length - 1; index >= 0; index -= 1) {
      const listener = preExecuteListeners[index]
      const downstream = next
      next = () => listener(exec, downstream)
    }
    return next()
  }

  async function http(method, path, body) {
    const pathname = path.split('?')[0]
    const handler = routes.get(pathname)
    assert.equal(typeof handler, 'function')
    const response = await handler(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, body: await response.json() }
  }

  if (options.activate ?? (cwd === root)) {
    const activated = await http('POST', '/api/required-reading.action', {
      action: 'session',
      enabled: true,
      sessionId: agent.id,
    })
    if (activated.status !== 200) throw new Error(`test activation failed: ${JSON.stringify(activated.body)}`)
  }

  return {
    agent,
    session,
    calls,
    get savedConfig() { return savedConfig },
    storedRecords,
    sessionList: (sessionId = agent.id) => storedRecords().sessions?.[sessionId]
      ?? { documents: [], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] },
    get seq() { return seq },
    profileDir,
    guard(exec, forAgent = agent) { return guard({ agent: forAgent, arguments: {}, ...exec }) },
    preStep,
    preExecute,
    commit,
    commitMessage(message, extra = {}, forAgent = agent) {
      return commit('user/message', message, { surfaceOp: 'append', ...extra }, forAgent)
    },
    commitCompaction(type, data = {}, forAgent = agent) {
      return commit(type, data, {}, forAgent)
    },
    getState: (sessionId = agent.id) => http('GET', `/api/required-reading.state?sessionId=${sessionId}`),
    search: (q = '') => http('GET', `/api/required-reading.search?sessionId=${encodeURIComponent(agent.id)}&q=${encodeURIComponent(q)}`),
    pickNative: () => http('POST', '/api/required-reading.pickFiles', { sessionId: agent.id }),
    act: body => http('POST', '/api/required-reading.action', body),
    get toolNames() { return [...tools.keys()] },
    getTool: name => tools.get(name),
    addDocs: (paths, forAgent = agent) => tools.get('required_reading_add').execute({ paths }, { agent: forAgent }),
    setChildPolicy: (args, forAgent = agent) => tools.get('required_reading_child').execute(args, { agent: forAgent }),
    activate: (enabled = true) => http('POST', '/api/required-reading.action', { action: 'session', enabled, sessionId: agent.id }),
    addTopLevel(id = 'session-2') {
      const otherSession = {
        id,
        header: { cwd },
        inheritedEventCount: 0,
      }
      const otherAgent = {
        id,
        session: otherSession,
        status: 'idle',
        followup() {},
        steer() {},
      }
      agents.set(id, otherAgent)
      handlers.get('agent/created')?.({ agent: otherAgent })
      return otherAgent
    },
    addChild(id = 'child-1', childOptions = {}) {
      const parentAgent = childOptions.parent ?? agent
      const parentId = parentAgent.id
      const childName = childOptions.name ?? id
      const childSession = {
        id,
        header: { cwd, parentSession: parentId },
        inheritedEventCount: 0,
      }
      const child = {
        id,
        session: childSession,
        status: 'idle',
        followup() {},
        steer() {},
      }
      agents.set(id, child)
      childNames.set(id, childName)
      handlers.get('agent/created')?.({ agent: child })
      if (childOptions.start !== false) {
        handlers.get('subagent/start')?.({
          id,
          parentSessionId: parentId,
          provider: 'in-process',
          local: true,
          runId: `run-${id}`,
        })
      }
      return child
    },
  }
}

test('new Session is pending; pre-step injects before commit and guard unlocks only after commit', async () => {
  const h = await harness({
    enabled: true,
    projectRoots: [root],
    documents: ['guide.md'],
    maxTotalBytes: 4096,
  })

  const initial = await h.getState()
  assert.equal(initial.status, 200)
  assert.equal(initial.body.session.ready, false)
  assert.equal(initial.body.session.items[0].status, 'pending')
  assert.equal(JSON.stringify(initial.body).includes('guide body one'), false)

  const denied = h.guard({ name: 'bash' })
  assert.equal(denied.info.code, ERROR_CODE)
  assert.match(denied.reason, /guide\.md/u)
  assert.equal(h.guard({ name: 'ask_user_question' }), undefined)

  const input = userMessage('do the work')
  const decision = await h.preStep([input])
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.startsRequestSeries, true)
  assert.equal(decision.messages.length, 2)
  const reading = decision.messages[1]
  assert.equal(reading.source.kind, SOURCE_KIND)
  assert.match(reading.content[0].text, /不要.*回复|不需要单独回复/u)
  assert.ok(reading.content.some(block => block.type === 'text' && block.text === 'guide body one\n'))
  assert.equal(readingGateOf(reading).items.length, 1)

  // Queued into the step is not enough: the guard stays closed until commit.
  assert.equal(h.guard({ name: 'read' }).info.code, ERROR_CODE)
  h.commitMessage(reading)
  assert.equal(h.guard({ name: 'bash' }), undefined)
  const after = await h.getState()
  assert.equal(after.body.session.ready, true)
  assert.equal(after.body.session.items[0].status, 'read')
  assert.equal(after.body.session.items[0].via, 'auto')

  // A ready Session is not re-injected on an ordinary next step.
  const next = await h.preStep([userMessage('next request', 'user-2')])
  assert.equal(next.messages.length, 1)
  assert.equal(next.messages[0].id, 'user-2')
  assert.equal(next.startsRequestSeries, true)
})

test('file change re-locks; re-injection and commit restore readiness', async () => {
  const h = await harness({ enabled: true, projectRoots: [root], documents: ['guide.md'], maxTotalBytes: 4096 })
  const first = await h.preStep([userMessage('first')])
  h.commitMessage(first.messages.at(-1))
  assert.equal(h.guard({ name: 'edit' }), undefined)

  writeFileSync(docPath, 'guide body two\n', 'utf8')
  assert.equal(h.guard({ name: 'edit' }).info.code, ERROR_CODE)
  const stale = await h.getState()
  assert.equal(stale.body.session.items[0].status, 'changed')

  const second = await h.preStep([userMessage('second', 'user-2')])
  assert.equal(second.messages.length, 2)
  assert.ok(second.messages[1].content.some(block => block.type === 'text' && block.text === 'guide body two\n'))
  h.commitMessage(second.messages[1])
  assert.equal(h.guard({ name: 'edit' }), undefined)
})

test('compaction resets the gate and the next pre-step injects current content again', async () => {
  const h = await harness({ enabled: true, projectRoots: [root], documents: ['guide.md'], maxTotalBytes: 4096 })
  const first = await h.preStep([userMessage('first')])
  h.commitMessage(first.messages.at(-1))
  assert.equal(h.guard({ name: 'bash' }), undefined)

  h.commitCompaction('compaction/summary', {})
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
  const afterSummary = await h.getState()
  assert.equal(afterSummary.body.session.items[0].status, 'pending')

  const second = await h.preStep([userMessage('after compaction', 'user-2')])
  assert.equal(second.messages.length, 2)
  assert.equal(second.messages[1].source.kind, SOURCE_KIND)
  h.commitMessage(second.messages[1])
  h.commitCompaction('compaction/end', {})
  // The next ordinary step after the closing marker is checked again.
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
  const third = await h.preStep([userMessage('after end', 'user-3')])
  assert.equal(third.messages.length, 2)
})

test('automatic full compaction re-injects document changes before the next request and re-locks later edits', async () => {
  const h = await harness({ enabled: true, projectRoots: [root], documents: ['guide.md'], maxTotalBytes: 4096 })
  const first = await h.preStep([userMessage('first')])
  const firstReading = h.commitMessage(first.messages.at(-1))
  assert.equal(h.guard({ name: 'bash' }), undefined)

  writeFileSync(docPath, 'guide body changed during automatic compaction\n', 'utf8')
  const compactionId = 'auto-compaction-test'
  h.commitCompaction('compaction/start', { compactionId, turn: 1 })
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE, 'starting compaction clears the old receipt immediately')
  h.commitCompaction('compaction/summary', {
    compactionId,
    shadowedRange: { start: firstReading.seq, end: firstReading.seq },
    shadowedSeqs: [firstReading.seq],
    shadowedTokenCount: 1,
  })
  h.commit('user/message', userMessage('automatic summary replacement', 'auto-summary'), {
    surfaceOp: { op: 'replace', startSeq: firstReading.seq, endSeq: firstReading.seq },
    sourceEventSeqs: [firstReading.seq],
  })
  h.commitCompaction('compaction/end', { compactionId, turn: 1 })

  let state = await h.getState()
  assert.equal(state.body.session.items[0].status, 'pending')
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
  const afterCompaction = await h.preStep([userMessage('continue after auto compaction', 'after-auto')])
  assert.equal(afterCompaction.messages.length, 2)
  assert.ok(afterCompaction.messages[1].content.some(block => block.type === 'text' && block.text === 'guide body changed during automatic compaction\n'))
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE, 'the old receipt stays invalid until the re-injected message commits')
  h.commitMessage(afterCompaction.messages[1])
  assert.equal(h.guard({ name: 'bash' }), undefined)

  writeFileSync(docPath, 'guide body changed again after automatic compaction\n', 'utf8')
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
  state = await h.getState()
  assert.equal(state.body.session.items[0].status, 'changed')
  const afterChange = await h.preStep([userMessage('continue after file change', 'after-change')])
  assert.equal(afterChange.messages.length, 2)
  assert.ok(afterChange.messages[1].content.some(block => block.type === 'text' && block.text === 'guide body changed again after automatic compaction\n'))
  h.commitMessage(afterChange.messages[1])
  assert.equal(h.guard({ name: 'bash' }), undefined)
})

test('manual full compaction follows the same receipt invalidation and document-change refresh', async () => {
  const h = await harness({ enabled: true, projectRoots: [root], documents: ['guide.md'], maxTotalBytes: 4096 })
  const first = await h.preStep([userMessage('first')])
  const firstReading = h.commitMessage(first.messages.at(-1))
  writeFileSync(docPath, 'guide body changed during manual compaction\n', 'utf8')
  const compactionId = 'manual-compaction-test'
  const sourceCommandId = 'command-compact-test'

  h.commitCompaction('compaction/start', { compactionId, sourceCommandId, turn: null })
  h.commitCompaction('compaction/summary', {
    compactionId,
    sourceCommandId,
    shadowedRange: { start: firstReading.seq, end: firstReading.seq },
    shadowedSeqs: [firstReading.seq],
    shadowedTokenCount: 1,
  })
  h.commit('user/message', userMessage('manual summary replacement', 'manual-summary'), {
    surfaceOp: { op: 'replace', startSeq: firstReading.seq, endSeq: firstReading.seq },
    sourceEventSeqs: [firstReading.seq],
  })
  h.commitCompaction('compaction/end', { compactionId, sourceCommandId, turn: null })

  assert.equal((await h.getState()).body.session.items[0].status, 'pending')
  const afterCompaction = await h.preStep([userMessage('continue after manual compaction', 'after-manual')])
  assert.equal(afterCompaction.messages.length, 2)
  assert.ok(afterCompaction.messages[1].content.some(block => block.type === 'text' && block.text === 'guide body changed during manual compaction\n'))
  h.commitMessage(afterCompaction.messages[1])
  assert.equal(h.guard({ name: 'bash' }), undefined)

  writeFileSync(docPath, 'guide body changed again after manual compaction\n', 'utf8')
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
  assert.equal((await h.getState()).body.session.items[0].status, 'changed')
  const afterChange = await h.preStep([userMessage('one more manual request', 'manual-after-change')])
  assert.ok(afterChange.messages[1].content.some(block => block.type === 'text' && block.text === 'guide body changed again after manual compaction\n'))
  h.commitMessage(afterChange.messages[1])
  assert.equal(h.guard({ name: 'bash' }), undefined)
})

test('pruning an unrelated tool result keeps reading receipts and does not inject duplicate copies', async () => {
  const h = await harness({ documents: ['guide.md'], maxTotalBytes: 4096 })
  const oldTool = h.commit('tool/result', {}, { surfaceOp: 'append' })
  const first = await h.preStep([userMessage('first')])
  const readingEvent = h.commitMessage(first.messages[1])
  assert.equal(h.guard({ name: 'bash' }), undefined)

  // The DSH tool-result pruner shadow-prices a tool/result and replaces only
  // that surface node. The reading message is outside its replaced range.
  h.commitCompaction('compaction/prune', {
    shadowedRange: { start: oldTool.seq, end: oldTool.seq },
    shadowedSeqs: [oldTool.seq],
    shadowedTokenCount: 123,
  })
  h.commit('tool/result', {}, {
    surfaceOp: { op: 'replace', startSeq: oldTool.seq, endSeq: oldTool.seq },
    sourceEventSeqs: [oldTool.seq],
  })
  assert.equal((await h.getState()).body.session.items[0].status, 'read')
  assert.equal(h.guard({ name: 'bash' }), undefined)
  const next = await h.preStep([userMessage('next task', 'after-prune')])
  assert.deepEqual(next.messages.map(message => message.id), ['after-prune'])

  // Replacing the reading message itself still removes its receipt and locks.
  h.commit('user/message', userMessage('summary replacement', 'replacement'), {
    surfaceOp: { op: 'replace', startSeq: readingEvent.seq, endSeq: readingEvent.seq },
    sourceEventSeqs: [readingEvent.seq],
  })
  assert.equal((await h.getState()).body.session.items[0].status, 'pending')
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
})

test('project root comes automatically from the DSH workspace owning the current Session', async () => {
  const nested = join(root, 'nested-workspace')
  mkdirSync(nested, { recursive: true })
  let resolvedSessionId
  const workspaceRegistry = {
    resolveBySession(sessionId) {
      resolvedSessionId = sessionId
      return { defaultEnvironmentId: 'environment-1' }
    },
    environments: {
      mainDirectory(environmentId) {
        assert.equal(environmentId, 'environment-1')
        return root
      },
    },
  }
  const h = await harness({
    documents: ['guide.md'],
    maxTotalBytes: 4096,
  }, nested, { activate: false, workspaceRegistry })
  const state = await h.getState()
  assert.equal(state.body.session.scopeKind, 'project')
  assert.equal(state.body.session.projectRoot.configuredRoot.toLowerCase(), root.toLowerCase())
  assert.equal(state.body.session.projectRoot.realRoot.toLowerCase(), root.toLowerCase())
  assert.equal(resolvedSessionId, h.agent.id)
  assert.equal(state.body.config.projectRoots, undefined)
  assert.equal(state.body.session.items[0].configuredPath, 'guide.md')
})

test('Session switch is off by default and only an explicit on makes injection, blocking, force and add effective', async () => {
  const h = await harness({
    projectRoots: [root],
    documents: ['guide.md'],
    maxTotalBytes: 4096,
  }, root, { activate: false })

  let state = await h.getState()
  assert.equal(state.body.session.active, false)
  assert.equal(state.body.session.blocking, false)
  assert.equal(state.body.sessionSwitchStorage, true)
  assert.equal(h.guard({ name: 'bash' }), undefined)
  const idleDecision = await h.preStep([userMessage('hi')])
  assert.equal(idleDecision.messages.length, 1)
  const key = state.body.session.items[0].key
  assert.equal((await h.act({ action: 'force', key, sessionId: h.agent.id })).status, 409)
  await assert.rejects(() => h.addDocs(['guide.md']), /没有打开/u)
  assert.equal(h.calls.followup.length + h.calls.steer.length, 0)
  assert.equal(h.calls.edits.length, 0)

  const on = await h.activate(true)
  assert.equal(on.status, 200)
  assert.equal(on.body.persisted, true)
  state = await h.getState()
  assert.equal(state.body.session.active, true)
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
  const decision = await h.preStep([userMessage('work', 'after-on')])
  assert.equal(decision.messages.length, 2)
  h.commitMessage(decision.messages[1])
  assert.equal(h.guard({ name: 'bash' }), undefined)

  const off = await h.activate(false)
  assert.equal(off.status, 200)
  state = await h.getState()
  assert.equal(state.body.session.active, false)
  assert.equal(h.guard({ name: 'bash' }), undefined)
  const offDecision = await h.preStep([userMessage('next', 'after-off')])
  assert.equal(offDecision.messages.length, 1)
  assert.equal((await h.act({ action: 'force', key, sessionId: h.agent.id })).status, 409)
  await assert.rejects(() => h.addDocs(['guide.md']), /没有打开/u)
})

test('Session switches persist across plugin reloads but a new Session defaults off', async () => {
  const first = await harness({
    projectRoots: [root],
    documents: ['guide.md'],
    maxTotalBytes: 4096,
  }, root, { activate: false })
  assert.equal((await first.activate(true)).status, 200)
  const sameProfile = first.profileDir

  const reloaded = await harness({
    projectRoots: [root],
    documents: ['guide.md'],
    maxTotalBytes: 4096,
  }, root, { activate: false, profileDir: sameProfile })
  const reloadedState = await reloaded.getState()
  assert.equal(reloadedState.body.session.active, true)
  assert.equal(reloaded.guard({ name: 'bash' }).info.code, ERROR_CODE)

  const freshProfile = await harness({
    projectRoots: [root],
    documents: ['guide.md'],
    maxTotalBytes: 4096,
  }, root, { activate: false })
  assert.equal((await freshProfile.getState()).body.session.active, false)
  assert.equal(freshProfile.guard({ name: 'bash' }), undefined)
})

test('the main Session switch follows every descendant and a child cannot toggle independently', async () => {
  const h = await harness({
    projectRoots: [root],
    documents: ['guide.md'],
    maxTotalBytes: 4096,
  }, root, { activate: false })
  assert.equal((await h.getState()).body.session.active, false)
  const child = h.addChild('child-1')
  const grandchild = h.addChild('grandchild-1', { parent: child })
  assert.equal((await h.getState(child.id)).body.session.active, false)
  assert.equal((await h.getState(grandchild.id)).body.session.active, false)
  assert.equal((await h.getState(child.id)).body.session.isSubagent, true)
  assert.equal((await h.getState(grandchild.id)).body.session.rootSessionId, h.agent.id)
  assert.equal((await h.activate(true)).status, 200)
  assert.equal((await h.getState()).body.session.active, true)
  assert.equal((await h.getState(child.id)).body.session.active, true)
  assert.equal((await h.getState(grandchild.id)).body.session.active, true)
  const enabledChild = await h.act({ action: 'session', enabled: true, sessionId: child.id })
  assert.equal(enabledChild.status, 409)
  assert.match(enabledChild.body.error, /跟随主会话统一开关/u)
  const disabledChild = await h.act({ action: 'session', enabled: false, sessionId: child.id })
  assert.equal(disabledChild.status, 409)
  assert.equal((await h.activate(false)).status, 200)
  assert.equal((await h.getState()).body.session.active, false)
  assert.equal((await h.getState(child.id)).body.session.active, false)
  assert.equal((await h.getState(grandchild.id)).body.session.active, false)
  assert.equal((await h.activate(true)).status, 200)
  assert.equal((await h.getState(child.id)).body.session.active, true)
  assert.equal((await h.getState(grandchild.id)).body.session.active, true)
})

test('force reading sends a no-reply reading message and counts after commit', async () => {
  const h = await harness({ enabled: true, projectRoots: [root], documents: ['guide.md'], maxTotalBytes: 4096 })
  const before = await h.getState()
  const key = before.body.session.items[0].key

  const idle = await h.act({ action: 'force', key, sessionId: h.agent.id })
  assert.equal(idle.status, 200)
  assert.equal(idle.body.delivery, 'followup')
  assert.equal(h.calls.followup.length, 1)
  const message = h.calls.followup[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, SOURCE_KIND)
  assert.match(message.content[0].text, /不需要回复/u)
  assert.ok(message.content.some(block => block.type === 'text' && block.text === 'guide body one\n'))
  assert.equal(readingGateOf(message).forced, true)

  const stillPending = await h.getState()
  assert.equal(stillPending.body.session.items[0].status, 'pending')
  h.commitMessage(message)
  const after = await h.getState()
  assert.equal(after.body.session.items[0].status, 'read')
  assert.equal(after.body.session.items[0].via, 'force')

  h.agent.status = 'running'
  const running = await h.act({ action: 'force', all: true, sessionId: h.agent.id })
  assert.equal(running.status, 200)
  assert.equal(running.body.delivery, 'steer')
  assert.equal(h.calls.steer.length, 1)
  assert.equal(h.calls.followup.length, 1)
})

test('unreadable documents are never sent and report a clear failure', async () => {
  const h = await harness({
    enabled: true,
    projectRoots: [root],
    documents: ['missing.md', 'guide.md'],
    maxTotalBytes: 4096,
  })
  let before = await h.getState()
  const missing = before.body.session.items.find(item => item.configuredPath === 'missing.md')
  assert.equal(missing.status, 'unreadable')
  assert.equal(missing.code, 'missing')

  const one = await h.act({ action: 'force', key: missing.key, sessionId: h.agent.id })
  assert.equal(one.status, 409)
  assert.match(one.body.error, /不能发送/u)
  const all = await h.act({ action: 'force', all: true, sessionId: h.agent.id })
  assert.equal(all.status, 409)
  assert.match(all.body.error, /不可读/u)
  assert.equal(h.calls.followup.length + h.calls.steer.length, 0)

  // The readable missing item is still delivered; the unreadable one keeps the gate shut.
  const decision = await h.preStep([userMessage('go')])
  assert.equal(decision.messages.length, 2)
  assert.equal(readingGateOf(decision.messages[1]).items.length, 1)
  h.commitMessage(decision.messages[1])
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)
})

test('user documents add and remove immediately in the current Session; limit uses its own config save', async () => {
  const h = await harness({ documents: [], maxTotalBytes: 4096 })
  const added = await h.act({ action: 'addUser', path: 'guide.md', sessionId: h.agent.id })
  assert.equal(added.status, 200)
  assert.equal(added.body.added.length, 1)
  assert.equal(added.body.added[0].toLowerCase(), join(root, 'guide.md').toLowerCase())
  assert.equal(h.sessionList().documents.length, 1)
  assert.equal('documents' in h.savedConfig, false)

  const duplicate = await h.act({ action: 'addUser', path: 'guide.md', sessionId: h.agent.id })
  assert.equal(duplicate.status, 200)
  assert.deepEqual(duplicate.body.added, [])
  assert.equal(duplicate.body.skipped.length, 1)
  assert.equal(h.sessionList().documents.length, 1)

  const outsideAdd = await h.act({ action: 'addUser', path: join(outside, 'not-in-project.md'), sessionId: h.agent.id })
  assert.equal(outsideAdd.status, 422)
  assert.match(outsideAdd.body.error, /不在当前项目根目录内/u)
  writeFileSync(join(root, 'bad.md'), Buffer.from('a\0b'))
  const binaryAdd = await h.act({ action: 'addUser', path: 'bad.md', sessionId: h.agent.id })
  assert.equal(binaryAdd.status, 422)
  assert.match(binaryAdd.body.error, /空字节/u)

  const invalidLimit = await h.act({ action: 'saveLimit', maxTotalBytes: 100, sessionId: h.agent.id })
  assert.equal(invalidLimit.status, 422)
  const savedLimit = await h.act({ action: 'saveLimit', maxTotalBytes: 8192, sessionId: h.agent.id })
  assert.equal(savedLimit.status, 200)
  assert.equal(h.savedConfig.maxTotalBytes, 8192)

  const reloaded = await harness({ ...h.savedConfig }, root, { profileDir: h.profileDir })
  const state = await reloaded.getState()
  const key = state.body.session.items[0].key
  assert.equal(state.body.session.items[0].origin, 'user')
  const removed = await reloaded.act({ action: 'removeUser', sessionId: reloaded.agent.id, key })
  assert.equal(removed.status, 200)
  assert.deepEqual(reloaded.sessionList().documents, [])
})

test('pasted paths import atomically into the user list with dedupe, reactivation, promotion, and per-line skips', async () => {
  writeFileSync(join(root, 'paste-a.md'), 'paste A\n', 'utf8')
  writeFileSync(join(root, 'paste b.md'), 'paste B\n', 'utf8')
  writeFileSync(join(root, 'paste-disabled.md'), 'paste disabled\n', 'utf8')
  writeFileSync(join(root, 'paste-agent.md'), 'paste agent\n', 'utf8')
  const h = await harness({ documents: ['guide.md', 'paste-disabled.md'], maxTotalBytes: 8192 })
  let state = (await h.getState()).body.session
  const disabledKey = state.items.find(item => basename(item.displayPath) === 'paste-disabled.md').key
  assert.equal((await h.act({ action: 'setDocumentDisabled', sessionId: h.agent.id, key: disabledKey, disabled: true })).status, 200)
  assert.equal((await h.addDocs(['paste-agent.md'])).added.length, 1)
  assert.deepEqual(h.sessionList().agentDocuments.map(value => basename(value)), ['paste-agent.md'])

  const text = [
    JSON.stringify('paste-a.md'),
    '',
    "  'paste b.md'  ",
    'paste-a.md',
    'paste-disabled.md',
    'guide.md',
    'paste-agent.md',
    'missing-paste.md',
    JSON.stringify(join(outside, 'not-in-project.md')),
  ].join('\r\n')
  const imported = await h.act({ action: 'importUserPaths', sessionId: h.agent.id, text })
  assert.equal(imported.status, 200)
  assert.equal(imported.body.ok, true)
  assert.deepEqual(imported.body.added.map(value => basename(value)), ['paste-a.md', 'paste b.md', 'paste-agent.md'])
  assert.deepEqual(imported.body.reactivated.map(value => basename(value)), ['paste-disabled.md'])
  assert.equal(imported.body.skipped.length, 4)
  assert.match(imported.body.skipped.join('\n'), /missing-paste\.md.*文件不存在/u)
  assert.match(imported.body.skipped.join('\n'), /not-in-project\.md.*不在当前项目根目录内/u)
  const stored = h.sessionList()
  assert.deepEqual(stored.documents.map(value => basename(value)), ['guide.md', 'paste-disabled.md', 'paste-a.md', 'paste b.md', 'paste-agent.md'])
  assert.deepEqual(stored.agentDocuments, [], 'the former agent addition is promoted to the user list')
  assert.deepEqual(stored.disabledDocuments, [], 'the pasted disabled user document is reactivated')

  state = (await h.getState()).body.session
  const byName = new Map(state.items.map(item => [basename(item.displayPath), item]))
  assert.equal(byName.get('paste-disabled.md').disabled, false)
  assert.equal(byName.get('paste-disabled.md').status, 'pending')
  assert.equal(byName.get('paste-agent.md').origin, 'user')
  assert.equal(byName.has('missing-paste.md'), false)
  assert.equal(byName.has('not-in-project.md'), false)

  const beforeInvalid = JSON.stringify(h.sessionList())
  const invalidOnly = await h.act({ action: 'importUserPaths', sessionId: h.agent.id, text: '\nmissing-only.md\n' })
  assert.equal(invalidOnly.status, 200)
  assert.deepEqual(invalidOnly.body.added, [])
  assert.deepEqual(invalidOnly.body.reactivated, [])
  assert.equal(invalidOnly.body.skipped.length, 1)
  assert.equal(JSON.stringify(h.sessionList()), beforeInvalid, 'an all-invalid paste leaves the Session unchanged')
  const empty = await h.act({ action: 'importUserPaths', sessionId: h.agent.id, text: ' \r\n\n' })
  assert.equal(empty.status, 422)
  assert.match(empty.body.error, /至少一个文档路径/u)
  const tooMany = await h.act({ action: 'importUserPaths', sessionId: h.agent.id, text: 'guide.md\n'.repeat(201) })
  assert.equal(tooMany.status, 422)
  assert.match(tooMany.body.error, /最多导入 200/u)
  const wrongType = await h.act({ action: 'importUserPaths', sessionId: h.agent.id, text: 42 })
  assert.equal(wrongType.status, 400)
})

test('agent supplement tool adds only new readable documents and marks them as agent origin', async () => {
  const extraPath = join(root, 'extra.md')
  writeFileSync(extraPath, 'extra body\n', 'utf8')
  const h = await harness({
    enabled: true,
    projectRoots: [root],
    documents: ['guide.md'],
    agentDocuments: [],
    maxTotalBytes: 8192,
  })
  assert.ok(h.toolNames.includes('required_reading_add'))
  const tool = h.getTool('required_reading_add')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['paths'])
  assert.equal(tool.parameters.properties.paths.type, 'array')
  assert.equal(h.guard({ name: 'required_reading_add' }), undefined)

  const added = await h.addDocs(['extra.md'])
  assert.equal(added.added.length, 1)
  assert.equal(added.added[0].toLowerCase(), extraPath.toLowerCase())
  assert.deepEqual(added.skipped, [])
  assert.equal(h.sessionList().documents.length, 1)
  assert.equal(h.sessionList().documents[0], 'guide.md')
  assert.equal(h.sessionList().agentDocuments.length, 1)
  assert.equal(h.sessionList().agentDocuments[0].toLowerCase(), extraPath.toLowerCase())

  const duplicate = await h.addDocs(['extra.md', 'guide.md', 'extra.md'])
  assert.deepEqual(duplicate.added, [])
  assert.equal(duplicate.skipped.length, 3)
  assert.match(duplicate.skipped.join('\n'), /已由用户指定/u)
  assert.match(duplicate.skipped.join('\n'), /已由 Agent 补充过/u)

  const next = await harness({ ...h.savedConfig }, root, { profileDir: h.profileDir })
  const state = await next.getState()
  const items = state.body.session.items
  assert.equal(items.find(item => item.configuredPath === 'guide.md').origin, 'user')
  assert.equal(items.find(item => item.configuredPath.toLowerCase().endsWith('extra.md')).origin, 'agent')
  assert.equal(items.filter(item => item.key === items.find(entry => entry.origin === 'agent').key).length, 1)
  const decision = await next.preStep([userMessage('go', 'after-add')])
  assert.equal(decision.messages.length, 3)
  const readings = decision.messages.slice(1)
  assert.deepEqual(readings.map(message => readingGateOf(message).items.length), [1, 1])
  const bodies = readings.flatMap(message => message.content.map(block => block.type === 'text' ? block.text : ''))
  assert.ok(bodies.includes('guide body one\n'))
  assert.ok(bodies.includes('extra body\n'))
})

test('agent supplement cannot add invalid or escaping paths and never removes user paths', async () => {
  const h = await harness({
    enabled: true,
    projectRoots: [root],
    documents: ['guide.md'],
    agentDocuments: [],
    maxTotalBytes: 8192,
  })
  const before = structuredClone(h.sessionList())
  await assert.rejects(() => h.addDocs(['missing.md']), /文件不存在/u)
  await assert.rejects(() => h.addDocs(['../outside.md']), /不在当前项目根目录内/u)
  await assert.rejects(() => h.addDocs(['.env.local']), /密钥或环境凭据/u)
  assert.deepEqual(h.sessionList(), before)

  const tool = h.getTool('required_reading_add')
  assert.equal(JSON.stringify(tool).includes('remove'), false)
  assert.deepEqual(Object.keys(tool.parameters.properties), ['paths'])
  await assert.rejects(() => h.addDocs([]), /1 到 20/u)
})

test('adding a former agent addition promotes it to user-specified and preserves other projects agent additions', async () => {
  const extraPath = join(root, 'extra.md')
  const otherProjectDoc = join(outside, 'other-project.md')
  writeFileSync(extraPath, 'extra body\n', 'utf8')
  writeFileSync(otherProjectDoc, 'belongs elsewhere\n', 'utf8')
  const h = await harness({
    documents: ['guide.md'],
    agentDocuments: [extraPath, otherProjectDoc],
    maxTotalBytes: 8192,
  })
  let state = await h.getState()
  assert.equal(state.body.session.items.length, 2)
  assert.equal(state.body.session.items.find(item => item.relativePath === 'extra.md').origin, 'agent')
  assert.equal(state.body.session.items.some(item => item.relativePath.includes('other-project')), false)
  assert.equal(h.sessionList().agentDocuments.length, 2)

  const merged = await h.act({ action: 'addUser', path: extraPath, sessionId: h.agent.id })
  assert.equal(merged.status, 200)
  assert.equal(h.sessionList().documents.length, 2)
  assert.equal(h.sessionList().documents[1].toLowerCase(), extraPath.toLowerCase())
  assert.deepEqual(h.sessionList().agentDocuments, [otherProjectDoc])

  // The merged user entry owns the requirement; a later reload shows it once.
  const reloaded = await harness({ ...h.savedConfig }, root, { profileDir: h.profileDir })
  state = await reloaded.getState()
  assert.equal(state.body.session.items.filter(item => item.relativePath === 'extra.md').length, 1)
  assert.equal(state.body.session.items.find(item => item.relativePath === 'extra.md').origin, 'user')
})

test('user can remove an agent addition but cannot remove a user path through that action', async () => {
  const extraPath = join(root, 'extra.md')
  writeFileSync(extraPath, 'extra body\n', 'utf8')
  const h = await harness({ documents: ['guide.md'], agentDocuments: [extraPath], maxTotalBytes: 8192 })
  let state = await h.getState()
  const agentItem = state.body.session.items.find(item => item.origin === 'agent')
  const userItem = state.body.session.items.find(item => item.origin === 'user')
  assert.ok(agentItem && userItem)

  const forbidden = await h.act({ action: 'removeAgent', sessionId: h.agent.id, key: userItem.key })
  assert.equal(forbidden.status, 404)
  assert.match(forbidden.body.error, /不是当前项目的 Agent 补充文档/u)
  assert.equal(h.sessionList().documents.length, 1)
  const forbiddenUser = await h.act({ action: 'removeUser', sessionId: h.agent.id, key: agentItem.key })
  assert.equal(forbiddenUser.status, 404)
  assert.match(forbiddenUser.body.error, /不是当前项目的用户指定文档/u)

  const removed = await h.act({ action: 'removeAgent', sessionId: h.agent.id, key: agentItem.key })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)
  assert.deepEqual(h.sessionList().agentDocuments, [])
  assert.equal(h.sessionList().documents.length, 1)
  const reloaded = await harness({ ...h.savedConfig }, root, { profileDir: h.profileDir })
  state = await reloaded.getState()
  assert.equal(state.body.session.items.every(item => item.origin === 'user'), true)
})

test('file lookup proxy uses DSH fileReferences candidates and reports addable, configured and agent-added files', async () => {
  const extraPath = join(root, 'extra.md')
  writeFileSync(extraPath, 'extra body\n', 'utf8')
  writeFileSync(join(root, 'pick.txt'), 'pick me\n', 'utf8')
  writeFileSync(join(root, 'binary.md'), Buffer.from('a\0b'))
  writeFileSync(join(root, '.env.local'), 'TOKEN=secret\n', 'utf8')
  mkdirSync(join(root, 'pick-folder'), { recursive: true })
  const calls = []
  const fileReferences = {
    async list(agent, query, signal) {
      calls.push({ agent, query, signal })
      return [
        { path: 'pick.txt', kind: 'file' },
        { path: 'guide.md', kind: 'file' },
        { path: 'extra.md', kind: 'file' },
        { path: 'pick-folder', kind: 'directory' },
        { path: '../outside.md', kind: 'file' },
        { path: '.env.local', kind: 'file' },
        { path: 'binary.md', kind: 'file' },
      ]
    },
  }
  const h = await harness({
    projectRoots: [root],
    documents: ['guide.md'],
    agentDocuments: [extraPath],
    maxTotalBytes: 8192,
  }, root, { activate: false, fileReferences })
  const before = structuredClone(h.savedConfig)
  const found = await h.search('pick')
  assert.equal(found.status, 200)
  assert.equal(found.body.ok, true)
  assert.equal(found.body.query, 'pick')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agent, h.agent)
  assert.equal(calls[0].query, 'pick')
  assert.equal(calls[0].signal instanceof AbortSignal, true)

  const items = found.body.items
  const pick = items.find(item => item.path === 'pick.txt')
  assert.equal(pick.kind, 'file')
  assert.equal(pick.selectable, true)
  assert.equal(pick.alreadyConfigured, false)
  assert.equal(pick.alreadyAgent, false)
  assert.equal(pick.addPath.toLowerCase(), join(root, 'pick.txt').toLowerCase())

  const user = items.find(item => item.path === 'guide.md')
  assert.equal(user.alreadyConfigured, true)
  const agentAdded = items.find(item => item.path === 'extra.md')
  assert.equal(agentAdded.alreadyAgent, true)
  const folder = items.find(item => item.path === 'pick-folder')
  assert.equal(folder.kind, 'directory')
  assert.equal(folder.action, 'drill')
  const binary = items.find(item => item.path === 'binary.md')
  assert.equal(binary.selectable, false)
  assert.match(binary.reason, /空字节/u)

  assert.equal(items.some(item => item.path === '../outside.md'), false)
  assert.equal(items.some(item => item.path === '.env.local'), false)
  assert.equal((await h.getState()).body.session.active, false)
  assert.deepEqual(h.savedConfig, before)
})

test('file lookup proxy explains missing DSH file-reference support', async () => {
  const h = await harness({ documents: ['guide.md'], maxTotalBytes: 4096 }, root, { activate: false })
  const missingService = await h.search('guide')
  assert.equal(missingService.status, 503)
  assert.match(missingService.body.error, /fileReferences/u)
})

test('native file dialog fallback adds selected files, reports cancel, and surfaces a dialog error', async () => {
  const selectedPath = join(root, 'native-pick.md')
  writeFileSync(selectedPath, 'picked from native dialog\n', 'utf8')
  let initialDirectory
  const h = await harness({
    documents: [],
    maxTotalBytes: 8192,
  }, root, {
    activate: false,
    nativeFilePicker: async (directory) => {
      initialDirectory = directory
      return [selectedPath]
    },
  })
  const picked = await h.pickNative()
  assert.equal(picked.status, 200)
  assert.equal(picked.body.ok, true)
  assert.equal(picked.body.cancelled, false)
  assert.equal(picked.body.added.length, 1)
  assert.equal(initialDirectory.toLowerCase(), root.toLowerCase())
  assert.equal(h.sessionList().documents.length, 1)
  assert.equal(h.sessionList().documents[0].toLowerCase(), selectedPath.toLowerCase())

  const cancelled = await harness({
    documents: [],
    maxTotalBytes: 8192,
  }, root, { activate: false, nativeFilePicker: async () => [] })
  const cancelledResult = await cancelled.pickNative()
  assert.equal(cancelledResult.status, 200)
  assert.equal(cancelledResult.body.cancelled, true)
  assert.deepEqual(cancelled.sessionList().documents, [])

  const failed = await harness({
    documents: [],
    maxTotalBytes: 8192,
  }, root, { activate: false, nativeFilePicker: async () => { throw new Error('dialog crashed') } })
  const failedResult = await failed.pickNative()
  assert.equal(failedResult.status, 500)
  assert.match(failedResult.body.error, /dialog crashed/u)
})

test('a missing user document can still be removed by its key', async () => {
  const removable = join(root, 'removable.md')
  writeFileSync(removable, 'remove me\n', 'utf8')
  const h = await harness({ documents: [removable], maxTotalBytes: 4096 })
  let state = await h.getState()
  const key = state.body.session.items[0].key
  rmSync(removable)
  state = await h.getState()
  assert.equal(state.body.session.items[0].status, 'unreadable')
  const removed = await h.act({ action: 'removeUser', sessionId: h.agent.id, key })
  assert.equal(removed.status, 200)
  assert.deepEqual(h.sessionList().documents, [])
})

test('disabling keeps a document listed and blocks duplicates without injecting or blocking tools', async () => {
  const h = await harness({ documents: ['guide.md'], maxTotalBytes: 4096 })
  let state = await h.getState()
  const key = state.body.session.items[0].key
  assert.equal(h.guard({ name: 'bash' }).info.code, ERROR_CODE)

  const disabled = await h.act({ action: 'setDocumentDisabled', sessionId: h.agent.id, key, disabled: true })
  assert.equal(disabled.status, 200)
  assert.deepEqual(h.sessionList().disabledDocuments, [key])
  assert.equal(h.sessionList().documents.length, 1)

  const h2 = await harness({ ...h.savedConfig }, root, { profileDir: h.profileDir })
  state = await h2.getState()
  assert.equal(state.body.session.items.length, 1)
  assert.equal(state.body.session.items[0].status, 'disabled')
  assert.equal(state.body.session.items[0].disabled, true)
  assert.equal(state.body.session.requiredCount, 0)
  assert.equal(state.body.session.disabledCount, 1)
  assert.equal(state.body.session.missingCount, 0)
  assert.equal(state.body.session.ready, true)
  assert.equal(h2.guard({ name: 'bash' }), undefined)
  const decision = await h2.preStep([userMessage('no injection', 'disabled-turn')])
  assert.equal(decision.messages.length, 1)
  const duplicateAdd = await h2.addDocs(['guide.md'])
  assert.deepEqual(duplicateAdd.added, [])
  assert.match(duplicateAdd.skipped.join('\n'), /已由用户指定/u)
  assert.deepEqual(h2.sessionList().agentDocuments, [])
  const forceAll = await h2.act({ action: 'force', all: true, sessionId: h2.agent.id })
  assert.equal(forceAll.status, 409)
  assert.match(forceAll.body.error, /没有启用的必读文档/u)

  const enabled = await h2.act({ action: 'setDocumentDisabled', sessionId: h2.agent.id, key, disabled: false })
  assert.equal(enabled.status, 200)
  assert.deepEqual(h2.sessionList().disabledDocuments, [])
  const h3 = await harness({ ...h2.savedConfig }, root, { profileDir: h.profileDir })
  state = await h3.getState()
  assert.equal(state.body.session.items[0].status, 'pending')
  assert.equal(h3.guard({ name: 'bash' }).info.code, ERROR_CODE)

  const removed = await h2.act({ action: 'setDocumentDisabled', sessionId: h2.agent.id, key, disabled: true })
  assert.equal(removed.status, 200)
  const removal = await h2.act({ action: 'removeUser', sessionId: h2.agent.id, key })
  assert.equal(removal.status, 200)
  assert.deepEqual(h2.sessionList().documents, [])
  assert.deepEqual(h2.sessionList().disabledDocuments, [])
})

test('top-level Sessions in one profile and project keep independent document lists', async () => {
  const otherPath = join(root, 'other-task.md')
  writeFileSync(otherPath, 'other task body\n', 'utf8')
  const h = await harness({ documents: ['guide.md'], maxTotalBytes: 4096 }, root, { sessionId: 'session-a' })
  const other = h.addTopLevel('session-b')

  let stateB = await h.getState('session-b')
  assert.equal(stateB.body.session.items.length, 0)
  assert.equal(stateB.body.session.active, false)
  assert.deepEqual(h.sessionList('session-b').documents, [])
  assert.equal(h.sessionList('session-a').documents.length, 1)

  const enabledB = await h.act({ action: 'session', enabled: true, sessionId: 'session-b' })
  assert.equal(enabledB.status, 200)
  assert.equal(h.guard({ name: 'bash' }, other), undefined)
  const addedB = await h.act({ action: 'addUser', path: 'other-task.md', sessionId: 'session-b' })
  assert.equal(addedB.status, 200)
  assert.equal(h.sessionList('session-b').documents.length, 1)
  assert.equal(h.sessionList('session-b').documents[0].toLowerCase(), otherPath.toLowerCase())
  assert.equal(h.sessionList('session-a').documents.length, 1)
  assert.equal(h.sessionList('session-a').documents[0], 'guide.md')
  assert.equal(h.guard({ name: 'bash' }, other).info.code, ERROR_CODE)

  const stateA = await h.getState('session-a')
  stateB = await h.getState('session-b')
  assert.deepEqual(stateA.body.session.items.map(item => item.relativePath), ['guide.md'])
  assert.deepEqual(stateB.body.session.items.map(item => item.relativePath), ['other-task.md'])
  const deniedA = h.guard({ name: 'bash' })
  assert.match(deniedA.reason, /guide\.md/u)
  assert.doesNotMatch(deniedA.reason, /other-task\.md/u)

  const records = h.storedRecords()
  assert.equal(records.version, 4)
  assert.equal(records.legacyListsMigrated, true)
  assert.deepEqual(Object.keys(records.sessions).sort(), ['session-a', 'session-b'])
  assert.ok(records.activeSessions.includes('session-a'))
  assert.ok(records.activeSessions.includes('session-b'))

  const reloaded = await harness({ ...h.savedConfig }, root, { profileDir: h.profileDir, sessionId: 'session-a' })
  assert.deepEqual(reloaded.sessionList('session-a').documents, ['guide.md'])
  assert.equal(reloaded.sessionList('session-b').documents.length, 1)
  assert.equal(reloaded.sessionList('session-b').documents[0].toLowerCase(), otherPath.toLowerCase())
})

test('children follow the root switch automatically without a mandatory spawn decision', async () => {
  const h = await harness({ documents: ['guide.md'], maxTotalBytes: 4096 }, root)
  assert.equal((await h.getState()).body.session.active, true)
  assert.equal(h.guard({ name: 'required_reading_child' }).info.code, ERROR_CODE)
  assert.equal(h.guard({ name: 'subagent', arguments: {} }).info.code, ERROR_CODE)
  const parentReading = await h.preStep([userMessage('read parent docs', 'parent-first')])
  h.commitMessage(parentReading.messages[1])
  assert.equal(h.guard({ name: 'required_reading_child' }), undefined)

  const allowed = await h.preExecute('subagent', { name: 'unplanned', description: 'work', prompt: 'do the work' }, h.agent)
  assert.equal(allowed.kind, 'allow')
  const allowedFork = await h.preExecute('subagent_fork', { name: 'also-unplanned', description: 'work', prompt: 'fork' }, h.agent)
  assert.equal(allowedFork.kind, 'allow')

  const child = h.addChild('child-auto', { name: 'unplanned' })
  let childState = await h.getState(child.id)
  assert.equal(childState.body.session.active, true)
  assert.equal(childState.body.session.isSubagent, true)
  assert.equal(childState.body.session.rootSessionId, h.agent.id)
  assert.deepEqual(childState.body.session.items, [])
  assert.equal(childState.body.session.ready, true)
  assert.equal(h.guard({ name: 'bash' }, child), undefined)
  assert.deepEqual(h.sessionList(child.id), { documents: [], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] })
  assert.equal(h.calls.warn.some(message => message.includes('without a required_reading_child decision')), false)

  // Turning a shared requirement on after the child already exists must apply
  // to that child's next step without giving it any local list entry.
  const guideKey = (await h.getState()).body.session.items[0].key
  assert.equal((await h.act({ action: 'setDocumentSubagentRequired', sessionId: h.agent.id, key: guideKey, required: true })).status, 200)
  assert.deepEqual(h.sessionList(child.id).agentDocuments, [])
  childState = await h.getState(child.id)
  assert.deepEqual(childState.body.session.items.map(item => [item.origin, item.status]), [['inherited', 'pending']])
  assert.equal(h.guard({ name: 'bash' }, child).info.code, ERROR_CODE)
  const lateReading = await h.preStep([userMessage('continue child', 'child-after-root-mark')], true, child)
  assert.equal(lateReading.messages.length, 2)
  assert.equal(readingGateOf(lateReading.messages[1]).items[0].path, guideKey)
  h.commitMessage(lateReading.messages[1], {}, child)
  assert.equal(h.guard({ name: 'bash' }, child), undefined)

  const childToggle = await h.act({ action: 'session', enabled: false, sessionId: child.id })
  assert.equal(childToggle.status, 409)
  assert.equal((await h.activate(false)).status, 200)
  assert.equal((await h.getState(child.id)).body.session.active, false)
  assert.equal(h.guard({ name: 'bash' }, child), undefined)
  childState = await h.getState(child.id)
  assert.equal(childState.body.session.active, false)
})

test('per-document subagent switches share common documents with all descendants while each child keeps private extras', async () => {
  const sharedDoc = join(root, 'shared-child.md')
  const extraA = join(root, 'extra-a.md')
  writeFileSync(sharedDoc, 'shared child body\n', 'utf8')
  writeFileSync(extraA, 'extra A body\n', 'utf8')
  const h = await harness({ documents: ['guide.md', 'shared-child.md'], maxTotalBytes: 16384 }, root)

  let rootState = (await h.getState()).body.session
  assert.equal(rootState.items.every(item => item.subagentRequired === false), true)
  const sharedKey = rootState.items.find(item => basename(item.displayPath) === 'shared-child.md').key
  const marked = await h.act({ action: 'setDocumentSubagentRequired', sessionId: h.agent.id, key: sharedKey, required: true })
  assert.equal(marked.status, 200)
  assert.equal(marked.body.subagentRequired, true)
  rootState = (await h.getState()).body.session
  assert.equal(rootState.items.find(item => item.key === sharedKey).subagentRequired, true)
  assert.deepEqual(h.sessionList().subagentDocuments, [sharedKey])

  const parentReading = await h.preStep([userMessage('read parent docs', 'parent-first')])
  for (const message of parentReading.messages.slice(1)) h.commitMessage(message)
  assert.equal((await h.getState()).body.session.ready, true)

  const policyA = await h.setChildPolicy({ name: 'worker-a', paths: ['shared-child.md', 'extra-a.md'] })
  assert.equal(policyA.name, 'worker-a')
  assert.deepEqual(policyA.documents.map(value => basename(value)), ['extra-a.md'])
  assert.equal(policyA.skipped.length, 1)
  assert.match(policyA.skipped[0], /无需追加/u)
  assert.equal(Object.hasOwn(h.storedRecords().sessions, 'child-a'), false)

  const childA = h.addChild('child-a', { name: 'worker-a' })
  const childB = h.addChild('child-b', { name: 'worker-b' })
  assert.deepEqual(h.sessionList('child-a'), { documents: [], agentDocuments: [extraA], disabledDocuments: [], subagentDocuments: [] })
  assert.deepEqual(h.sessionList('child-b'), { documents: [], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] })
  assert.deepEqual(h.sessionList().documents, ['guide.md', 'shared-child.md'])

  let aState = (await h.getState('child-a')).body.session
  assert.equal(aState.active, true)
  assert.equal(aState.isSubagent, true)
  const expectedA = [
    { name: 'extra-a.md', origin: 'agent', status: 'pending', disabled: false, subagentRequired: false },
    { name: 'shared-child.md', origin: 'inherited', status: 'pending', disabled: false, subagentRequired: true },
  ]
  assert.deepEqual(aState.items.map(item => ({
    name: basename(item.displayPath), origin: item.origin, status: item.status, disabled: item.disabled, subagentRequired: item.subagentRequired,
  })).sort((left, right) => left.name.localeCompare(right.name)), expectedA)
  let bState = (await h.getState('child-b')).body.session
  assert.equal(bState.active, true)
  assert.deepEqual(bState.items.map(item => [basename(item.displayPath), item.origin, item.status]), [['shared-child.md', 'inherited', 'pending']])
  assert.equal(h.guard({ name: 'bash' }, childA).info.code, ERROR_CODE)
  assert.equal(h.guard({ name: 'bash' }, childB).info.code, ERROR_CODE)
  const duplicateAgentAdd = await h.addDocs(['shared-child.md'], childA)
  assert.deepEqual(duplicateAgentAdd.added, [])
  assert.match(duplicateAgentAdd.skipped[0], /指定给子代理必读/u)
  const duplicateUserAdd = await h.act({ action: 'addUser', path: 'shared-child.md', sessionId: 'child-a' })
  assert.equal(duplicateUserAdd.status, 200)
  assert.deepEqual(duplicateUserAdd.body.added, [])
  assert.match(duplicateUserAdd.body.skipped[0], /指定给子代理必读/u)
  assert.deepEqual(h.sessionList('child-a').agentDocuments, [extraA])
  assert.deepEqual(h.sessionList('child-a').documents, [])

  const childReading = await h.preStep([userMessage('start child A', 'child-a-user')], true, childA)
  const injected = childReading.messages.filter(message => readingGateOf(message) !== undefined)
  assert.deepEqual(injected.map(message => basename(readingGateOf(message).items[0].path)).sort(), ['extra-a.md', 'shared-child.md'])
  for (const message of injected) h.commitMessage(message, {}, childA)
  aState = (await h.getState('child-a')).body.session
  assert.equal(aState.ready, true)
  assert.equal(h.guard({ name: 'bash' }, childA), undefined)
  bState = (await h.getState('child-b')).body.session
  assert.equal(bState.ready, false)
  assert.equal(bState.items[0].status, 'pending', 'one child reading a shared document does not mark a sibling read')

  const unmarked = await h.act({ action: 'setDocumentSubagentRequired', sessionId: h.agent.id, key: sharedKey, required: false })
  assert.equal(unmarked.status, 200)
  bState = (await h.getState('child-b')).body.session
  assert.deepEqual(bState.items, [])
  aState = (await h.getState('child-a')).body.session
  assert.deepEqual(aState.items.map(item => basename(item.displayPath)), ['extra-a.md'])

  assert.equal((await h.act({ action: 'setDocumentSubagentRequired', sessionId: h.agent.id, key: sharedKey, required: true })).status, 200)
  aState = (await h.getState('child-a')).body.session
  assert.equal(aState.items.find(item => item.key === sharedKey).status, 'read', 'an already valid child receipt becomes effective again')

  const extraKey = aState.items.find(item => item.key !== sharedKey).key
  const childMarked = await h.act({ action: 'setDocumentSubagentRequired', sessionId: 'child-a', key: extraKey, required: true })
  assert.equal(childMarked.status, 200)
  const grandchild = h.addChild('grandchild-a', { parent: childA })
  assert.deepEqual(h.sessionList('grandchild-a'), { documents: [], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] })
  const grandState = (await h.getState('grandchild-a')).body.session
  assert.equal(grandState.active, true)
  assert.equal(grandState.rootSessionId, h.agent.id)
  assert.equal(grandState.isSubagent, true)
  assert.deepEqual(grandState.items.map(item => [basename(item.displayPath), item.origin, item.status]).sort(), [
    ['extra-a.md', 'inherited', 'pending'],
    ['shared-child.md', 'inherited', 'pending'],
  ])
  assert.equal(h.guard({ name: 'bash' }, grandchild).info.code, ERROR_CODE)
  assert.equal((await h.getState('child-b')).body.session.items.some(item => item.displayPath === extraA), false)
  assert.equal((await h.getState()).body.session.items.some(item => item.displayPath === extraA), false)
})

test('main Session disabling is independent from the subagent requirement and inherited items are read-only in a child', async () => {
  const h = await harness({ documents: ['guide.md'], maxTotalBytes: 4096 }, root)
  let rootState = (await h.getState()).body.session
  const key = rootState.items[0].key
  assert.equal((await h.act({ action: 'setDocumentSubagentRequired', sessionId: h.agent.id, key, required: true })).status, 200)
  assert.equal((await h.act({ action: 'setDocumentDisabled', sessionId: h.agent.id, key, disabled: true })).status, 200)
  rootState = (await h.getState()).body.session
  assert.equal(rootState.items[0].status, 'disabled')
  assert.equal(rootState.items[0].disabled, true)
  assert.equal(rootState.items[0].subagentRequired, true)
  assert.equal(rootState.requiredCount, 0)
  assert.equal(rootState.ready, true)
  const parentDecision = await h.preStep([userMessage('parent stays idle', 'parent-disabled')])
  assert.equal(parentDecision.messages.length, 1, 'main disabling skips the document for the main Session')

  const child = h.addChild('child-readonly')
  let childState = (await h.getState(child.id)).body.session
  assert.equal(childState.active, true)
  assert.deepEqual(childState.items.map(item => [item.origin, item.status, item.disabled, item.subagentRequired]), [['inherited', 'pending', false, true]])
  assert.equal(h.guard({ name: 'bash' }, child).info.code, ERROR_CODE)
  const deniedDisable = await h.act({ action: 'setDocumentDisabled', sessionId: child.id, key, disabled: true })
  assert.equal(deniedDisable.status, 409)
  assert.match(deniedDisable.body.error, /公共必读文档/u)
  const deniedToggle = await h.act({ action: 'setDocumentSubagentRequired', sessionId: child.id, key, required: false })
  assert.equal(deniedToggle.status, 409)
  assert.match(deniedToggle.body.error, /上级会话/u)
  childState = (await h.getState(child.id)).body.session
  assert.equal(childState.items[0].status, 'pending')

  const childDecision = await h.preStep([userMessage('child works', 'child-work')], true, child)
  assert.equal(childDecision.messages.length, 2)
  const reading = childDecision.messages[1]
  assert.equal(readingGateOf(reading).items[0].path, key)
  h.commitMessage(reading, {}, child)
  childState = (await h.getState(child.id)).body.session
  assert.equal(childState.items[0].status, 'read')
  assert.equal(childState.items[0].disabled, false)
  assert.equal(h.guard({ name: 'bash' }, child), undefined)
  rootState = (await h.getState()).body.session
  assert.equal(rootState.items[0].status, 'disabled')
  assert.equal(rootState.items[0].subagentRequired, true)
})

test('optional child-specific additions validate names, paths, readability, sensitivity and the total size limit', async () => {
  const validDoc = join(root, 'child-valid.md')
  writeFileSync(validDoc, 'valid child document\n', 'utf8')
  writeFileSync(join(root, '.env.child'), 'SECRET=not allowed\n', 'utf8')
  writeFileSync(join(root, 'child-size-a.md'), 'a'.repeat(3000), 'utf8')
  writeFileSync(join(root, 'child-size-b.md'), 'b'.repeat(3000), 'utf8')
  const h = await harness({ documents: ['guide.md'], maxTotalBytes: 4096 }, root, { activate: false })

  await assert.rejects(() => h.setChildPolicy({ name: 'reader', paths: ['child-valid.md'] }), /未启用/u)
  assert.equal((await h.activate(true)).status, 200)
  for (const name of ['Reader', 'lead', 'a'.repeat(33), '9starts-with-digit']) {
    await assert.rejects(() => h.setChildPolicy({ name, paths: ['child-valid.md'] }), /name 必须是/u)
  }
  await assert.rejects(() => h.setChildPolicy({ name: 'valid' }), /paths 必须是/u)
  await assert.rejects(() => h.setChildPolicy({ name: 'valid', paths: [] }), /paths 必须是/u)
  await assert.rejects(() => h.setChildPolicy({ name: 'valid', paths: Array.from({ length: 21 }, () => 'child-valid.md') }), /1 到 20/u)
  await assert.rejects(() => h.setChildPolicy({ name: 'valid', paths: ['missing-child-doc.md'] }), /不能把 missing-child-doc\.md 分配给子代理：文件不存在/u)
  await assert.rejects(() => h.setChildPolicy({ name: 'valid', paths: [join(outside, 'not-in-project.md')] }), /不在当前项目根目录内/u)
  await assert.rejects(() => h.setChildPolicy({ name: 'valid', paths: ['.env.child'] }), /密钥或环境凭据/u)
  await assert.rejects(() => h.setChildPolicy({ name: 'valid', paths: ['child-size-a.md', 'child-size-b.md'] }), /合计 6000 字节，超过单次注入上限 4096 字节/u)
  assert.deepEqual(h.sessionList(), { documents: ['guide.md'], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] })

  const accepted = await h.setChildPolicy({ name: 'valid', paths: ['child-valid.md', validDoc] })
  assert.deepEqual(accepted.documents, [validDoc])
  assert.equal(accepted.skipped.length, 1)
  assert.match(accepted.skipped[0], /本次请求内重复/u)
  assert.deepEqual(h.sessionList().documents, ['guide.md'])
  assert.equal((await h.preExecute('subagent', { name: 'valid', description: 'valid', prompt: 'valid' }, h.agent)).kind, 'allow')
})

test('version 3 records migrate once to version 4 while preserving the child private list', async () => {
  const topId = 'top-old'
  const childId = 'child-old'
  const extraPath = join(root, 'migration-extra.md')
  writeFileSync(extraPath, 'migration extra body\n', 'utf8')
  const profileRecords = {
    version: 3,
    activeSessions: [topId, childId],
    legacyListsMigrated: true,
    delegatedSessions: [childId],
    legacyInheritanceCandidates: [],
    sessions: {
      [topId]: { documents: ['guide.md'], agentDocuments: [], disabledDocuments: [] },
      [childId]: { documents: [], agentDocuments: [extraPath], disabledDocuments: [] },
    },
  }
  const top = await harness({ maxTotalBytes: 4096 }, root, {
    activate: false,
    sessionId: topId,
    records: profileRecords,
  })
  let records = top.storedRecords()
  assert.equal(records.version, 4)
  assert.equal(Object.hasOwn(records, 'delegatedSessions'), false)
  assert.equal(Object.hasOwn(records, 'legacyInheritanceCandidates'), false)
  assert.deepEqual(records.sessions[topId], { documents: ['guide.md'], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] })
  assert.ok(records.activeSessions.includes(topId))
  assert.equal((await top.getState()).body.session.active, true)

  const child = await harness({ maxTotalBytes: 4096 }, root, {
    activate: false,
    sessionId: childId,
    parentSession: topId,
    profileDir: top.profileDir,
  })
  records = child.storedRecords()
  assert.equal(records.version, 4)
  assert.equal(records.activeSessions.includes(childId), false, 'a child ID from the old independent switch list is removed')
  assert.equal(records.activeSessions.includes(topId), true)
  assert.equal(records.parentSessions[childId], topId)
  assert.deepEqual(records.sessions[childId], { documents: [], agentDocuments: [extraPath], disabledDocuments: [], subagentDocuments: [] })
  let childState = await child.getState()
  assert.equal(childState.body.session.active, true, 'the old child now follows its active top-level Session')
  assert.equal(childState.body.session.rootSessionId, topId)
  assert.equal(childState.body.session.isSubagent, true)
  assert.deepEqual(childState.body.session.items.map(item => [basename(item.displayPath), item.origin, item.status]), [['migration-extra.md', 'agent', 'pending']])
  assert.equal(child.guard({ name: 'bash' }).info.code, ERROR_CODE)
  assert.equal(child.sessionList(topId).documents[0], 'guide.md')
})

test('legacy global lists migrate once to old Sessions and never seed later ones', async () => {
  const extraPath = join(root, 'extra.md')
  writeFileSync(extraPath, 'extra body\n', 'utf8')
  const legacyConfig = {
    documents: ['guide.md'],
    agentDocuments: [extraPath],
    disabledDocuments: [extraPath],
    maxTotalBytes: 8192,
  }
  const h = await harness(legacyConfig, root, {
    sessionId: 'live-a',
    records: { version: 1, activeSessions: ['live-a', 'stored-active'] },
  })
  const records = h.storedRecords()
  assert.equal(records.version, 4)
  assert.equal(records.legacyListsMigrated, true)
  assert.ok(records.activeSessions.includes('live-a'))
  const migrated = h.sessionList('live-a')
  assert.deepEqual(migrated.documents, ['guide.md'])
  assert.deepEqual(migrated.agentDocuments, [extraPath])
  assert.equal(migrated.disabledDocuments.length, 1)
  assert.equal(migrated.disabledDocuments[0].toLowerCase(), extraPath.toLowerCase())
  assert.deepEqual(migrated.subagentDocuments, [])
  // This previously enabled Session was not loaded during apply, but its old
  // effective list is preserved until that Session is opened again.
  assert.deepEqual(h.sessionList('stored-active'), migrated)

  const later = h.addTopLevel('later-b')
  assert.deepEqual(h.sessionList('later-b'), { documents: [], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] })
  const laterState = await h.getState('later-b')
  assert.equal(laterState.body.session.items.length, 0)
  assert.equal(h.guard({ name: 'bash' }, later), undefined)

  // Even if the old global config fields remain on disk, a reload must not
  // apply them to either the already-migrated Session or the new one.
  const reloaded = await harness({ ...h.savedConfig, ...legacyConfig }, root, {
    sessionId: 'live-a',
    profileDir: h.profileDir,
  })
  assert.equal(reloaded.storedRecords().legacyListsMigrated, true)
  assert.deepEqual(reloaded.sessionList('live-a'), migrated)
  assert.deepEqual(reloaded.sessionList('stored-active'), migrated)
  assert.deepEqual(reloaded.sessionList('later-b'), { documents: [], agentDocuments: [], disabledDocuments: [], subagentDocuments: [] })
})

test('snapshot applies the 2.4 calibration to DSH tokenMeter node prices and pending-message estimates', async () => {
  writeFileSync(join(root, 'token-budget.md'), 'token budget body\n', 'utf8')
  const measured = new Map()
  const rawEstimates = new Map()
  const tokenMeter = {
    contextPressure() { return { contextWindow: 10000 } },
    measure() {
      return {
        totalTokens: 1000,
        surfaceTokens: 500,
        nodes: [...measured.entries()].map(([seq, tokens]) => ({ seq, tokens })),
      }
    },
    estimateMessage(message) {
      const estimate = message.content.reduce((sum, block) => sum + (block.type === 'text' ? Math.ceil(block.text.length / 4) + 4 : 0), 4)
      const key = message.source?.readingGate?.items?.[0]?.path
      if (typeof key === 'string') rawEstimates.set(key, estimate)
      return estimate
    },
  }
  const h = await harness({
    documents: ['guide.md', 'token-budget.md'],
    maxTotalBytes: 8192,
  }, root, { tokenMeter })

  let state = await h.getState()
  assert.deepEqual(state.body.session.tokenUsage, { available: true, contextWindow: 10000 })
  const expectedEstimates = new Map()
  for (const item of state.body.session.items) {
    assert.equal(item.contextTokensKind, 'estimated')
    const raw = rawEstimates.get(item.key)
    assert.ok(raw > 0)
    expectedEstimates.set(item.key, Math.round(raw * 2.4))
    assert.equal(item.contextTokens, Math.round(raw * 2.4))
  }
  const decision = await h.preStep([userMessage('go', 'token-test')])
  assert.equal(decision.messages.length, 3)
  const guideMessage = decision.messages.find(message => message.source.readingGate?.items?.[0]?.path.toLowerCase().endsWith('guide.md'))
  assert.ok(guideMessage)
  const event = h.commitMessage(guideMessage)
  measured.set(event.seq, 777)

  state = await h.getState()
  const guide = state.body.session.items.find(item => item.relativePath === 'guide.md')
  const pending = state.body.session.items.find(item => item.relativePath === 'token-budget.md')
  assert.equal(guide.status, 'read')
  assert.equal(guide.contextTokens, Math.round(777 * 2.4))
  assert.equal(guide.contextTokens, 1865)
  assert.equal(guide.contextTokensKind, 'measured')
  assert.equal(pending.status, 'pending')
  assert.equal(pending.contextTokensKind, 'estimated')
  assert.equal(pending.contextTokens, expectedEstimates.get(pending.key))
})
