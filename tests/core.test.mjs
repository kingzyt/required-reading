import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_MAX_TOTAL_BYTES,
  ERROR_CODE,
  PROJECTION_VERSION,
  canonicalPathKey,
  createProjectionDefinition,
  evaluateSession,
  findProjectRoot,
  formatDenial,
  inspectDocument,
  isPathInside,
  isSensitiveDocumentPath,
  makeReadingMessage,
  normalizeAgentDocuments,
  normalizeOptions,
  publicEvaluation,
  reconcileAgentDocuments,
  readingGateOf,
  resolveAgentCandidate,
  resolveDocuments,
} from '../src/core.js'

const root = mkdtempSync(join(import.meta.dirname, '.tmp-core-'))
test.after(() => rmSync(root, { recursive: true, force: true }))

function write(relative, text) {
  const file = join(root, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
  return file
}

function sha(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function event(seq, type, data, extra = {}) {
  return { seq, time: seq + 100, type, data, ...extra }
}

function receiptEvent(seq, message, extra = {}) {
  return event(seq, 'user/message', message, { surfaceOp: 'append', ...extra })
}

test('configuration normalizes user and agent document lists and drops the old projectRoots field', () => {
  const options = normalizeOptions({
    projectRoots: [root, `${root}${'\\'}`, 'relative-root', '   ', 9],
    documents: [' a.md ', 'a.md', '', 7],
    maxTotalBytes: 4096,
  })
  assert.deepEqual(options.documents, ['a.md'])
  assert.equal('projectRoots' in options, false)
  assert.equal(options.maxTotalBytes, 4096)
  assert.equal(normalizeOptions({}).maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES)
})

test('projection version changes whenever receipt-folding semantics change', () => {
  assert.equal(PROJECTION_VERSION, 2)
  assert.equal(createProjectionDefinition().stateVersion, 2)
})

test('a Session is inactive by default even when required documents are pending', () => {
  write('inactive/doc.md', 'content\n')
  const options = normalizeOptions({ projectRoots: [root], documents: ['inactive/doc.md'] })
  const scope = { kind: 'project', root: { realRoot: root } }
  const status = evaluateSession({ options, scope, projection: { receipts: [] } })
  assert.equal(status.active, false)
  assert.equal(status.ready, false)
  assert.equal(status.blocking, false)
})

test('disabled documents remain listed but do not block, get injected, or count as pending', () => {
  const offPath = write('disabled/off.md', 'disabled body\n')
  write('disabled/on.md', 'enabled body\n')
  const options = normalizeOptions({
    documents: ['disabled/off.md', 'disabled/on.md'],
    disabledDocuments: [offPath],
  })
  const scope = { kind: 'project', root: { realRoot: root } }
  const status = evaluateSession({ options, scope, projection: { receipts: [] }, active: true })
  const off = status.items.find(item => item.relativePath === 'disabled\\off.md')
  const on = status.items.find(item => item.relativePath === 'disabled\\on.md')
  assert.equal(off.status, 'disabled')
  assert.equal(off.disabled, true)
  assert.equal(off.valid, true)
  assert.equal(on.status, 'pending')
  assert.equal(on.disabled, false)
  assert.equal(status.requiredCount, 1)
  assert.equal(status.disabledCount, 1)
  assert.equal(status.missingCount, 1)
  assert.equal(status.pendingBytes, on.bytes)
  assert.deepEqual(status.injectableMissing.map(item => item.key), [on.key])
  assert.equal(status.blocking, true)

  const allDisabled = normalizeOptions({
    documents: ['disabled/off.md'],
    disabledDocuments: [offPath],
  })
  const rest = evaluateSession({ options: allDisabled, scope, projection: { receipts: [] }, active: true })
  assert.equal(rest.ready, true)
  assert.equal(rest.blocking, false)
  assert.equal(rest.requiredCount, 0)
  assert.equal(rest.disabledCount, 1)
  assert.equal(rest.missingCount, 0)
  assert.equal(rest.pendingBytes, 0)
  assert.deepEqual(rest.injectableMissing, [])
})

test('inherited subagent documents win local duplicates and ignore a child disabled marker', () => {
  const common = write('subagent/common.md', 'common body\n')
  const local = write('subagent/local.md', 'local body\n')
  const unflagged = write('subagent/unflagged.md', 'unflagged body\n')
  const options = normalizeOptions({
    documents: ['subagent/common.md', 'subagent/local.md', 'subagent/unflagged.md'],
    subagentDocuments: [common, canonicalPathKey(local), 'relative-ignored.md'],
    disabledDocuments: [common],
  })
  assert.deepEqual(options.subagentDocuments.map(value => value.toLowerCase()), [
    canonicalPathKey(common).toLowerCase(),
    canonicalPathKey(local).toLowerCase(),
  ])
  const scope = { kind: 'project', root: { realRoot: root } }
  const status = evaluateSession({
    options: { ...options, inheritedDocuments: [common] },
    scope,
    projection: { receipts: [] },
    active: true,
  })
  assert.equal(status.items.length, 3, 'the inherited and local copy of one path appear only once')
  const shared = status.items.find(item => item.key === canonicalPathKey(common))
  assert.equal(shared.origin, 'inherited')
  assert.equal(shared.disabled, false, 'a child local disabled marker cannot suppress a shared requirement')
  assert.equal(shared.status, 'pending')
  assert.equal(shared.subagentRequired, true)
  const localItem = status.items.find(item => item.key === canonicalPathKey(local))
  assert.equal(localItem.origin, 'user')
  assert.equal(localItem.subagentRequired, true)
  assert.equal(localItem.disabled, false)
  const unflaggedItem = status.items.find(item => item.key === canonicalPathKey(unflagged))
  assert.equal(unflaggedItem.subagentRequired, false)
  assert.equal(status.requiredCount, 3)
  assert.equal(status.disabledCount, 0)
  assert.equal(status.missingCount, 3)
  assert.match(formatDenial(status), /common\.md（主会话指定给子代理）/u)
})

test('project matching uses the most specific root and path containment is segment-safe', () => {
  const nested = join(root, 'nested')
  mkdirSync(nested, { recursive: true })
  assert.equal(isPathInside(root, join(root, 'a.md')), true)
  assert.equal(isPathInside(root, `${root}-other`), false)
  const matched = findProjectRoot(join(nested, 'work'), [root, nested])
  assert.equal(matched.realRoot, nested)
  assert.equal(findProjectRoot(`${root}-other`, [root]), undefined)
})

test('agent documents are stored separately, marked by origin, and never duplicate user documents', () => {
  const guide = write('origins/guide.md', 'user guide\n')
  const extra = write('origins/extra.md', 'agent extra\n')
  const options = normalizeOptions({
    projectRoots: [root],
    documents: ['origins/guide.md'],
    agentDocuments: [extra, guide, 'relative-agent.md'],
  })
  assert.deepEqual(options.documents, ['origins/guide.md'.replaceAll('/', '\\')])
  assert.deepEqual(options.agentDocuments, [extra, guide])
  const project = { realRoot: root, configuredRoot: root }
  const entries = resolveDocuments(options, project)
  assert.deepEqual(entries.map(entry => entry.origin), ['user', 'agent'])
  assert.equal(entries.some(entry => entry.key === canonicalPathKey(guide) && entry.origin === 'agent'), false)

  const reconciled = reconcileAgentDocuments([extra, guide], options, root)
  assert.deepEqual(reconciled, [extra])
  const otherProject = join(root, '..', 'other-project-agent.md')
  assert.deepEqual(reconcileAgentDocuments([extra, otherProject], options, root), [extra, otherProject])
  assert.deepEqual(normalizeAgentDocuments(['relative.md', extra, extra]), [extra])

  const candidate = resolveAgentCandidate('origins/extra.md', project)
  assert.equal(candidate.origin, 'agent')
  assert.equal(candidate.key, canonicalPathKey(extra))
  const outsideCandidate = resolveAgentCandidate('../outside.md', project)
  assert.equal(outsideCandidate.code, 'outside')
})

test('full document inspection hashes raw bytes and rejects partial or unsafe input', () => {
  const a = write('doc/a.md', 'Alpha\r\n第二行\n')
  const b = write('doc/b.md', 'Alpha\n第二行\n')
  const empty = write('doc/empty.md', '  \n')
  const invalid = join(root, 'doc/invalid.md')
  writeFileSync(invalid, Buffer.from([0xff, 0xfe, 0x00]))
  const binary = join(root, 'doc/binary.md')
  writeFileSync(binary, Buffer.from('abc\0def'))
  const env = write('doc/.env.local', 'TOKEN=secret')
  const key = write('keys/readme.md', 'not read')
  const folder = join(root, 'doc/folder')
  mkdirSync(folder, { recursive: true })

  const options = normalizeOptions({ projectRoots: [root], documents: ['doc/a.md', 'doc/b.md'] })
  const project = { realRoot: root }
  const entries = resolveDocuments(options, project)
  const first = inspectDocument(entries[0], 10000)
  const second = inspectDocument(entries[1], 10000)
  assert.equal(first.ok, true)
  assert.equal(first.sha256, sha('Alpha\r\n第二行\n'))
  assert.notEqual(first.sha256, second.sha256)
  assert.equal(first.text, 'Alpha\r\n第二行\n')
  assert.equal(first.bytes, Buffer.byteLength(first.text, 'utf8'))

  assert.equal(inspectDocument({ ...entries[0], absPath: empty }, 10000).code, 'empty')
  assert.equal(inspectDocument({ ...entries[0], absPath: invalid }, 10000).code, 'invalid-encoding')
  assert.equal(inspectDocument({ ...entries[0], absPath: binary }, 10000).code, 'binary')
  assert.equal(inspectDocument({ ...entries[0], absPath: folder }, 10000).code, 'not-file')
  assert.equal(inspectDocument({ ...entries[0], absPath: join(root, 'doc/missing.md') }, 10000).code, 'missing')
  assert.equal(inspectDocument(entries[0], 2).code, 'too-large')
  assert.equal(isSensitiveDocumentPath(env), true)
  assert.equal(isSensitiveDocumentPath(key), true)
  assert.equal(isSensitiveDocumentPath(a), false)

  const outside = resolveDocuments(normalizeOptions({ documents: ['../outside.md'] }), project)
  assert.deepEqual(outside, [])
  const secret = resolveDocuments(normalizeOptions({ projectRoots: [root], documents: ['doc/.env.local'] }), project)[0]
  assert.equal(secret.code, 'secret')
})

test('status progresses pending -> read, then changed after disk content changes', () => {
  const file = write('status/current.md', 'version one\n')
  const options = normalizeOptions({ projectRoots: [root], documents: ['status/current.md'] })
  const scope = { kind: 'project', root: { realRoot: root, configuredRoot: root }, cwd: root }
  const pending = evaluateSession({ options, scope, projection: { receipts: [] }, active: true })
  assert.equal(pending.ready, false)
  assert.equal(pending.blocking, true)
  assert.equal(pending.items[0].status, 'pending')
  assert.equal(pending.injectableMissing.length, 1)
  assert.match(formatDenial(pending), new RegExp(ERROR_CODE))

  const message = makeReadingMessage(pending.injectableMissing, { forced: false })
  const gate = readingGateOf(message)
  assert.equal(gate.items.length, 1)
  assert.equal(message.role, 'user')
  assert.ok(message.content[gate.items[0].contentIndex].text.includes('version one'))

  let state = createProjectionDefinition().init({}, 0)
  state = createProjectionDefinition().apply(state, receiptEvent(1, message))
  const read = evaluateSession({ options, scope, projection: state, active: true })
  assert.equal(read.ready, true)
  assert.equal(read.items[0].status, 'read')
  assert.equal(read.items[0].via, 'auto')
  assert.equal(read.injectableMissing.length, 0)

  writeFileSync(file, 'version two\n', 'utf8')
  const changed = evaluateSession({ options, scope, projection: state, active: true })
  assert.equal(changed.ready, false)
  assert.equal(changed.items[0].status, 'changed')
  assert.equal(changed.injectableMissing.length, 1)
  assert.match(formatDenial(changed), /旧回执失效|旧阅读回执/u)
})

test('receipt fold accepts only body-hash matches and drops receipts only when their reading messages are removed', () => {
  const file = write('fold/doc.md', 'folded body\n')
  const options = normalizeOptions({ projectRoots: [root], documents: ['fold/doc.md'] })
  const scope = { kind: 'project', root: { realRoot: root } }
  const pending = evaluateSession({ options, scope, projection: { receipts: [] }, active: true })
  const message = makeReadingMessage(pending.injectableMissing)
  const definition = createProjectionDefinition()
  let state = definition.init({}, 0)

  const tampered = structuredClone(message)
  tampered.content[2].text = 'forged body\n'
  assert.equal(definition.apply(state, receiptEvent(1, tampered)), state)
  assert.equal(definition.apply(state, receiptEvent(2, { ...message, source: { kind: 'user' } })), state)
  assert.equal(definition.apply(state, event(3, 'assistant/message', {})), state)

  state = definition.apply(state, receiptEvent(4, message))
  assert.equal(state.receipts.length, 1)
  assert.equal(evaluateSession({ options, scope, projection: state, active: true }).items[0].status, 'read')

  const afterSummary = definition.apply(state, event(5, 'compaction/summary', {}))
  assert.deepEqual(afterSummary.receipts, [])
  assert.equal(evaluateSession({ options, scope, projection: afterSummary, active: true }).items[0].status, 'pending')
  const same = definition.apply(afterSummary, event(6, 'compaction/end', { error: 'x' }))
  assert.equal(same, afterSummary)
  state = definition.apply(afterSummary, receiptEvent(7, message))
  assert.equal(state.receipts.length, 1)
  // DSH's tool-result pruner emits a prune shadow-price event followed by a
  // replacement of a tool/result. Neither touches the reading message at seq 7.
  const afterPrune = definition.apply(state, event(8, 'compaction/prune', {
    shadowedRange: { start: 2, end: 2 },
    shadowedSeqs: [2],
    shadowedTokenCount: 123,
  }))
  assert.equal(afterPrune, state)
  const afterPrunedTool = definition.apply(afterPrune, event(9, 'tool/result', {}, {
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
    sourceEventSeqs: [2],
  }))
  assert.equal(afterPrunedTool, state)
  assert.equal(evaluateSession({ options, scope, projection: afterPrunedTool, active: true }).items[0].status, 'read')

  // Replacing the range containing the reading message does remove its receipt.
  const afterRemove = definition.apply(state, event(10, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: 'summary replacement' }],
    source: { kind: 'user' },
  }, {
    surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 },
    sourceEventSeqs: [7],
  }))
  assert.deepEqual(afterRemove.receipts, [])
  assert.equal(evaluateSession({ options, scope, projection: afterRemove, active: true }).items[0].status, 'pending')

  // An unrecognised replacement cannot prove that a receipt survived.
  const afterUnknown = definition.apply(state, event(11, 'assistant/message', {}, {
    surfaceOp: { op: 'replace' },
  }))
  assert.deepEqual(afterUnknown.receipts, [])
  assert.equal(file.endsWith('doc.md'), true)
})

