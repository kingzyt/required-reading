import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'

let uploaded
globalThis.window = {
  __ModuleLoader__: {
    load(definition) { uploaded = definition },
  },
  setTimeout() { return 0 },
}
await import(pathToFileURL(join(import.meta.dirname, '..', 'client.js')).href)

function reactStub(values = [], updates = []) {
  let index = 0
  const element = (type, props, ...children) => {
    const merged = { ...props, children }
    return typeof type === 'function' ? type(merged) : { type, props: merged }
  }
  return {
    createElement: element,
    useState(initial) {
      const position = index
      const value = position < values.length ? values[position] : initial
      index += 1
      return [value, (next) => { updates.push({ index: position, value: next }) }]
    },
    useEffect() {},
    useCallback(callback) { return callback },
    useRef(initial) { return { current: initial } },
  }
}

function interactiveReact() {
  const hooks = []
  let cursor = 0
  let pendingEffects = []
  let component = null
  let lastProps = null
  let tree = null
  let scheduled = false
  const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  const schedule = () => {
    if (scheduled || component === null) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (component !== null) render(lastProps)
    })
  }
  const createElement = (type, props, ...children) => {
    const merged = { ...props, children }
    return typeof type === 'function' ? type(merged) : { type, props: merged }
  }
  const react = {
    createElement,
    useState(initial) {
      const index = cursor++
      if (hooks[index] === undefined) {
        hooks[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = hooks[index]
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        schedule()
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (hooks[index] === undefined) hooks[index] = { kind: 'ref', current: initial }
      return hooks[index]
    },
    useCallback(callback, dependencies) {
      const index = cursor++
      const slot = hooks[index]
      if (slot === undefined || !sameDeps(slot.dependencies, dependencies)) {
        hooks[index] = { kind: 'callback', callback, dependencies }
      }
      return hooks[index].callback
    },
    useEffect(effect, dependencies) {
      const index = cursor++
      let slot = hooks[index]
      if (slot === undefined) {
        slot = { kind: 'effect', dependencies: undefined, cleanup: undefined }
        hooks[index] = slot
      }
      if (sameDeps(slot.dependencies, dependencies)) return
      pendingEffects.push({ slot, effect, cleanup: slot.cleanup })
      slot.dependencies = dependencies
    },
  }
  function render(props) {
    lastProps = props
    cursor = 0
    tree = createElement(component, props)
    const effects = pendingEffects
    pendingEffects = []
    for (const entry of effects) {
      if (typeof entry.cleanup === 'function') entry.cleanup()
      const cleanup = entry.effect()
      entry.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
    return tree
  }
  return {
    react,
    start(nextComponent, props) {
      component = nextComponent
      return render(props)
    },
    rerender(props = lastProps) { return render(props) },
    get tree() { return tree },
  }
}

function collect(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  if (node.props !== undefined) collect(node.props.children, predicate, out)
  return out
}

function mount(react, openResource) {
  const dictionaries = {}
  const tabs = []
  const slots = []
  const injects = []
  const openedResources = []
  const ctx = {
    effect(factory) {
      const dispose = factory()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    locale: {
      register(namespace, table) {
        dictionaries[namespace] = table
        return () => {}
      },
      bind(namespace) {
        return key => dictionaries[namespace]?.zh?.[key] ?? key
      },
    },
    sidebarRightTabs: {
      register(definition) {
        tabs.push(definition)
        return () => {}
      },
    },
    sidebarRight: {
      openResource(address) {
        openedResources.push(address)
        if (openResource !== undefined) openResource(address)
      },
    },
    slots: {
      inject(name, callback) {
        injects.push(name)
        return callback()
      },
      register(definition, component) {
        slots.push({ definition, component })
        return () => {}
      },
    },
  }
  const client = uploaded.factory(name => {
    if (name === 'react') return react
    throw new Error(`unexpected import: ${name}`)
  })
  client.apply(ctx)
  return { client, dictionaries, tabs, slots, injects, openedResources }
}

test('client registers its module, bilingual dictionaries, and one right sidebar tab', () => {
  assert.equal(uploaded?.id, '@local/dsh-required-reading')
  const mounted = mount(reactStub())
  assert.deepEqual(mounted.client.inject, ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'])
  assert.deepEqual(mounted.injects, ['sidebar.right.pane.tab'])
  assert.equal(mounted.tabs.length, 1)
  assert.equal(mounted.tabs[0].id, 'required-reading-panel')
  assert.equal(mounted.tabs[0].kind, 'required-reading')
  assert.equal(mounted.tabs[0].title(), '必读门')
  assert.equal(mounted.tabs[0].guide.length, 1)
  assert.equal(mounted.tabs[0].guide[0].id, 'required-reading')
  assert.equal(mounted.tabs[0].guide[0].title(), '必读门')
  assert.equal(typeof mounted.tabs[0].guide[0].description(), 'string')
  assert.equal(mounted.slots.length, 1)
  assert.equal(mounted.slots[0].definition.name, 'sidebar.right.pane.tab')
  assert.equal(mounted.slots[0].definition.key, 'required-reading-panel')
  assert.equal(mounted.slots[0].definition.locale, 'required-reading')

  const zh = mounted.dictionaries['required-reading'].zh
  const en = mounted.dictionaries['required-reading'].en
  assert.ok(Object.keys(zh).length > 20)
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of ['picker.browse', 'picker.group', 'items.removeUser', 'item.userRemoved', 'picker.nativeAdded']) {
    assert.equal(typeof zh[key], 'string')
    assert.equal(typeof en[key], 'string')
  }
  for (const label of ['item.context.measured', 'item.context.estimated']) {
    assert.match(zh[label], /\{tokens\} tokens$/u)
    assert.match(en[label], /\{tokens\} tokens$/u)
  }
  assert.equal(zh['item.context.measured'], '估算 {tokens} tokens')
  assert.equal(zh['item.context.estimated'], '预计 {tokens} tokens')
  assert.equal(zh['total.title'], '文档占用合计')
  assert.equal(zh['total.context'], '{count} 份 · 合计 {tokens} tokens')
  assert.match(zh['items.tokenNote'], /统一乘以 2\.4/u)
  assert.match(zh['items.tokenNote'], /实际用量以服务商报告为准/u)
  assert.match(en['items.tokenNote'], /multiplies both .* by 2\.4/iu)
  assert.match(en['items.tokenNote'], /provider-reported usage is authoritative/iu)
  assert.equal(en['total.title'], 'Documents total')
  assert.match(zh['total.note'], /禁用、不可读/u)
  assert.match(en['total.note'], /Disabled documents and unreadable documents/u)
  assert.match(zh['session.switchHint'], /所有子代理、孙代理都自动生效/u)
  assert.match(zh['session.switchHint'], /不能单独修改/u)
  assert.equal(zh['session.switchHint'].includes('不自动传给子代理'), false)
  assert.match(en['session.switchHint'], /all existing and future subagents and their descendants follow automatically/iu)
  assert.match(en['session.switchHint'], /cannot change it independently/iu)
  assert.match(zh['session.subagentHint'], /跟随|统一开关/u)
  assert.match(en['session.subagentHint'], /cannot be changed independently/iu)
  assert.match(zh['items.subagentHint'], /所有后代/u)
  assert.match(en['items.subagentHint'], /every descendant/iu)
  assert.equal(zh['items.subagentRequired'], '子代理必读')
  assert.equal(en['items.subagentRequired'], 'Required for subagents')
  assert.match(zh['items.inheritedTitle'], /上级会话/u)
  assert.match(en['items.inheritedTitle'], /parent Session/u)
  for (const key of ['transfer.title', 'transfer.copy', 'transfer.copied', 'transfer.copyFailed', 'transfer.paste', 'transfer.pastePlaceholder', 'transfer.pasteHint', 'transfer.imported', 'transfer.importedPartial', 'transfer.notImported', 'transfer.importFailed']) {
    assert.equal(typeof zh[key], 'string')
    assert.equal(typeof en[key], 'string')
  }
  assert.equal(zh['transfer.copy'], '复制全部路径')
  assert.equal(zh['transfer.paste'], '导入为必读文档')
  assert.equal(en['transfer.copy'], 'Copy all paths')
  for (const removed of ['item.origin.user', 'item.origin.agent', 'item.origin.userHint', 'item.origin.agentHint', 'item.disabledHint', 'item.context.window', 'item.context.windowUnknown', 'item.via.auto', 'item.via.force', 'item.meta.pending', 'item.meta.disabled']) {
    assert.equal(Object.hasOwn(zh, removed), false, `${removed} is no longer shown per document`)
    assert.equal(Object.hasOwn(en, removed), false)
  }
  assert.equal(zh['items.tokenNote'].includes('进度条'), false)
  assert.equal(en['items.tokenNote'].includes('Progress bars'), false)
})

test('panel renders loading, status list, and both force buttons from host state', () => {
  const loading = mount(reactStub())
  const LoadingPanel = loading.slots[0].component
  const loadingTree = LoadingPanel({ t: key => key, sessionId: 's1' })
  assert.ok(JSON.stringify(loadingTree).includes('loading'))

  const config = {
    documents: ['guide.md', 'missing.md'],
    agentDocuments: ['D:\\project\\extra.md'],
    maxTotalBytes: 262144,
  }
  const state = {
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config,
    session: {
      id: 's1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: true,
      ready: false,
      blocking: true,
      missingCount: 2,
      pendingBytes: 12,
      maxTotalBytes: 262144,
      overLimit: false,
      tokenUsage: { available: true, contextWindow: 10000 },
      projectRoot: { realRoot: 'D:\\project' },
      items: [
        {
          key: 'd:\\project\\guide.md',
          configuredPath: 'guide.md',
          displayPath: 'D:\\project\\guide.md',
          relativePath: 'guide.md',
          origin: 'user',
          status: 'read',
          valid: true,
          bytes: 32330,
          readSeq: 7,
          via: 'auto',
          contextTokens: 6000,
          contextTokensKind: 'measured',
        },
        {
          key: 'd:\\project\\missing.md',
          configuredPath: 'missing.md',
          displayPath: 'D:\\project\\missing.md',
          relativePath: 'missing.md',
          origin: 'user',
          status: 'unreadable',
          valid: false,
          message: '文件不存在',
        },
        {
          key: 'd:\\project\\paused.md',
          configuredPath: 'paused.md',
          displayPath: 'D:\\project\\paused.md',
          relativePath: 'paused.md',
          origin: 'user',
          status: 'disabled',
          disabled: true,
          valid: true,
          bytes: 1048576,
          contextTokens: 1000,
          contextTokensKind: 'estimated',
        },
        {
          key: 'd:\\project\\extra.md',
          configuredPath: 'D:\\project\\extra.md',
          displayPath: 'D:\\project\\extra.md',
          relativePath: 'extra.md',
          origin: 'agent',
          status: 'pending',
          valid: true,
          bytes: 12,
          contextTokens: 2500,
          contextTokensKind: 'estimated',
        },
      ],
    },
  }
  const draft = {
    maxTotalBytes: '262144',
  }
  const searchItems = [
    { kind: 'file', path: 'pick.md', selectable: true, alreadyConfigured: false, alreadyAgent: false, addPath: 'D:\\project\\pick.md', relativePath: 'pick.md' },
    { kind: 'file', path: 'guide.md', selectable: true, alreadyConfigured: true, alreadyAgent: false, addPath: 'D:\\project\\guide.md', relativePath: 'guide.md' },
    { kind: 'file', path: 'extra.md', selectable: true, alreadyConfigured: false, alreadyAgent: true, addPath: 'D:\\project\\extra.md', relativePath: 'extra.md' },
    { kind: 'directory', path: 'docs', action: 'drill' },
  ]
  const mounted = mount(reactStub([state, draft, false, null, 'pick', true, searchItems, null, false]))
  const Panel = mounted.slots[0].component
  const tree = Panel({ t: key => key, sessionId: 's1' })
  const text = JSON.stringify(tree)
  assert.ok(text.includes('guide.md'))
  assert.ok(text.includes('missing.md'))
  assert.ok(text.includes('paused.md'))
  assert.ok(text.includes('extra.md'))
  assert.ok(text.includes('item.status.read'))
  assert.ok(text.includes('item.status.pending'))
  assert.ok(text.includes('item.status.unreadable'))
  assert.ok(text.includes('item.status.disabled'))
  assert.ok(text.includes('items.disable'))
  assert.ok(text.includes('items.enable'))
  assert.ok(text.includes('items.disableNote'))
  assert.ok(text.includes('items.removeAgent'))
  assert.ok(text.includes('items.removeUser'))
  assert.ok(text.includes('items.force'))
  assert.ok(text.includes('items.forceAll'))
  assert.ok(text.includes('items.viewFile'))
  assert.ok(text.includes('config.save'))
  assert.ok(text.includes('config.agentDocs'))
  assert.ok(text.includes('picker.title'))
  assert.ok(text.includes('picker.placeholder'))
  assert.ok(text.includes('picker.browse'))
  assert.ok(text.includes('picker.group'))
  assert.ok(text.includes('picker.add'))
  assert.ok(text.includes('picker.enter'))
  assert.ok(text.includes('picker.configured'))
  assert.ok(text.includes('picker.agent'))
  assert.ok(text.includes('pick.md'))
  assert.ok(text.includes('docs'))
  assert.ok(text.includes('summary.pending'))
  assert.ok(text.includes('session.switch'))
  assert.ok(text.includes('session.switchHint'))
  assert.ok(text.includes('item.context.measured'))
  assert.ok(text.includes('item.context.estimated'))
  assert.ok(text.includes('items.tokenNote'))
  assert.ok(text.includes('total.title'))
  assert.ok(text.includes('total.context'))
  assert.ok(text.includes('total.note'))
  for (const removed of ['item.origin.user', 'item.origin.agent', 'item.origin.userHint', 'item.origin.agentHint', 'item.disabledHint', 'item.context.window']) {
    assert.equal(text.includes(removed), false, `${removed} is not rendered`)
  }
  const progressBars = collect(tree, node => node.props?.role === 'progressbar')
  assert.equal(progressBars.length, 0, 'neither per-document nor total estimates render a progress bar')
  assert.equal(text.includes('"width":"85%"'), false)
  assert.equal(text.includes('"width":"60%"'), false)
  assert.equal(text.includes('"width":"25%"'), false)
  const pasteAreas = collect(tree, node => node.type === 'textarea')
  assert.equal(pasteAreas.length, 1, 'the panel has exactly one paste box for document paths')
  assert.equal(pasteAreas[0].props.placeholder, 'transfer.pastePlaceholder')
  assert.equal(pasteAreas[0].props['aria-label'], 'transfer.pasteLabel')
  assert.equal(text.includes('config.roots'), false)
  assert.equal(text.includes('config.docs'), false)
  assert.ok(text.includes('"position":"absolute"'))
  assert.ok(text.includes('"bottom":"calc(100% + 6px)"'))
  const sections = tree.props.children.filter(Boolean)
  const configPosition = sections.findIndex(section => JSON.stringify(section).includes('config.title'))
  const userPosition = sections.findIndex(section => JSON.stringify(section).includes('items.userTitle'))
  const agentPosition = sections.findIndex(section => JSON.stringify(section).includes('items.agentTitle'))
  assert.ok(configPosition >= 0 && userPosition >= 0 && agentPosition >= 0,
    'configuration, user document list, and agent document list sections render')
  assert.ok(configPosition < userPosition && userPosition < agentPosition,
    'configuration appears first, followed by user documents, then agent documents')
  const userSection = JSON.stringify(sections[userPosition])
  const agentSection = JSON.stringify(sections[agentPosition])
  assert.ok(userSection.includes('guide.md') && userSection.includes('missing.md'))
  assert.equal(userSection.includes('extra.md'), false)
  assert.ok(userSection.includes('items.removeUser'))
  assert.ok(agentSection.includes('extra.md'))
  assert.equal(agentSection.includes('guide.md'), false)
  assert.ok(agentSection.includes('items.removeAgent'))

  const documentItems = collect(tree, node => node.type === 'div' && typeof node.props.key === 'string' && node.props.key.startsWith('d:\\project\\'))
  assert.equal(documentItems.length, 4)
  const subagentToggles = collect(tree, node => node.type === 'button' && node.props.role === 'switch'
    && typeof node.props['aria-label'] === 'string' && node.props['aria-label'].startsWith('items.subagentRequired'))
  assert.equal(subagentToggles.length, 4, 'every local document row has a subagent-required switch')
  assert.equal(subagentToggles.every(toggle => toggle.props['aria-checked'] === 'false' && toggle.props.disabled === false), true)
  for (const item of documentItems) {
    assert.equal(item.props.children.length, 2, 'a document row holds the text group and the action-button group')
    assert.equal(item.props.style.flexDirection, 'row')
    assert.equal(item.props.style.flexWrap, 'wrap', 'buttons share the text line when there is room and wrap as one group when there is not')
    const infoGroup = item.props.children[0]
    const actionRow = item.props.children[1]
    assert.equal(infoGroup.props.style.flexWrap, 'wrap')
    assert.equal(actionRow.props.style.flexWrap, 'nowrap')
    assert.equal(actionRow.props.style.justifyContent, 'flex-end')
    assert.equal(actionRow.props.style.marginLeft, 'auto')
    assert.deepEqual(actionRow.props.children.map(button => button.props.children[0]), [
      'items.viewFile',
      'items.force',
      item.props.key.includes('paused') ? 'items.enable' : 'items.disable',
      item.props.key.includes('extra') ? 'items.removeAgent' : 'items.removeUser',
    ])
  }
  const translatedMount = mount(reactStub([state, draft, false, null, 'pick', true, searchItems, null, false]))
  const TranslatedPanel = translatedMount.slots[0].component
  const translated = TranslatedPanel({ t: key => translatedMount.dictionaries['required-reading'].zh[key] ?? key, sessionId: 's1' })
  const translatedText = JSON.stringify(translated)
  assert.ok(translatedText.includes('估算 6K tokens · 60.0%'))
  assert.ok(translatedText.includes('预计 2.5K tokens · 25.0%'))
  assert.ok(translatedText.includes('2 份 · 合计 8.5K tokens'))
  assert.ok(translatedText.includes('窗口 10K · 85.0%'))
  assert.ok(translatedText.includes('31.6 KB'))
  const translatedItems = collect(translated, node => node.type === 'div' && typeof node.props.key === 'string' && node.props.key.startsWith('d:\\project\\'))
  const readInfo = translatedItems.find(item => item.props.key === 'd:\\project\\guide.md').props.children[0]
  const readInfoTexts = readInfo.props.children.map(child => child?.props?.children?.[0])
  assert.equal(readInfoTexts.filter(text => text === 'guide.md').length, 1, 'the document path is rendered once')
  assert.equal(readInfoTexts.includes('D:\\project\\guide.md'), false, 'the path metadata does not repeat the configured absolute path')
  assert.ok(readInfoTexts.includes('31.6 KB'), 'a read document shows only its formatted file size')
  assert.equal(readInfoTexts.some(text => typeof text === 'string' && (text.includes('自动注入') || text.includes('强制阅读') || text.includes('条事件'))), false)
  const pathNode = readInfo.props.children.find(child => child?.props?.children?.[0] === 'guide.md')
  const sizeNode = readInfo.props.children.find(child => child?.props?.children?.[0] === '31.6 KB')
  const tokenNode = readInfo.props.children.find(child => child?.props?.children?.[0] === '估算 6K tokens · 60.0%')
  assert.equal(pathNode.props.style.color, 'var(--dsw-alias-state-business-primary)')
  assert.equal(pathNode.props.style.fontWeight, 500)
  assert.equal(sizeNode.props.style.color, 'var(--dsw-alias-label-secondary)')
  assert.equal(tokenNode.props.style.color, 'var(--dsw-alias-label-primary)')
  assert.equal(new Set([pathNode.props.style.color, sizeNode.props.style.color, tokenNode.props.style.color]).size, 3)
  const pendingTexts = translatedItems.find(item => item.props.key === 'd:\\project\\extra.md').props.children[0].props.children
    .map(child => child?.props?.children?.[0])
  assert.ok(pendingTexts.includes('<0.1 KB'))
  assert.ok(pendingTexts.includes('预计 2.5K tokens · 25.0%'))
  assert.equal(pendingTexts.includes('尚未进入当前上下文'), false)
  const disabledTexts = translatedItems.find(item => item.props.key === 'd:\\project\\paused.md').props.children[0].props.children
    .map(child => child?.props?.children?.[0])
  assert.ok(disabledTexts.includes('1 MB'))
  assert.equal(disabledTexts.includes('不参与必读要求'), false)
  assert.equal(disabledTexts.some(text => typeof text === 'string' && text.includes('tokens')), false)
  const smallTokenState = structuredClone(state)
  smallTokenState.session.items.find(item => item.relativePath === 'extra.md').contextTokens = 800
  const smallTokenMount = mount(reactStub([smallTokenState, draft, false, null, 'pick', true, searchItems, null, false]))
  const SmallTokenPanel = smallTokenMount.slots[0].component
  const smallTokenText = JSON.stringify(SmallTokenPanel({ t: key => smallTokenMount.dictionaries['required-reading'].zh[key] ?? key, sessionId: 's1' }))
  assert.ok(smallTokenText.includes('预计 0.8K tokens · 8.0%'))
  assert.ok(smallTokenText.includes('2 份 · 合计 6.8K tokens'))

  const isViewButton = node => node.type === 'button' && node.props.children?.[0] === 'items.viewFile'
  const viewButtons = collect(tree, isViewButton)
  assert.equal(viewButtons.length, 4, 'every listed document has a view button, including disabled and unreadable entries')
  assert.deepEqual(viewButtons.map(node => node.props.disabled), [false, true, false, false])
  viewButtons[1].props.onClick()
  assert.equal(mounted.openedResources.length, 0, 'an unreadable document does not try to open a missing path')
  viewButtons[0].props.onClick()
  viewButtons[2].props.onClick()
  viewButtons[3].props.onClick()
  assert.deepEqual(mounted.openedResources, [
    'dsh-resource://file/session/s1/D:/project/guide.md',
    'dsh-resource://file/session/s1/D:/project/paused.md',
    'dsh-resource://file/session/s1/D:/project/extra.md',
  ])
  const encodedState = structuredClone(state)
  encodedState.session.items.find(item => item.relativePath === 'extra.md').displayPath = 'D:\\项目 资料\\说明 一.md'
  const encodedMount = mount(reactStub([encodedState, draft, false, null, 'pick', true, searchItems, null, false]))
  const EncodedPanel = encodedMount.slots[0].component
  const encodedButtons = collect(EncodedPanel({ t: key => key, sessionId: 's1' }), isViewButton)
  encodedButtons[3].props.onClick()
  assert.deepEqual(encodedMount.openedResources, [
    'dsh-resource://file/session/s1/D:/%E9%A1%B9%E7%9B%AE%20%E8%B5%84%E6%96%99/%E8%AF%B4%E6%98%8E%20%E4%B8%80.md',
  ])
  const failureUpdates = []
  const failingMount = mount(
    reactStub([state, draft, false, null, 'pick', true, searchItems, null, false], failureUpdates),
    () => { throw new Error('sidebar service failed') },
  )
  const FailingPanel = failingMount.slots[0].component
  const failingButtons = collect(FailingPanel({ t: key => key, sessionId: 's1' }), isViewButton)
  failingButtons[0].props.onClick()
  assert.ok(failureUpdates.some(update => update.index === 3 && update.value?.tone === 'error' && update.value?.text === 'item.viewFailed'))

  const withNotice = mount(reactStub([state, draft, false, { tone: 'ok', text: 'notice-text' }]))
  const NoticePanel = withNotice.slots[0].component
  const noticeTree = NoticePanel({ t: key => key, sessionId: 's1' })
  const noticeNode = noticeTree.props.children.find(child => child?.props?.role === 'status')
  assert.ok(noticeNode, 'status notice renders')
  assert.equal(noticeNode.props.style.flex, '0 0 auto', 'notice does not stretch to fill the panel')

  const unknownWindowState = {
    ...state,
    session: { ...state.session, tokenUsage: { available: true, contextWindow: null } },
  }
  const unknownMount = mount(reactStub([unknownWindowState, draft, false, null, 'pick', true, searchItems, null, false]))
  const UnknownPanel = unknownMount.slots[0].component
  const unknownTree = UnknownPanel({ t: key => key, sessionId: 's1' })
  const unknownBars = collect(unknownTree, node => node.props?.role === 'progressbar')
  assert.equal(unknownBars.length, 0)
  assert.ok(JSON.stringify(unknownTree).includes('total.windowUnknown'))
  assert.ok(JSON.stringify(unknownTree).includes('item.context.measured'))

  const allDisabledState = {
    ...state,
    session: { ...state.session, items: state.session.items.filter(item => item.disabled === true) },
  }
  const disabledMount = mount(reactStub([allDisabledState, draft, false, null, 'pick', true, searchItems, null, false]))
  const DisabledPanel = disabledMount.slots[0].component
  const disabledTree = DisabledPanel({ t: key => key, sessionId: 's1' })
  assert.equal(JSON.stringify(disabledTree).includes('total.title'), false, 'no total row when there is no estimable enabled document')
})

test('panel renders an explicit off switch as inactive when the Session has not been enabled', () => {
  const config = {
    documents: ['guide.md'],
    agentDocuments: [],
    maxTotalBytes: 262144,
  }
  const state = {
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config,
    session: {
      id: 's1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: false,
      ready: false,
      blocking: false,
      missingCount: 1,
      pendingBytes: 5,
      maxTotalBytes: 262144,
      overLimit: false,
      projectRoot: { realRoot: 'D:\\project' },
      items: [{
        key: 'd:\\project\\guide.md',
        configuredPath: 'guide.md',
        displayPath: 'D:\\project\\guide.md',
        relativePath: 'guide.md',
        origin: 'user',
        status: 'pending',
        valid: true,
        bytes: 5,
      }],
    },
  }
  const draft = {
    maxTotalBytes: '262144',
  }
  const mounted = mount(reactStub([state, draft, false, null]))
  const Panel = mounted.slots[0].component
  const text = JSON.stringify(Panel({ t: key => key, sessionId: 's1' }))
  assert.ok(text.includes('summary.inactive'))
  assert.ok(text.includes('session.switch'))
  assert.ok(text.includes('items.force'))
})

test('panel refreshes automatically after agent-driven changes and keeps an unsaved limit draft', async () => {
  const payloadFor = (status) => ({
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config: { maxTotalBytes: 262144 },
    session: {
      id: 's1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: true,
      ready: status === 'read',
      blocking: status !== 'read',
      missingCount: status === 'read' ? 0 : 1,
      pendingBytes: status === 'read' ? 0 : 12,
      maxTotalBytes: 262144,
      overLimit: false,
      tokenUsage: { available: true, contextWindow: 10000 },
      projectRoot: { realRoot: 'D:\\project' },
      items: [{
        key: 'd:\\project\\agent.md',
        configuredPath: 'agent.md',
        displayPath: 'D:\\project\\agent.md',
        relativePath: 'agent.md',
        origin: 'agent',
        status,
        valid: true,
        bytes: 12,
        ...(status === 'read'
          ? { readSeq: 8, via: 'auto', contextTokens: 6000, contextTokensKind: 'measured' }
          : { contextTokens: 2500, contextTokensKind: 'estimated' }),
      }],
    },
  })
  const signals = { running: false, entries: [] }
  const payloads = [payloadFor('pending'), payloadFor('read')]
  const requests = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init })
    const payload = payloads[Math.min(requests.length - 1, payloads.length - 1)]
    return { ok: true, status: 200, json: async () => structuredClone(payload) }
  }
  try {
    const runtime = interactiveReact()
    const mounted = mount(runtime.react)
    const Panel = mounted.slots[0].component
    runtime.start(Panel, {
      t: key => key,
      sessionId: 's1',
      useSession: select => select({ running: signals.running }),
      useConversation: select => select({ views: { grouped: () => ({ entries: signals.entries }) } }),
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(requests.length, 1, 'opening the panel loads the current snapshot once')
    assert.equal(requests[0].init.cache, 'no-store')
    assert.ok(JSON.stringify(runtime.tree).includes('item.status.pending'))

    const numberInput = () => collect(runtime.tree, node => node.type === 'input' && node.props.type === 'number')[0]
    numberInput().props.onChange({ target: { value: '999' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(numberInput().props.value, '999')

    signals.running = true
    signals.entries = [{ key: 'reading-gate-message' }]
    runtime.rerender()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(requests.length, 2, 'a Session lifecycle or durable chat-row change reloads the snapshot without pressing Refresh')
    const refreshedText = JSON.stringify(runtime.tree)
    assert.ok(refreshedText.includes('item.status.read'))
    assert.equal(refreshedText.includes('item.status.pending'), false)
    assert.equal(numberInput().props.value, '999', 'background refresh preserves an unsaved configuration draft')

    signals.running = false
    runtime.rerender()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(requests.length, 3, 'the end of the running interval also refreshes the panel')
    assert.equal(numberInput().props.value, '999')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('copy button copies only enabled required document absolute paths one per line', async () => {
  const state = {
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config: { maxTotalBytes: 262144 },
    session: {
      id: 's1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: true,
      ready: false,
      blocking: true,
      missingCount: 2,
      pendingBytes: 12,
      maxTotalBytes: 262144,
      overLimit: false,
      projectRoot: { realRoot: 'D:\\project' },
      items: [{
        key: 'd:\\project\\guide.md', configuredPath: 'guide.md', displayPath: 'D:\\project\\guide.md', relativePath: 'guide.md',
        origin: 'user', status: 'read', valid: true, bytes: 32330, disabled: false,
      }, {
        key: 'd:\\project\\missing.md', configuredPath: 'missing.md', displayPath: 'D:\\project\\missing.md', relativePath: 'missing.md',
        origin: 'user', status: 'unreadable', valid: false, disabled: false, message: '文件不存在',
      }, {
        key: 'd:\\project\\paused.md', configuredPath: 'paused.md', displayPath: 'D:\\project\\paused.md', relativePath: 'paused.md',
        origin: 'user', status: 'disabled', valid: true, bytes: 10, disabled: true,
      }, {
        key: 'd:\\project\\extra.md', configuredPath: 'extra.md', displayPath: 'D:\\project\\extra.md', relativePath: 'extra.md',
        origin: 'agent', status: 'pending', valid: true, bytes: 12, disabled: false,
      }],
    },
  }
  const updates = []
  const mounted = mount(reactStub([state, { maxTotalBytes: '262144' }, false, null], updates))
  const Panel = mounted.slots[0].component
  const zh = mounted.dictionaries['required-reading'].zh
  const t = key => zh[key] ?? key
  const tree = Panel({ t, sessionId: 's1' })
  assert.ok(JSON.stringify(tree).includes('把当前会话已启用的 3 份必读文档绝对路径'))
  const copyButton = collect(tree, node => node.type === 'button' && node.props.children?.[0] === zh['transfer.copy'])[0]
  assert.ok(copyButton)
  assert.equal(copyButton.props.disabled, false)
  const originalNavigator = globalThis.window.navigator
  try {
    const written = []
    globalThis.window.navigator = { clipboard: { writeText: async value => { written.push(value) } } }
    copyButton.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(written, ['D:\\project\\guide.md\nD:\\project\\missing.md\nD:\\project\\extra.md'])
    assert.equal(written[0].includes('paused.md'), false, 'disabled documents are not copied')
    const copiedNotice = updates.findLast(update => update.index === 3)
    assert.equal(copiedNotice.value.tone, 'ok')
    assert.equal(copiedNotice.value.text, zh['transfer.copied'].replace('{count}', '3'))

    const emptyState = structuredClone(state)
    emptyState.session.items = []
    const emptyUpdates = []
    const emptyMount = mount(reactStub([emptyState, { maxTotalBytes: '262144' }, false, null], emptyUpdates))
    const EmptyPanel = emptyMount.slots[0].component
    const emptyZh = emptyMount.dictionaries['required-reading'].zh
    const emptyTree = EmptyPanel({ t: key => emptyZh[key] ?? key, sessionId: 's1' })
    const emptyCopy = collect(emptyTree, node => node.type === 'button' && node.props.children?.[0] === emptyZh['transfer.copy'])[0]
    emptyCopy.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(written.length, 1, 'an empty list does not call the clipboard')
    const emptyNotice = emptyUpdates.findLast(update => update.index === 3)
    assert.equal(emptyNotice.value.tone, 'normal')
    assert.equal(emptyNotice.value.text, emptyZh['transfer.copyNone'])

    globalThis.window.navigator = {}
    updates.length = 0
    copyButton.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    const failedNotice = updates.findLast(update => update.index === 3)
    assert.equal(failedNotice.value.tone, 'error')
    assert.ok(failedNotice.value.text.includes(zh['transfer.clipboardUnavailable']))
  } finally {
    if (originalNavigator === undefined) delete globalThis.window.navigator
    else globalThis.window.navigator = originalNavigator
  }
})

test('paste box imports text through the host action and reports imported and skipped counts', async () => {
  const state = {
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config: { maxTotalBytes: 262144 },
    session: {
      id: 's1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: true,
      ready: false,
      blocking: true,
      missingCount: 1,
      pendingBytes: 12,
      maxTotalBytes: 262144,
      overLimit: false,
      projectRoot: { realRoot: 'D:\\project' },
      items: [],
    },
  }
  const draft = { maxTotalBytes: '262144' }
  const pasteInitial = '"paste-a.md"\n\npaste-b.md\nmissing.md'
  const updates = []
  const mounted = mount(reactStub([
    state, draft, false, null, '', false, [], null, false, 0, pasteInitial,
  ], updates))
  const Panel = mounted.slots[0].component
  const zh = mounted.dictionaries['required-reading'].zh
  const t = key => zh[key] ?? key
  const tree = Panel({ t, sessionId: 's1' })
  const textarea = collect(tree, node => node.type === 'textarea')[0]
  assert.equal(textarea.props.rows, 3)
  assert.equal(textarea.props.value, pasteInitial)
  assert.equal(textarea.props.placeholder, zh['transfer.pastePlaceholder'])
  assert.equal(textarea.props.disabled, false)
  textarea.props.onChange({ target: { value: 'changed draft' } })
  assert.deepEqual(updates.findLast(update => update.index === 10), { index: 10, value: 'changed draft' })
  updates.length = 0
  const importButton = collect(tree, node => node.type === 'button' && node.props.children?.[0] === zh['transfer.paste'])[0]
  assert.ok(importButton)
  assert.equal(importButton.props.disabled, false)

  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init })
    if (String(url) === '/api/required-reading.action') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          added: ['D:\\project\\paste-a.md', 'D:\\project\\paste-b.md'],
          reactivated: ['D:\\project\\guide.md'],
          skipped: ['missing.md（文件不存在）'],
        }),
      }
    }
    return { ok: true, status: 200, json: async () => state }
  }
  try {
    importButton.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(requests[0].url, '/api/required-reading.action')
    const sent = JSON.parse(requests[0].init.body)
    assert.equal(sent.action, 'importUserPaths')
    assert.equal(sent.sessionId, 's1')
    assert.equal(sent.text, pasteInitial)
    assert.ok(requests.some(request => request.url === '/api/required-reading.state?sessionId=s1'))
    assert.ok(updates.some(update => update.index === 10 && update.value === ''), 'a successful import clears the paste box')
    const expected = zh['transfer.importedPartial']
      .replace('{count}', '3')
      .replace('{skipped}', '1')
      .replace('{details}', 'missing.md（文件不存在）')
    const notice = updates.findLast(update => update.index === 3)
    assert.equal(notice.value.tone, 'normal')
    assert.equal(notice.value.text, expected)
    assert.equal(notice.value.text, '已加入或恢复启用 3 份，跳过 1 份：missing.md（文件不存在）')

    const emptyUpdates = []
    const emptyMount = mount(reactStub([
      state, draft, false, null, '', false, [], null, false, 0, '   ',
    ], emptyUpdates))
    const EmptyPanel = emptyMount.slots[0].component
    const emptyZh = emptyMount.dictionaries['required-reading'].zh
    const emptyTree = EmptyPanel({ t: key => emptyZh[key] ?? key, sessionId: 's1' })
    const emptyButton = collect(emptyTree, node => node.type === 'button' && node.props.children?.[0] === emptyZh['transfer.paste'])[0]
    const requestCount = requests.length
    emptyButton.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(requests.length, requestCount, 'blank paste does not call the host')
    assert.equal(emptyUpdates.findLast(update => update.index === 3).value.text, emptyZh['transfer.empty'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('per-document subagent switch posts its own action and keeps the independent main requirement', async () => {
  const state = {
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config: { maxTotalBytes: 262144 },
    session: {
      id: 's1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: true,
      ready: false,
      blocking: true,
      missingCount: 1,
      pendingBytes: 12,
      maxTotalBytes: 262144,
      overLimit: false,
      rootSessionId: 's1',
      isSubagent: false,
      projectRoot: { realRoot: 'D:\\project' },
      items: [{
        key: 'd:\\project\\agent.md',
        configuredPath: 'agent.md',
        displayPath: 'D:\\project\\agent.md',
        relativePath: 'agent.md',
        origin: 'agent',
        status: 'pending',
        valid: true,
        bytes: 12,
        disabled: false,
        subagentRequired: false,
      }],
    },
  }
  const updatedState = structuredClone(state)
  updatedState.session.items[0].subagentRequired = true
  const updates = []
  const mounted = mount(reactStub([state, { maxTotalBytes: '262144' }, false, null], updates))
  const Panel = mounted.slots[0].component
  const tree = Panel({ t: key => key, sessionId: 's1' })
  const toggle = collect(tree, node => node.type === 'button' && node.props.role === 'switch'
    && typeof node.props['aria-label'] === 'string' && node.props['aria-label'].startsWith('items.subagentRequired'))[0]
  assert.equal(toggle.props['aria-checked'], 'false')
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: init?.body })
    if (String(url) === '/api/required-reading.action') {
      return { ok: true, status: 200, json: async () => ({ ok: true, subagentRequired: true }) }
    }
    return { ok: true, status: 200, json: async () => updatedState }
  }
  try {
    toggle.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(requests[0].url, '/api/required-reading.action')
    const sent = JSON.parse(requests[0].body)
    assert.equal(sent.action, 'setDocumentSubagentRequired')
    assert.equal(sent.key, 'd:\\project\\agent.md')
    assert.equal(sent.required, true)
    assert.equal(sent.sessionId, 's1')
    assert.equal(sent.disabled, undefined, 'the subagent switch does not reuse the main disabled action')
    assert.ok(updates.some(update => update.index === 3 && update.value?.tone === 'ok' && update.value?.text === 'item.subagentEnabledNotice'))
    assert.equal(requests[1].url, '/api/required-reading.state?sessionId=s1')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a subagent panel mirrors the main switch and shows inherited documents as read-only', () => {
  const state = {
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config: { maxTotalBytes: 262144 },
    session: {
      id: 'child-1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: true,
      rootSessionId: 'root-1',
      isSubagent: true,
      ready: false,
      blocking: true,
      missingCount: 2,
      pendingBytes: 19,
      maxTotalBytes: 262144,
      overLimit: false,
      projectRoot: { realRoot: 'D:\\project' },
      items: [{
        key: 'd:\\project\\shared.md',
        configuredPath: 'shared.md',
        displayPath: 'D:\\project\\shared.md',
        relativePath: 'shared.md',
        origin: 'inherited',
        status: 'pending',
        valid: true,
        bytes: 12,
        disabled: false,
        subagentRequired: true,
      }, {
        key: 'd:\\project\\child-extra.md',
        configuredPath: 'D:\\project\\child-extra.md',
        displayPath: 'D:\\project\\child-extra.md',
        relativePath: 'child-extra.md',
        origin: 'agent',
        status: 'pending',
        valid: true,
        bytes: 7,
        disabled: false,
        subagentRequired: false,
      }],
    },
  }
  const mounted = mount(reactStub([state, { maxTotalBytes: '262144' }, false, null, 'pick', false, [], null, false]))
  const Panel = mounted.slots[0].component
  const zh = mounted.dictionaries['required-reading'].zh
  const translatedText = key => zh[key] ?? key
  const tree = Panel({ t: translatedText, sessionId: 'child-1' })
  const switches = collect(tree, node => node.type === 'button' && node.props.role === 'switch')
  const sessionSwitch = switches.find(node => node.props['aria-label'] === translatedText('session.switch'))
  assert.ok(sessionSwitch)
  assert.equal(sessionSwitch.props['aria-checked'], 'true')
  assert.equal(sessionSwitch.props.disabled, true, 'a subagent mirrors the main switch instead of toggling independently')
  assert.ok(JSON.stringify(tree).includes(translatedText('session.subagentHint')))
  const documentSwitches = switches.filter(node => typeof node.props['aria-label'] === 'string'
    && node.props['aria-label'].startsWith(translatedText('items.subagentRequired')))
  assert.equal(documentSwitches.length, 2, 'inherited and child-local rows both show a switch')
  const inheritedSwitch = documentSwitches.find(node => node.props['aria-label'].includes('shared.md'))
  const localSwitch = documentSwitches.find(node => node.props['aria-label'].includes('child-extra.md'))
  assert.equal(inheritedSwitch.props['aria-checked'], 'true')
  assert.equal(inheritedSwitch.props.disabled, true)
  assert.equal(localSwitch.props['aria-checked'], 'false')
  assert.equal(localSwitch.props.disabled, false)

  const sections = tree.props.children.filter(Boolean)
  const inheritedPosition = sections.findIndex(section => JSON.stringify(section).includes(translatedText('items.inheritedTitle')))
  const userPosition = sections.findIndex(section => JSON.stringify(section).includes(translatedText('items.userTitle')))
  const agentPosition = sections.findLastIndex(section => JSON.stringify(section).includes(translatedText('items.agentTitle')))
  assert.ok(inheritedPosition >= 0 && inheritedPosition < userPosition && userPosition < agentPosition,
    `section positions: inherited=${inheritedPosition}, user=${userPosition}, agent=${agentPosition}`)
  const inheritedSection = sections[inheritedPosition]
  assert.ok(JSON.stringify(inheritedSection).includes(translatedText('items.inheritedNote')))
  assert.equal(JSON.stringify(inheritedSection).includes('child-extra.md'), false)
  const itemFor = key => collect(tree, node => node.type === 'div' && node.props.key === key)[0]
  const inheritedActions = itemFor('d:\\project\\shared.md').props.children[1].props.children.filter(Boolean)
  assert.deepEqual(inheritedActions.map(button => button.props.children[0]), [translatedText('items.viewFile'), translatedText('items.force')])
  const localActions = itemFor('d:\\project\\child-extra.md').props.children[1].props.children.filter(Boolean)
  assert.deepEqual(localActions.map(button => button.props.children[0]), [
    translatedText('items.viewFile'),
    translatedText('items.force'),
    translatedText('items.disable'),
    translatedText('items.removeAgent'),
  ])
  assert.ok(JSON.stringify(tree).includes(translatedText('config.agentDocs').replace('{count}', '1')))

  const inheritedCandidate = {
    kind: 'file',
    path: 'shared.md',
    selectable: true,
    alreadyConfigured: false,
    alreadyAgent: false,
    alreadyInherited: true,
    addPath: 'D:\\project\\shared.md',
    relativePath: 'shared.md',
  }
  const pickerMount = mount(reactStub([state, { maxTotalBytes: '262144' }, false, null, 'pick', true, [inheritedCandidate], null, false]))
  const PickerPanel = pickerMount.slots[0].component
  const pickerZh = pickerMount.dictionaries['required-reading'].zh
  const pickerTree = PickerPanel({ t: key => pickerZh[key] ?? key, sessionId: 'child-1' })
  assert.ok(JSON.stringify(pickerTree).includes(pickerZh['picker.inherited']))
  const inheritedButton = collect(pickerTree, node => node.type === 'button' && node.props.children?.[0] === pickerZh['picker.inheritedAction'])[0]
  assert.ok(inheritedButton)
  assert.equal(inheritedButton.props.disabled, true)
})

test('file picker supports arrow navigation, Enter selection, Tab directory drill, and Escape', async () => {
  const config = { documents: [], agentDocuments: [], maxTotalBytes: 262144 }
  const state = {
    ok: true,
    editable: true,
    sessionSwitchStorage: true,
    config,
    session: {
      id: 's1',
      live: true,
      status: 'idle',
      scopeKind: 'project',
      active: true,
      ready: true,
      blocking: false,
      missingCount: 0,
      pendingBytes: 0,
      maxTotalBytes: 262144,
      overLimit: false,
      projectRoot: { realRoot: 'D:\\project' },
      items: [],
    },
  }
  const draft = { maxTotalBytes: '262144' }
  const searchItems = [
    { kind: 'file', path: 'pick.md', selectable: true, alreadyConfigured: false, alreadyAgent: false, addPath: 'D:\\project\\pick.md', relativePath: 'pick.md' },
    { kind: 'file', path: 'guide.md', selectable: true, alreadyConfigured: true, alreadyAgent: false, addPath: 'D:\\project\\guide.md', relativePath: 'guide.md' },
    { kind: 'directory', path: 'docs', action: 'drill' },
  ]

  const updates = []
  const mounted = mount(reactStub([state, draft, false, null, 'pick', true, searchItems, null, false, 0], updates))
  const Panel = mounted.slots[0].component
  const tree = Panel({ t: key => key, sessionId: 's1' })
  const input = collect(tree, node => node.type === 'input' && node.props.type === 'search')[0]
  const options = collect(tree, node => node.props?.role === 'option')
  assert.equal(input.props.role, 'combobox')
  assert.equal(input.props['aria-expanded'], 'true')
  assert.equal(input.props['aria-activedescendant'], 'required-reading-option-s1-0')
  assert.equal(options[0].props['aria-selected'], 'true')
  assert.equal(options[1].props['aria-selected'], 'false')

  let prevented = false
  input.props.onKeyDown({ key: 'ArrowDown', preventDefault() { prevented = true }, isComposing: false })
  assert.equal(prevented, true)
  assert.deepEqual(updates.at(-1), { index: 9, value: 2 })

  updates.length = 0
  input.props.onKeyDown({ key: 'Escape', preventDefault() {}, isComposing: false })
  assert.deepEqual(updates.at(-1), { index: 5, value: false })

  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: init?.body })
    if (String(url) === '/api/required-reading.action') {
      return { ok: true, status: 200, json: async () => ({ ok: true, added: ['D:\\project\\pick.md'], skipped: [] }) }
    }
    return { ok: true, status: 200, json: async () => state }
  }
  try {
    updates.length = 0
    let enterPrevented = false
    input.props.onKeyDown({ key: 'Enter', preventDefault() { enterPrevented = true }, isComposing: false })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(enterPrevented, true)
    assert.equal(requests[0].url, '/api/required-reading.action')
    const sent = JSON.parse(requests[0].body)
    assert.equal(sent.action, 'addUser')
    assert.equal(sent.path, 'D:\\project\\pick.md')
    assert.equal(sent.sessionId, 's1')
    assert.ok(updates.some(update => update.index === 5 && update.value === false))
    assert.ok(updates.some(update => update.index === 4 && update.value === ''))
  } finally {
    globalThis.fetch = originalFetch
  }

  const directoryUpdates = []
  const directoryMounted = mount(reactStub([state, draft, false, null, 'do', true, searchItems, null, false, 2], directoryUpdates))
  const DirectoryPanel = directoryMounted.slots[0].component
  const directoryTree = DirectoryPanel({ t: key => key, sessionId: 's1' })
  const directoryInput = collect(directoryTree, node => node.type === 'input' && node.props.type === 'search')[0]
  let tabPrevented = false
  directoryInput.props.onKeyDown({ key: 'Tab', preventDefault() { tabPrevented = true }, isComposing: false })
  assert.equal(tabPrevented, true)
  assert.ok(directoryUpdates.some(update => update.index === 4 && update.value === 'docs/'))
})