test('fork inherited events are excluded and force receipts record their origin', () => {
  const file = write('fork/doc.md', 'fork body\n')
  const options = normalizeOptions({ projectRoots: [root], documents: ['fork/doc.md'] })
  const scope = { kind: 'project', root: { realRoot: root } }
  const pending = evaluateSession({ options, scope, projection: { receipts: [] }, active: true })
  const message = makeReadingMessage(pending.injectableMissing, { forced: true })
  assert.ok(message.content[0].text.includes('不需要回复'))
  const definition = createProjectionDefinition()
  let parent = definition.apply(definition.init({}, 0), receiptEvent(3, message))
  assert.equal(parent.receipts.length, 1)
  assert.equal(parent.receipts[0].via, 'force')
  let child = definition.init({ isSeeded: true }, 4)
  child = definition.apply(child, receiptEvent(3, message))
  assert.deepEqual(child.receipts, [])
  child = definition.apply(child, receiptEvent(4, message))
  assert.equal(child.receipts.length, 1)
  assert.equal(evaluateSession({ options, scope, projection: child, active: true }).items[0].status, 'read')
  assert.equal(file.endsWith('doc.md'), true)
})

test('size accounting blocks automatic injection when missing documents exceed the limit', () => {
  write('limits/a.md', 'a'.repeat(700))
  write('limits/b.md', 'b'.repeat(700))
  const options = normalizeOptions({ projectRoots: [root], documents: ['limits/a.md', 'limits/b.md'], maxTotalBytes: 1024 })
  const scope = { kind: 'project', root: { realRoot: root } }
  const status = evaluateSession({ options, scope, projection: { receipts: [] }, active: true })
  assert.equal(status.items.every(item => item.status === 'pending'), true)
  assert.equal(status.overLimit, true)
  assert.deepEqual(status.injectableMissing, [])
  assert.match(formatDenial(status), /超过单次注入上限/u)
})

test('public snapshots never carry document bodies', () => {
  write('public/doc.md', 'PRIVATE_BODY_SENTINEL')
  const options = normalizeOptions({ projectRoots: [root], documents: ['public/doc.md'] })
  const scope = { kind: 'project', root: { realRoot: root } }
  const status = evaluateSession({ options, scope, projection: { receipts: [] }, active: true })
  const publicStatus = publicEvaluation(status)
  assert.equal(JSON.stringify(publicStatus).includes('PRIVATE_BODY_SENTINEL'), false)
  assert.equal(publicStatus.items[0].key.length > 0, true)
  assert.equal(publicStatus.injectableMissing, undefined)
})
