/**
 * Web client half of the required-reading gate.
 *
 * It contributes one right-sidebar tab. The tab asks the Host for the current
 * Session's receipt status, edits that Session's document list through Host
 * routes, and can send one forced reading message through the same agent path
 * as the gate's own reading messages. Only the global size limit uses the
 * configuration editor.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-required-reading',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'required-reading'
    const PANEL_ID = 'required-reading-panel'
    const PANEL_KIND = 'required-reading'
    const STATE_ROUTE = '/api/required-reading.state'
    const ACTION_ROUTE = '/api/required-reading.action'
    const SEARCH_ROUTE = '/api/required-reading.search'

    const zh = {
      'panel.title': '必读门',
      'panel.description': '让当前会话及其子代理的必读文档在开始和压缩后先进入各自的模型上下文，未读完前拒绝实际操作。',
      'panel.subtitle': '这里只看当前会话。必读文档由插件从磁盘完整注入；普通工具在全部必读项读完前会被拒绝。',
      'loading': '正在读取必读状态…',
      'refresh': '刷新状态',
      'loadFailed': '读取状态失败：{error}',
      'summary.title': '当前会话',
      'summary.ready': '当前启用的必读文档已全部读完。',
      'summary.allDisabled': '当前清单中的文档都已禁用，没有必读要求。',
      'summary.pending': '还缺 {count} 项必读文档，当前普通工具会被拒绝。',
      'summary.overLimit': '还缺 {count} 项；待注入内容超过单次上限，无法自动注入。',
      'summary.inactive': '本会话未开启必读门：不会自动注入、拦截工具或接受 Agent 补充。',
      'summary.outside': '当前会话没有可用的本机项目根目录，本插件不参与。',
      'summary.remote': '当前会话在另一台执行主机上；第一版只支持本机文档。',
      'summary.empty': '清单为空：请先在下方添加必读文档。',
      'summary.absent': '这个会话当前没有加载，无法读取实时状态。',
      'summary.error': '读取当前会话状态时出错：{error}',
      'summary.pendingBytes': '待注入 {pending} 字节，单次上限 {limit} 字节。',
      'total.title': '文档占用合计',
      'total.context': '{count} 份 · 合计 {tokens} tokens',
      'total.window': '窗口 {window} · {percent}%',
      'total.windowUnknown': '当前上下文窗口未知',
      'total.note': '合计是当前会话清单中启用文档的校准估算之和；禁用、不可读且没有估算值的文档不计入，已注入和尚未注入的文档分别按节点估算与预计值计算。它不包含历史里已保留的旧副本，也不代表整个会话的实际上下文或计费。',
      'session.switch': '启用必读门（主会话统一控制所有子代理）',
      'session.switchHint': '每个主会话默认关闭。主会话打开后，开关同步到整棵代理树：已经存在和以后派生的所有子代理、孙代理都自动生效；主会话关闭时，所有后代一起停止要求。子代理面板只显示同步状态，不能单独修改。',
      'session.subagentHint': '这是子代理会话。必读门由最高层主会话统一开关：主会话开它就开，主会话关它就关，不能在这里单独修改。你仍可管理本会话自己的专属追加文档。',
      'session.enabled': '已在主会话启用必读门；当前会话及其所有子代理已同步生效。',
      'session.disabled': '已关闭主会话的必读门；所有子代理同步停止要求，已有日志不会被改动。',
      'session.toggleFailed': '切换会话开关失败：{error}',
      'session.storageMissing': '当前部署没有 profile 目录，会话开关和清单只在本次运行内有效。',
      'items.userTitle': '用户指定的必读文档',
      'items.agentTitle': 'Agent 补充文档',
      'items.userEmpty': '你还没有指定必读文档，可在上方配置区添加。',
      'items.agentEmpty': 'Agent 目前没有补充文档。',
      'items.force': '强制读一次',
      'items.forceAll': '全部重读一次',
      'items.subagentRequired': '子代理必读',
      'items.subagentHint': '打开后，当前会话的所有后代都必须阅读这份文档。它与当前会话自己是否禁用这份文档互不影响。',
      'items.inheritedTitle': '上级会话要求子代理必读的公共文档',
      'items.inheritedEmpty': '上级会话目前没有指定公共的子代理必读文档。',
      'items.inheritedNote': '这些公共文档由上级会话的“子代理必读”开关控制，所有下级子代理都要在自己的上下文中完整读完；不能在子代理这里禁用或移除。',
      'items.viewFile': '查看文件',
      'items.removeAgent': '移除 Agent 补充',
      'items.removeUser': '移除用户文档',
      'items.disable': '禁用必读',
      'items.enable': '启用必读',
      'items.disableNote': '“禁用必读”不会删除条目；禁用的文档仍留在列表中，并被 Agent 补充接口视为已存在，但不会自动注入、阻挡工具或计入待读数量。“子代理必读”是另一个独立开关：它只决定当前会话的所有后代是否也必须阅读这份文档，不影响当前会话自己的必读要求。',
      'items.tokenNote': '这些数字是校准后的上下文占用估算。DSH tokenMeter 把所有文本按每 4 个字符约 1 个 token 计算；本机实测的服务商用量约为该字符估算的 2.4 倍，因此面板把已注入文档的 DSH 节点估算和尚未注入文档的预计值都统一乘以 2.4 后显示。百分比以当前模型上下文窗口为分母。实际用量会随中英文比例、代码密度和模型变化，逐文档数值仍是估算值，实际用量以服务商报告为准。',
      'items.note': '“强制读一次”会发送一条标明“不需要回复”的阅读消息；空闲会话开始新回合，运行中的会话排到下一步，模型仍可能简短确认。正文成功进入上下文后“已读”才会更新；人工点“查看文件”不算已读。',
      'item.status.read': '已读',
      'item.status.pending': '待读',
      'item.status.changed': '已变更，待重读',
      'item.status.unreadable': '不可读',
      'item.status.disabled': '已禁用',
      'item.disabledNotice': '已禁用必读：{path}',
      'item.enabledNotice': '已启用必读：{path}',
      'item.disableFailed': '切换禁用状态失败：{error}',
      'item.subagentEnabledNotice': '已要求子代理必读：{path}',
      'item.subagentDisabledNotice': '已取消对子代理的必读要求：{path}',
      'item.subagentToggleFailed': '切换子代理必读状态失败：{error}',
      'item.size': '{size}',
      'item.context.measured': '估算 {tokens} tokens',
      'item.context.estimated': '预计 {tokens} tokens',
      'item.forceSent': '已发送 1 份文档的阅读消息，模型下一步会收到它。',
      'item.forceSteered': '会话正在运行，阅读消息已排入下一步。',
      'item.forceAllSent': '已发送 {count} 份文档的阅读消息。',
      'item.forceFailed': '发送失败：{error}',
      'item.agentRemoved': '已移除 Agent 补充文档：{path}',
      'item.userRemoved': '已移除用户文档：{path}',
      'item.removeFailed': '移除失败：{error}',
      'item.viewFailed': '打开右侧文件浏览失败：{error}',
      'config.title': '配置',
      'config.hint': '添加、移除或禁用文档只作用于当前会话并立即保存；单次注入上限是全局设置，修改后点“保存上限”。',
      'config.agentDocs': '当前会话的 Agent 补充文档：{count} 份。它们与用户清单分开保存在本会话记录里，可在下方列表逐项移除。',
      'transfer.title': '会话间快搬',
      'transfer.copyLabel': '复制必读文档路径',
      'transfer.copyHint': '把当前会话已启用的 {count} 份必读文档绝对路径复制为纯文本，每行一个；不含已禁用文档。',
      'transfer.copy': '复制全部路径',
      'transfer.copyNone': '当前没有已启用的必读文档可复制。',
      'transfer.copied': '已复制 {count} 份必读文档的绝对路径。',
      'transfer.copyFailed': '复制路径失败：{error}',
      'transfer.clipboardUnavailable': '浏览器剪贴板不可用。',
      'transfer.pasteLabel': '粘贴文档路径',
      'transfer.pastePlaceholder': '每行粘贴一个文档路径；支持绝对路径或相对当前项目根目录的路径。',
      'transfer.pasteHint': '导入的路径会立即加入当前会话的“用户指定必读文档”：已禁用的已有条目会重新启用，重复项、不可读或已继承的路径会跳过并说明原因，不修改其它会话。',
      'transfer.paste': '导入为必读文档',
      'transfer.empty': '请先粘贴至少一个文档路径。',
      'transfer.imported': '已加入或恢复启用 {count} 份必读文档。',
      'transfer.importedPartial': '已加入或恢复启用 {count} 份，跳过 {skipped} 份：{details}',
      'transfer.notImported': '没有加入任何文档：{details}',
      'transfer.importFailed': '导入失败：{error}',
      'picker.title': '搜索并添加文档（DSH @ 文件查找）',
      'picker.placeholder': '输入文件名或路径；留空列出工作区文件',
      'picker.hint': '候选悬浮在搜索框上方，来自 DSH 的 @ 文件查找服务。目录可点进去继续筛选；点击文件会立即加入用户清单。若 @ 查找当前不可用，可点行末“选择文件…”打开系统文件选择对话框。',
      'picker.group': '文件与文件夹',
      'picker.keys': '↑↓ 选择 · Enter 确认 · Esc 关闭',
      'picker.keyHint': '当前高亮项按 Enter 会添加文件（目录则进入）；Tab 也可进入目录。',
      'picker.browse': '选择文件…',
      'picker.searching': '正在查找…',
      'picker.empty': '没有匹配的文件或目录。',
      'picker.searchFailed': '文件查找失败：{error}',
      'picker.enter': '进入目录',
      'picker.add': '添加',
      'picker.configured': '已在用户清单',
      'picker.agent': 'Agent 已补充；选择后会转为用户指定',
      'picker.inherited': '上级会话已要求子代理必读，无需重复添加',
      'picker.inheritedAction': '已要求',
      'picker.directory': '目录（仅用于继续筛选，不能单独作为必读项）',
      'picker.added': '已加入用户必读清单：{path}',
      'picker.addFailed': '添加文档失败：{error}',
      'picker.nativeAdded': '已从系统文件选择对话框添加 {count} 份文档。',
      'picker.nativeCancelled': '已取消系统文件选择。',
      'picker.nativeFailed': '系统文件选择失败：{error}',
      'config.limit': '单次注入上限（字节）',
      'config.limitHint': '待读文档合计超过它时不会自动注入；默认 262144 字节。面板内可调范围 1024–4194304。',
      'config.save': '保存上限',
      'config.saved': '上限已保存。插件已按新配置重新加载。',
      'config.saveFailed': '保存上限失败：{error}',
      'config.readonly': '当前部署没有可用的配置编辑器，单次注入上限只能查看；当前会话的文档清单仍可独立修改。',
      'config.noSession': '先打开一个会话，才能查看该会话的阅读状态。',
      'project.root': '当前会话项目根目录：{root}',
      'common.busy': '处理中…',
    }

    const en = {
      'panel.title': 'Required reading',
      'panel.description': 'Injects required documents for this Session and its subagents before work and after compaction; blocks ordinary tools until each enabled document is present in the Session that needs it.',
      'panel.subtitle': 'This tab reads only the current Session. The plugin injects full documents from disk and rejects ordinary tools until every required document has been read.',
      'loading': 'Loading reading status…',
      'refresh': 'Refresh status',
      'loadFailed': 'Could not load status: {error}',
      'summary.title': 'Current Session',
      'summary.ready': 'All enabled required documents have been read.',
      'summary.allDisabled': 'Every document in the current list is disabled, so nothing is required.',
      'summary.pending': '{count} required document(s) are still missing; ordinary tools are blocked.',
      'summary.overLimit': '{count} required document(s) are missing, and their combined size exceeds the per-injection limit.',
      'summary.inactive': 'The gate is off in this Session: nothing is injected or blocked, and the agent cannot add required documents.',
      'summary.outside': 'This Session has no usable local project root, so this plugin does not participate.',
      'summary.remote': 'This Session runs on another execution host; version 1 supports local documents only.',
      'summary.empty': 'The document list is empty. Add required documents below.',
      'summary.absent': 'This Session is not loaded, so its live status is unavailable.',
      'summary.error': 'Could not evaluate this Session: {error}',
      'summary.pendingBytes': '{pending} bytes pending; per-injection limit is {limit} bytes.',
      'total.title': 'Documents total',
      'total.context': '{count} document(s) · {tokens} tokens total',
      'total.window': 'window {window} · {percent}%',
      'total.windowUnknown': 'Current context window unknown',
      'total.note': 'The total is the sum of calibrated estimates for enabled documents with values in this Session. Disabled documents and unreadable documents without estimates are excluded; injected and pending documents use node estimates and projected values respectively. It excludes older copies still retained in history and is not the actual context usage or billing of the whole Session.',
      'session.switch': 'Enable required reading (main Session controls all subagents)',
      'session.switchHint': 'Each main Session starts off. Turning it on applies the switch to the whole agent tree: all existing and future subagents and their descendants follow automatically. Turning it off stops the requirement for every descendant as well. Subagent panels mirror this state and cannot change it independently.',
      'session.subagentHint': 'This is a subagent Session. The top-level main Session controls its gate for the whole tree; it turns on and off here automatically and cannot be changed independently. You can still manage this Session’s own extra documents.',
      'session.enabled': 'Required reading is enabled in the main Session; this Session and all subagents now follow it.',
      'session.disabled': 'Required reading is disabled in the main Session; all subagents stop requiring it as well. Existing history is unchanged.',
      'session.toggleFailed': 'Could not change the Session switch: {error}',
      'session.storageMissing': 'This deployment has no profile directory, so Session switches and lists last only for this run.',
      'items.userTitle': 'User-specified required documents',
      'items.agentTitle': 'Agent-added documents',
      'items.userEmpty': 'You have not specified any required documents yet. Add them in the configuration section above.',
      'items.agentEmpty': 'The agent has not added any documents.',
      'items.force': 'Read once',
      'items.forceAll': 'Read all once',
      'items.subagentRequired': 'Required for subagents',
      'items.subagentHint': 'When on, every descendant of this Session must read this document. This is independent of whether this Session itself has the document disabled.',
      'items.inheritedTitle': 'Shared subagent documents assigned by a parent Session',
      'items.inheritedEmpty': 'No parent Session currently assigns shared subagent documents.',
      'items.inheritedNote': 'These shared documents are controlled by a parent Session’s “Required for subagents” switches. Every descendant must read them in its own context; they cannot be disabled or removed from this subagent.',
      'items.viewFile': 'View file',
      'items.removeAgent': 'Remove agent addition',
      'items.removeUser': 'Remove user document',
      'items.disable': 'Disable required reading',
      'items.enable': 'Enable required reading',
      'items.disableNote': '“Disable required reading” keeps the entry in the list. The agent supplement tool still treats it as existing, but the plugin will not inject it, block tools for it, or count it as pending. “Required for subagents” is a separate switch: it only decides whether every descendant of this Session must read the document, without changing this Session’s own requirement.',
      'items.tokenNote': 'These numbers are calibrated context-usage estimates. DSH tokenMeter prices every text at about one token per four characters; measurements on this machine showed provider usage about 2.4× that character estimate, so the panel multiplies both the DSH node estimate for injected documents and the projected value for pending documents by 2.4. The percentage uses the current model context window as its denominator. Actual usage varies with the language mix, code density, and model, so per-document values remain estimates; provider-reported usage is authoritative.',
      'items.note': '“Read once” sends a reading message marked “no reply needed”; an idle Session starts a turn, while a running Session queues it for the next step. The model may still send a short acknowledgement. “Read” updates only after the content enters the Session context; viewing a file manually does not mark it read.',
      'item.status.read': 'Read',
      'item.status.pending': 'Pending',
      'item.status.changed': 'Changed — reread',
      'item.status.unreadable': 'Unreadable',
      'item.status.disabled': 'Disabled',
      'item.disabledNotice': 'Disabled required reading: {path}',
      'item.enabledNotice': 'Enabled required reading: {path}',
      'item.disableFailed': 'Could not change the disabled state: {error}',
      'item.subagentEnabledNotice': 'Required subagent reading enabled for: {path}',
      'item.subagentDisabledNotice': 'Required subagent reading disabled for: {path}',
      'item.subagentToggleFailed': 'Could not change the subagent requirement: {error}',
      'item.size': '{size}',
      'item.context.measured': 'Estimate {tokens} tokens',
      'item.context.estimated': 'Projected {tokens} tokens',
      'item.forceSent': 'A reading message for 1 document was sent; the model receives it at the next step.',
      'item.forceSteered': 'The Session is running; the reading message was queued for its next step.',
      'item.forceAllSent': 'A reading message for {count} documents was sent.',
      'item.forceFailed': 'Could not send: {error}',
      'item.agentRemoved': 'Removed agent-added document: {path}',
      'item.userRemoved': 'Removed user document: {path}',
      'item.removeFailed': 'Could not remove: {error}',
      'item.viewFailed': 'Could not open the file in the right sidebar: {error}',
      'config.title': 'Configuration',
      'config.hint': 'Adding, removing, or disabling a document affects only the current Session and saves immediately. The per-injection limit is global and uses “Save limit”.',
      'config.agentDocs': 'Agent-added documents in this Session: {count}. They are stored with this Session separately from your user list and can be removed one by one below.',
      'transfer.title': 'Move required documents between Sessions',
      'transfer.copyLabel': 'Copy required document paths',
      'transfer.copyHint': 'Copies the absolute paths of this Session’s {count} enabled required document(s) as plain text, one per line. Disabled documents are excluded.',
      'transfer.copy': 'Copy all paths',
      'transfer.copyNone': 'There are no enabled required documents to copy.',
      'transfer.copied': 'Copied the absolute paths of {count} required document(s).',
      'transfer.copyFailed': 'Could not copy paths: {error}',
      'transfer.clipboardUnavailable': 'The browser clipboard is unavailable.',
      'transfer.pasteLabel': 'Paste document paths',
      'transfer.pastePlaceholder': 'Paste one document path per line; absolute paths or paths relative to the current project root are accepted.',
      'transfer.pasteHint': 'Imported paths join this Session’s user-specified required documents immediately. Previously disabled user entries are re-enabled; duplicates, unreadable paths, and inherited entries are skipped with reasons. Other Sessions are unchanged.',
      'transfer.paste': 'Import as required documents',
      'transfer.empty': 'Paste at least one document path first.',
      'transfer.imported': 'Added or re-enabled {count} required document(s).',
      'transfer.importedPartial': 'Added or re-enabled {count}; skipped {skipped}: {details}',
      'transfer.notImported': 'Nothing was added: {details}',
      'transfer.importFailed': 'Import failed: {error}',
      'picker.title': 'Search and add documents (DSH @ file lookup)',
      'picker.placeholder': 'Type a file name or path; leave empty to list workspace files',
      'picker.hint': 'Candidates float above the search box and come from DSH’s @ file lookup service. Directories narrow the search; clicking a file adds it to your user list immediately. If @ lookup is unavailable, use “Choose files…” at the end of this row for the native file dialog.',
      'picker.group': 'Files and folders',
      'picker.keys': '↑↓ Navigate · Enter Confirm · Esc Close',
      'picker.keyHint': 'Press Enter on the highlighted file to add it (a folder opens); Tab also opens a folder.',
      'picker.browse': 'Choose files…',
      'picker.searching': 'Searching…',
      'picker.empty': 'No matching files or directories.',
      'picker.searchFailed': 'File lookup failed: {error}',
      'picker.enter': 'Open folder',
      'picker.add': 'Add',
      'picker.configured': 'Already in user list',
      'picker.agent': 'Already agent-added; adding moves it to user-specified',
      'picker.inherited': 'Already required for subagents by a parent Session; no need to add it again',
      'picker.inheritedAction': 'Inherited',
      'picker.directory': 'Folder (use it to continue filtering; it cannot be a required document by itself)',
      'picker.added': 'Added to the user required list: {path}',
      'picker.addFailed': 'Could not add the document: {error}',
      'picker.nativeAdded': 'Added {count} document(s) from the system file dialog.',
      'picker.nativeCancelled': 'System file selection cancelled.',
      'picker.nativeFailed': 'System file selection failed: {error}',
      'config.limit': 'Per-injection limit (bytes)',
      'config.limitHint': 'Pending documents are not injected when their combined size exceeds it. Default: 262144. The panel accepts 1024–4194304.',
      'config.save': 'Save limit',
      'config.saved': 'Limit saved. The plugin reloaded with the new configuration.',
      'config.saveFailed': 'Could not save the limit: {error}',
      'config.readonly': 'This deployment has no configuration editor, so the per-injection limit is read-only; the current Session’s document list remains editable.',
      'config.noSession': 'Open a Session to see its reading status.',
      'project.root': 'Current Session project root: {root}',
      'common.busy': 'Working…',
    }

    function format(text, values) {
      return String(text).replace(/\{(\w+)\}/g, (match, key) =>
        values !== null && values !== undefined && Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match)
    }

    function formatTokenCount(value) {
      if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 2))}M`
      if (value >= 1000) return `${Number((value / 1000).toFixed(value >= 100_000 ? 0 : 1))}K`
      return `${Number((value / 1000).toFixed(2))}K`
    }

    function formatFileSize(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return ''
      if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`
      const kilobytes = bytes / 1024
      if (kilobytes < 0.1) return '<0.1 KB'
      return `${Number(kilobytes.toFixed(kilobytes < 10 ? 2 : 1))} KB`
    }

    function formatPercent(value) {
      return value.toFixed(value < 0.1 ? 2 : 1)
    }

    /** Mirror DSH's sessionFileAddress for a validated absolute document path. */
    function fileResourceAddress(sessionId, filePath) {
      const encodeSegment = segment => encodeURIComponent(segment).replace(/%3A/gi, ':')
      const normalized = String(filePath).replace(/\\/g, '/').replace(/^(?:\.\/)+/u, '')
      return `dsh-resource://file/session/${encodeSegment(String(sessionId))}/${normalized.split('/').map(encodeSegment).join('/')}`
    }

    const color = {
      label: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      card: 'var(--dsw-alias-bg-layer-1)',
      inset: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      borderStrong: 'var(--dsw-alias-border-l2)',
      brand: 'var(--dsw-alias-brand-primary)',
      business: 'var(--dsw-alias-state-business-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: 12, padding: '12px 14px 18px', color: color.label, fontSize: 13, lineHeight: 1.5, overflowY: 'auto', height: '100%', boxSizing: 'border-box' },
      heading: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
      title: { fontSize: 16, fontWeight: 650, margin: 0 },
      subtitle: { fontSize: 12, color: color.muted, marginTop: 2 },
      section: { display: 'flex', flexDirection: 'column', gap: 8, padding: 10, borderRadius: 10, border: `1px solid ${color.border}`, background: color.card },
      sectionTitle: { fontSize: 12, fontWeight: 600, letterSpacing: 0.35, color: color.muted, textTransform: 'uppercase' },
      row: { display: 'flex', alignItems: 'center', gap: 10, justifyContent: 'space-between', flexWrap: 'wrap' },
      grow: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
      label: { fontSize: 13, color: color.label },
      hint: { fontSize: 12, color: color.muted, wordBreak: 'break-word' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 11.5, wordBreak: 'break-all' },
      button: (primary, disabled) => ({
        padding: '4px 9px', borderRadius: 6, fontSize: 12,
        cursor: disabled ? 'default' : 'pointer',
        border: primary ? 'none' : `1px solid ${color.borderStrong}`,
        background: primary ? color.brand : 'transparent',
        color: primary ? 'var(--dsw-alias-bg-base)' : color.label,
        opacity: disabled ? 0.48 : 1,
        whiteSpace: 'nowrap',
      }),
      switchButton: (on) => ({
        width: 40, height: 22, borderRadius: 11, padding: 2, border: 'none', cursor: 'pointer',
        background: on ? color.brand : color.idle, display: 'flex', alignItems: 'center',
        justifyContent: on ? 'flex-end' : 'flex-start', boxSizing: 'border-box', flex: '0 0 auto',
      }),
      knob: { width: 18, height: 18, borderRadius: 9, background: 'var(--dsw-alias-bg-base)' },
      item: { display: 'flex', flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: '5px 10px', padding: '7px 10px', borderRadius: 8, border: `1px solid ${color.border}`, background: color.inset },
      badge: (tone) => {
        const ink = tone === 'read'
          ? color.success
          : tone === 'disabled'
            ? color.muted
            : tone === 'pending' || tone === 'changed' ? color.warn : color.error
        return { fontSize: 11, padding: '1px 7px', borderRadius: 999, color: ink, border: `1px solid ${ink}`, whiteSpace: 'nowrap' }
      },
      status: (tone) => ({ fontSize: 12, color: tone === 'error' ? color.error : tone === 'ok' ? color.success : color.muted, flex: 1, minWidth: 0 }),
      notice: (tone) => ({ fontSize: 12, color: tone === 'error' ? color.error : tone === 'ok' ? color.success : color.muted, flex: '0 0 auto', padding: '2px 0' }),
      column: { display: 'flex', flexDirection: 'column', gap: 5 },
      input: { width: 116, padding: '4px 8px', borderRadius: 6, border: `1px solid ${color.border}`, background: color.inset, color: color.label, fontSize: 12 },
      pasteTextarea: {
        width: '100%', minHeight: 70, resize: 'vertical', padding: '6px 8px', borderRadius: 7,
        border: `1px solid ${color.borderStrong}`, background: color.inset, color: color.label,
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 11.5,
        lineHeight: 1.5, boxSizing: 'border-box', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
      },
      searchBox: { position: 'relative', width: '100%' },
      searchRow: { display: 'flex', alignItems: 'center', gap: 6, width: '100%' },
      searchPrefix: { width: 26, height: 30, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 7, background: color.inset, border: `1px solid ${color.border}`, color: color.brand, fontWeight: 700, fontSize: 15, boxSizing: 'border-box', flex: '0 0 auto' },
      searchInput: { flex: 1, minWidth: 0, padding: '6px 9px', borderRadius: 7, border: `1px solid ${color.borderStrong}`, background: color.inset, color: color.label, fontFamily: 'inherit', fontSize: 12.5, boxSizing: 'border-box' },
      dropdown: {
        position: 'absolute', left: 0, right: 0, bottom: 'calc(100% + 6px)', zIndex: 30,
        display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 280, overflowY: 'auto', padding: 6,
        borderRadius: 10, border: `1px solid ${color.border}`, background: 'var(--dsw-alias-bg-overlay)',
        boxShadow: '0 10px 30px rgba(0, 0, 0, 0.32)',
      },
      dropdownHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 11.5, color: color.muted, padding: '2px 7px 4px' },
      dropdownKeys: { fontSize: 10.5, color: color.muted, whiteSpace: 'nowrap' },
      candidate: { display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', padding: '6px 7px', borderRadius: 6, background: color.inset },
      candidateActive: { background: color.card, outline: `1px solid ${color.brand}`, outlineOffset: -1 },
      itemInfo: { display: 'flex', alignItems: 'center', gap: '4px 9px', flexWrap: 'wrap', flex: '1 1 260px', minWidth: 0 },
      docPath: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 11.5, fontWeight: 500, color: color.business, wordBreak: 'break-all' },
      itemSize: { fontSize: 12, color: color.muted, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      itemMeta: { fontSize: 12, color: color.muted, wordBreak: 'break-word' },
      itemTokens: { fontSize: 12, color: color.label, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      itemStatus: { display: 'inline-flex' },
      subagentToggle: { display: 'inline-flex', alignItems: 'center', gap: 5, flex: '0 0 auto' },
      subagentToggleTrack: (on, disabled) => ({
        width: 30, height: 16, borderRadius: 8, padding: 1, border: 'none',
        background: on ? color.brand : color.idle, display: 'inline-flex', alignItems: 'center',
        justifyContent: on ? 'flex-end' : 'flex-start', boxSizing: 'border-box', flex: '0 0 auto',
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.55 : 1,
      }),
      subagentToggleKnob: { width: 14, height: 14, borderRadius: 7, background: 'var(--dsw-alias-bg-base)' },
      subagentToggleLabel: { fontSize: 11.5, color: color.muted, whiteSpace: 'nowrap' },
      itemActions: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'nowrap', flex: '0 0 auto', marginLeft: 'auto' },
      totalRow: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 2 },
      totalLabel: { fontSize: 12, fontWeight: 600, color: color.label },
      candidatePath: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 11.5, wordBreak: 'break-all', color: color.label },
      footer: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
    }

    function toDraft(config) {
      return {
        maxTotalBytes: String(config?.maxTotalBytes ?? 262144),
      }
    }

    function Switch(props) {
      const { label, hint, checked, disabled, onChange } = props
      return h('div', { style: styles.row },
        h('div', { style: styles.grow },
          h('div', { style: styles.label }, label),
          hint ? h('div', { style: styles.hint }, hint) : null),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          'aria-label': label,
          disabled: disabled === true,
          onClick: () => { if (!disabled) onChange(!checked) },
          style: { ...styles.switchButton(checked), opacity: disabled ? 0.5 : 1 },
        }, h('span', { style: styles.knob })))
    }

    function StatusBadge(props) {
      const { t, status } = props
      const tone = status === 'read'
        ? 'read'
        : status === 'disabled'
          ? 'disabled'
          : status === 'pending' || status === 'changed' ? 'pending' : 'error'
      return h('span', { style: styles.badge(tone) }, t(`item.status.${status}`))
    }

    function RequiredReadingPanel(props) {
      const { t, sessionId, openFile } = props
      const [state, setState] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [searchText, setSearchText] = React.useState('')
      const [searchFocused, setSearchFocused] = React.useState(false)
      const [searchItems, setSearchItems] = React.useState([])
      const [searchError, setSearchError] = React.useState(null)
      const [searchBusy, setSearchBusy] = React.useState(false)
      const [activeIndex, setActiveIndex] = React.useState(-1)
      const [pasteText, setPasteText] = React.useState('')
      const requestSequence = React.useRef(0)
      const autoRefreshArmed = React.useRef(false)

      // The slot supplies these standard DSH hooks. Their selected values
      // change only when the Session lifecycle or its durable Conversation
      // rows change, so the panel follows agent-driven injections without a
      // polling timer. The plain fallbacks keep isolated render tests usable.
      const useSessionSignal = typeof props.useSession === 'function'
        ? props.useSession
        : select => select({ running: false })
      const useConversationSignal = typeof props.useConversation === 'function'
        ? props.useConversation
        : select => select({ views: { grouped: () => ({ entries: [] }) } })
      const sessionRunning = useSessionSignal(snapshot => snapshot?.running === true)
      const conversationEntries = useConversationSignal(snapshot => snapshot?.views?.grouped?.('chat')?.entries)

      const load = React.useCallback(async (syncDraft = true) => {
        const request = ++requestSequence.current
        const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
        const response = await fetch(`${STATE_ROUTE}${query}`, { cache: 'no-store' })
        const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
        if (request !== requestSequence.current) return
        if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? `HTTP ${response.status}`)
        setState(payload)
        if (syncDraft) setDraft(toDraft(payload.config))
      }, [sessionId])

      React.useEffect(() => {
        let live = true
        load().catch((error) => {
          if (live) setNotice({ tone: 'error', text: format(t('loadFailed'), { error: String(error?.message ?? error) }) })
        })
        return () => { live = false }
      }, [load, t])

      React.useEffect(() => {
        // The initial fetch above already loaded this Session. Refresh here
        // only after a lifecycle or durable chat-row change; never touch the
        // user's unsaved configuration draft during that background fetch.
        if (!autoRefreshArmed.current) {
          autoRefreshArmed.current = true
          return undefined
        }
        let live = true
        load(false).catch((error) => {
          if (live) setNotice({ tone: 'error', text: format(t('loadFailed'), { error: String(error?.message ?? error) }) })
        })
        return () => { live = false }
      }, [conversationEntries, load, sessionRunning, t])

      const searchEnabled = state?.session?.live === true && state.session.scopeKind === 'project'
      React.useEffect(() => {
        if (!searchEnabled || !searchFocused) {
          setSearchItems([])
          setSearchError(null)
          setSearchBusy(false)
          return undefined
        }
        const controller = new AbortController()
        setSearchBusy(true)
        setSearchError(null)
        setSearchItems([])
        const timer = window.setTimeout(() => {
          const query = `?sessionId=${encodeURIComponent(sessionId ?? '')}&q=${encodeURIComponent(searchText)}`
          fetch(`${SEARCH_ROUTE}${query}`, { cache: 'no-store', signal: controller.signal })
            .then(async (response) => {
              const body = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
              if (!response.ok || body.ok !== true) throw new Error(body.error ?? `HTTP ${response.status}`)
              return body
            })
            .then((body) => {
              if (controller.signal.aborted) return
              setSearchItems(Array.isArray(body.items) ? body.items : [])
              setSearchBusy(false)
            })
            .catch((error) => {
              if (controller.signal.aborted) return
              setSearchItems([])
              setSearchError(String(error?.message ?? error))
              setSearchBusy(false)
            })
        }, 180)
        return () => {
          window.clearTimeout(timer)
          controller.abort()
        }
      }, [searchText, searchFocused, searchEnabled, sessionId])

      React.useEffect(() => {
        setActiveIndex(-1)
      }, [searchItems])

      const navigableForScroll = searchItems
        .map((item, index) => item.kind === 'directory' || (item.selectable && !item.alreadyConfigured) ? index : -1)
        .filter(index => index >= 0)
      const scrollIndex = navigableForScroll.includes(activeIndex) ? activeIndex : (navigableForScroll[0] ?? -1)
      React.useEffect(() => {
        if (!searchFocused || scrollIndex < 0 || typeof document === 'undefined') return
        const node = document.getElementById(`required-reading-option-${sessionId ?? 'session'}-${scrollIndex}`)
        if (node !== null && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      }, [activeIndex, searchFocused, searchItems, scrollIndex, sessionId])

      const refresh = async () => {
        setBusy(true)
        try {
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('loadFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const post = React.useCallback(async (payload, route = ACTION_ROUTE) => {
        const response = await fetch(route, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...payload, sessionId }),
        })
        const body = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
        if (!response.ok || body.ok !== true) throw new Error(body.error ?? `HTTP ${response.status}`)
        return body
      }, [sessionId])

      const toggleSessionActive = async (value) => {
        setBusy(true)
        try {
          await post({ action: 'session', enabled: value })
          setNotice({ tone: 'ok', text: t(value ? 'session.enabled' : 'session.disabled') })
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('session.toggleFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const force = async (key) => {
        setBusy(true)
        try {
          const result = await post(key === undefined ? { action: 'force', all: true } : { action: 'force', key })
          const sent = key === undefined
            ? format(t('item.forceAllSent'), { count: result.count })
            : result.delivery === 'steer' ? t('item.forceSteered') : t('item.forceSent')
          setNotice({ tone: 'ok', text: sent })
          window.setTimeout(() => { load().catch(() => {}) }, 900)
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('item.forceFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const removeDocumentEntry = async (item) => {
        setBusy(true)
        try {
          const action = item.origin === 'agent' ? 'removeAgent' : 'removeUser'
          const result = await post({ action, key: item.key })
          const noticeKey = item.origin === 'agent' ? 'item.agentRemoved' : 'item.userRemoved'
          setNotice({ tone: 'ok', text: format(t(noticeKey), { path: result.removed ?? item.displayPath }) })
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('item.removeFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const setDocumentDisabled = async (item, disabled) => {
        setBusy(true)
        try {
          await post({ action: 'setDocumentDisabled', key: item.key, disabled })
          setNotice({
            tone: 'ok',
            text: format(t(disabled ? 'item.disabledNotice' : 'item.enabledNotice'), {
              path: item.relativePath || item.displayPath,
            }),
          })
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('item.disableFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const setDocumentSubagentRequired = async (item, required) => {
        setBusy(true)
        try {
          await post({ action: 'setDocumentSubagentRequired', key: item.key, required })
          setNotice({
            tone: 'ok',
            text: format(t(required ? 'item.subagentEnabledNotice' : 'item.subagentDisabledNotice'), {
              path: item.relativePath || item.displayPath,
            }),
          })
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('item.subagentToggleFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const viewFile = (item) => {
        if (!item.valid || typeof openFile !== 'function') return
        try {
          openFile(item.displayPath)
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('item.viewFailed'), { error: String(error?.message ?? error) }) })
        }
      }

      const save = async () => {
        setBusy(true)
        try {
          await post({ action: 'saveLimit', maxTotalBytes: Number(draft.maxTotalBytes) })
          setNotice({ tone: 'ok', text: t('config.saved') })
          window.setTimeout(() => { load().catch(() => {}) }, 700)
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('config.saveFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      if (state === null || draft === null) {
        return h('div', { style: styles.root }, h('div', { style: styles.hint }, t('loading')))
      }

      const addPickedDocument = async (item) => {
        if (item.kind === 'directory') {
          setSearchText(item.path.endsWith('/') ? item.path : `${item.path}/`)
          setSearchFocused(true)
          return
        }
        if (!item.selectable) return
        if (item.alreadyConfigured) return
        setBusy(true)
        try {
          const result = await post({ action: 'addUser', path: item.addPath })
          if (result.added.length > 0) {
            setNotice({ tone: 'ok', text: format(t('picker.added'), { path: item.relativePath || item.addPath }) })
          } else {
            setNotice({ tone: 'ok', text: t('picker.configured') })
          }
          setSearchText('')
          setSearchFocused(false)
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('picker.addFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const onSearchKeyDown = (event) => {
        if (event.isComposing || !searchFocused || !canSearch || busy) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (navigableForScroll.length === 0) return
          const current = Math.max(0, navigableForScroll.indexOf(scrollIndex))
          const step = event.key === 'ArrowDown' ? 1 : -1
          const next = (current + step + navigableForScroll.length) % navigableForScroll.length
          setActiveIndex(navigableForScroll[next])
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          setSearchFocused(false)
          return
        }
        const active = scrollIndex >= 0 ? searchItems[scrollIndex] : undefined
        if (active === undefined) return
        if (event.key === 'Enter') {
          event.preventDefault()
          void addPickedDocument(active)
          return
        }
        if ((event.key === 'Tab' || event.key === 'ArrowRight') && active.kind === 'directory') {
          event.preventDefault()
          void addPickedDocument(active)
        }
      }

      const pickNativeFiles = async () => {
        setBusy(true)
        try {
          const result = await post({}, PICK_ROUTE)
          if (result.cancelled) {
            setNotice({ tone: 'normal', text: t('picker.nativeCancelled') })
          } else if (Array.isArray(result.added) && result.added.length > 0) {
            setNotice({ tone: 'ok', text: format(t('picker.nativeAdded'), { count: result.added.length }) })
          } else {
            setNotice({ tone: 'ok', text: t('picker.configured') })
          }
          setSearchText('')
          setSearchFocused(false)
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('picker.nativeFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const session = state.session
      const live = session !== null && session.live === true
      const active = live && session.active === true
      let summary
      if (session === null) summary = t('config.noSession')
      else if (!live) summary = t('summary.absent')
      else if (session.scopeKind === 'remote') summary = t('summary.remote')
      else if (session.scopeKind === 'error') summary = format(t('summary.error'), { error: session.error ?? 'unknown' })
      else if (session.scopeKind === 'outside') summary = t('summary.outside')
      else if (!active) summary = t('summary.inactive')
      else if (session.overLimit === true) summary = format(t('summary.overLimit'), { count: session.missingCount ?? 0 })
      else if (!session.ready) summary = format(t('summary.pending'), { count: session.missingCount ?? 0 })
      else if ((session.requiredCount ?? (session.items ?? []).filter(item => !item.disabled).length) === 0
        && (session.disabledCount ?? (session.items ?? []).filter(item => item.disabled).length) > 0) summary = t('summary.allDisabled')
      else if ((session.items ?? []).length === 0) summary = t('summary.empty')
      else summary = t('summary.ready')
      const summaryTone = live && active && session.scopeKind === 'project' && !session.ready ? 'warn' : 'normal'
      const items = session?.items ?? []
      const enabledItems = items.filter(item => !item.disabled)
      const copyPaths = enabledItems
        .map(item => item.displayPath)
        .filter(item => typeof item === 'string' && item.length > 0)
      const contextWindow = Number.isFinite(session?.tokenUsage?.contextWindow) && session.tokenUsage.contextWindow > 0
        ? session.tokenUsage.contextWindow
        : null
      const tokenItems = enabledItems.filter(item => Number.isFinite(item.contextTokens) && item.contextTokens > 0)
      const totalContextTokens = tokenItems.reduce((sum, item) => sum + item.contextTokens, 0)
      const totalContextPercent = tokenItems.length > 0 && contextWindow !== null
        ? Math.min(100, totalContextTokens / contextWindow * 100)
        : null
      const canForceAll = live && active && session.scopeKind === 'project'
        && enabledItems.length > 0 && enabledItems.every(item => item.valid)
      const canToggle = live && session.scopeKind === 'project' && session.isSubagent !== true
      const canSearch = live && session.scopeKind === 'project'
      const rootLabel = session?.projectRoot?.realRoot ?? session?.projectRoot?.configuredRoot
      const listboxId = `required-reading-search-listbox-${sessionId ?? 'session'}`
      const inheritedItems = items.filter(item => item.origin === 'inherited')
      const userItems = items.filter(item => item.origin === 'user')
      const agentItems = items.filter(item => item.origin === 'agent')

      const copyAllPaths = async () => {
        if (copyPaths.length === 0) {
          setNotice({ tone: 'normal', text: t('transfer.copyNone') })
          return
        }
        try {
          const clipboard = window.navigator?.clipboard
          if (typeof clipboard?.writeText !== 'function') throw new Error(t('transfer.clipboardUnavailable'))
          await clipboard.writeText(copyPaths.join('\n'))
          setNotice({ tone: 'ok', text: format(t('transfer.copied'), { count: copyPaths.length }) })
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('transfer.copyFailed'), { error: String(error?.message ?? error) }) })
        }
      }

      const importPastedPaths = async () => {
        if (pasteText.trim() === '') {
          setNotice({ tone: 'normal', text: t('transfer.empty') })
          return
        }
        setBusy(true)
        try {
          const result = await post({ action: 'importUserPaths', text: pasteText })
          const added = Array.isArray(result.added) ? result.added : []
          const reactivated = Array.isArray(result.reactivated) ? result.reactivated : []
          const skipped = Array.isArray(result.skipped) ? result.skipped : []
          const count = added.length + reactivated.length
          const details = skipped.join('；')
          if (count === 0) {
            setNotice(skipped.length > 0
              ? { tone: 'error', text: format(t('transfer.notImported'), { details }) }
              : { tone: 'normal', text: t('transfer.empty') })
          } else if (skipped.length > 0) {
            setNotice({
              tone: 'normal',
              text: format(t('transfer.importedPartial'), { count, skipped: skipped.length, details }),
            })
          } else {
            setNotice({ tone: 'ok', text: format(t('transfer.imported'), { count }) })
          }
          if (count > 0) setPasteText('')
          await load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('transfer.importFailed'), { error: String(error?.message ?? error) }) })
        } finally {
          setBusy(false)
        }
      }

      const renderDocumentItem = (item, index) => {
        const tokenCount = !item.disabled && Number.isFinite(item.contextTokens) && item.contextTokens > 0
          ? item.contextTokens
          : null
        const percent = tokenCount !== null && contextWindow !== null
          ? Math.min(100, tokenCount / contextWindow * 100)
          : null
        const estimated = item.contextTokensKind !== 'measured'
        const tokenLabel = tokenCount === null
          ? null
          : format(t(estimated ? 'item.context.estimated' : 'item.context.measured'), {
            tokens: formatTokenCount(tokenCount),
          })
        const tokenSummary = tokenLabel === null
          ? null
          : percent === null ? tokenLabel : `${tokenLabel} · ${formatPercent(percent)}%`
        const sizeText = item.valid && Number.isFinite(item.bytes)
          ? format(t('item.size'), { size: formatFileSize(item.bytes) })
          : null
        const detailText = item.valid ? null : item.message
        const viewDisabled = !item.valid || typeof openFile !== 'function'
        const forceDisabled = busy || !live || !active || !item.valid
        const mutateDisabled = busy || !live
        const inherited = item.origin === 'inherited'
        const subagentChecked = inherited || item.subagentRequired === true
        const subagentDisabled = mutateDisabled || inherited
        return h('div', { key: item.key ?? index, style: styles.item },
          h('div', { style: styles.itemInfo },
            h('span', { style: styles.docPath, title: item.displayPath }, item.relativePath || item.displayPath),
            sizeText === null ? null : h('span', { style: styles.itemSize }, sizeText),
            detailText === null ? null : h('span', { style: styles.itemMeta }, detailText),
            tokenSummary === null
              ? null
              : h('span', { style: styles.itemTokens, title: t('items.tokenNote') }, tokenSummary),
            h('span', { style: styles.itemStatus }, h(StatusBadge, { t, status: item.status })),
            h('span', { style: styles.subagentToggle },
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': subagentChecked ? 'true' : 'false',
                'aria-label': `${t('items.subagentRequired')}：${item.relativePath || item.displayPath}`,
                title: t('items.subagentHint'),
                disabled: subagentDisabled,
                onClick: () => {
                  if (!subagentDisabled) setDocumentSubagentRequired(item, !subagentChecked)
                },
                style: styles.subagentToggleTrack(subagentChecked, subagentDisabled),
              }, h('span', { style: styles.subagentToggleKnob })),
              h('span', { style: styles.subagentToggleLabel }, t('items.subagentRequired')))),
          h('div', { style: styles.itemActions },
            h('button', {
              type: 'button',
              disabled: viewDisabled,
              onClick: () => { viewFile(item) },
              style: styles.button(false, viewDisabled),
            }, t('items.viewFile')),
            h('button', {
              type: 'button',
              disabled: forceDisabled,
              onClick: () => { force(item.key) },
              style: styles.button(false, forceDisabled),
            }, t('items.force')),
            inherited ? null : h('button', {
              type: 'button',
              'aria-pressed': item.disabled ? 'true' : 'false',
              disabled: mutateDisabled,
              onClick: () => { setDocumentDisabled(item, !item.disabled) },
              style: styles.button(false, mutateDisabled),
            }, t(item.disabled ? 'items.enable' : 'items.disable')),
            inherited ? null : h('button', {
              type: 'button',
              disabled: mutateDisabled,
              onClick: () => { removeDocumentEntry(item) },
              style: styles.button(false, mutateDisabled),
            }, t(item.origin === 'agent' ? 'items.removeAgent' : 'items.removeUser'))))
      }

      return h('div', { style: styles.root },
        h('div', { style: styles.heading },
          h('div', null,
            h('div', { style: styles.title }, t('panel.title')),
            h('div', { style: styles.subtitle }, t('panel.subtitle'))),
          h('button', {
            type: 'button', disabled: busy, onClick: refresh,
            style: styles.button(false, busy),
          }, busy ? t('common.busy') : t('refresh'))),

        h('div', { style: styles.section },
          h('div', { style: styles.sectionTitle }, t('summary.title')),
          h(Switch, {
            label: t('session.switch'),
            hint: session?.isSubagent === true ? t('session.subagentHint') : t('session.switchHint'),
            checked: active,
            disabled: busy || !canToggle,
            onChange: (value) => { toggleSessionActive(value) },
          }),
          h('div', { style: { ...styles.label, color: summaryTone === 'warn' ? color.warn : color.label } }, summary),
          state.sessionSwitchStorage === false
            ? h('div', { style: styles.hint }, t('session.storageMissing'))
            : null,
          session?.scopeKind === 'project' && rootLabel
            ? h('div', { style: styles.hint }, format(t('project.root'), { root: rootLabel }))
            : null,
          session?.scopeKind === 'project' && (session.missingCount > 0 || session.overLimit === true)
            ? h('div', { style: styles.hint }, format(t('summary.pendingBytes'), {
              pending: session.pendingBytes ?? 0,
              limit: session.maxTotalBytes ?? state.config.maxTotalBytes,
            }))
            : null,
          live && session.scopeKind === 'project' && tokenItems.length > 0
            ? h('div', { style: styles.totalRow, title: t('total.note') },
              h('span', { style: styles.totalLabel }, t('total.title')),
              h('span', { style: styles.itemTokens }, format(t('total.context'), {
                count: tokenItems.length,
                tokens: formatTokenCount(totalContextTokens),
              })),
              h('span', { style: { ...styles.itemMeta, marginLeft: 'auto' } }, totalContextPercent !== null
                ? format(t('total.window'), {
                  window: formatTokenCount(contextWindow),
                  percent: formatPercent(totalContextPercent),
                })
                : t('total.windowUnknown')))
            : null),

        notice === null ? null : h('div', { role: 'status', style: styles.notice(notice.tone) }, notice.text),

        h('div', { style: styles.section },
          h('div', { style: styles.sectionTitle }, t('transfer.title')),
          h('div', { style: styles.row },
            h('div', { style: styles.grow },
              h('span', { style: styles.label }, t('transfer.copyLabel')),
              h('span', { style: styles.hint }, format(t('transfer.copyHint'), { count: copyPaths.length }))),
            h('button', {
              type: 'button',
              disabled: busy || !live,
              onClick: () => { void copyAllPaths() },
              style: styles.button(false, busy || !live),
            }, t('transfer.copy'))),
          h('label', { style: styles.column },
            h('span', { style: styles.label }, t('transfer.pasteLabel')),
            h('textarea', {
              'aria-label': t('transfer.pasteLabel'),
              rows: 3,
              placeholder: t('transfer.pastePlaceholder'),
              value: pasteText,
              disabled: busy || !live,
              spellCheck: false,
              style: styles.pasteTextarea,
              onChange: (event) => { setPasteText(event.target.value) },
            })),
          h('div', { style: styles.row },
            h('span', { style: { ...styles.hint, flex: '1 1 260px' } }, t('transfer.pasteHint')),
            h('button', {
              type: 'button',
              disabled: busy || !live,
              onClick: () => { void importPastedPaths() },
              style: styles.button(false, busy || !live),
            }, t('transfer.paste')))),

        h('div', { style: styles.section },
          h('div', { style: styles.sectionTitle }, t('config.title')),
          h('div', { style: styles.column },
            h('span', { style: styles.label }, t('picker.title')),
            h('div', { style: styles.searchBox },
              h('div', { style: styles.searchRow },
                h('span', { style: styles.searchPrefix, 'aria-hidden': 'true' }, '@'),
                h('input', {
                  type: 'search',
                  role: 'combobox',
                  'aria-label': t('picker.title'),
                  'aria-autocomplete': 'list',
                  'aria-expanded': searchFocused && canSearch ? 'true' : 'false',
                  'aria-controls': listboxId,
                  ...(searchFocused && scrollIndex >= 0
                    ? { 'aria-activedescendant': `required-reading-option-${sessionId ?? 'session'}-${scrollIndex}` }
                    : {}),
                  placeholder: t('picker.placeholder'),
                  value: searchText,
                  disabled: busy || !canSearch,
                  spellCheck: false,
                  autoComplete: 'off',
                  style: styles.searchInput,
                  onKeyDown: onSearchKeyDown,
                  onFocus: () => { setSearchFocused(true) },
                  onBlur: () => { window.setTimeout(() => { setSearchFocused(false) }, 150) },
                  onChange: (event) => {
                    setSearchText(event.target.value)
                    setSearchFocused(true)
                  },
                }),
                h('button', {
                  type: 'button',
                  title: t('picker.hint'),
                  disabled: busy || !canSearch,
                  onClick: () => { pickNativeFiles() },
                  style: styles.button(false, busy || !canSearch),
                }, t('picker.browse'))),
              searchFocused && canSearch
                ? h('div', { id: listboxId, style: styles.dropdown, role: 'listbox', 'aria-label': t('picker.title') },
                  h('div', { style: styles.dropdownHeader },
                    h('span', null, t('picker.group')),
                    h('span', { style: styles.dropdownKeys }, t('picker.keys'))),
                  searchError !== null
                    ? h('div', { style: styles.status('error') }, format(t('picker.searchFailed'), { error: searchError }))
                    : searchBusy
                      ? h('div', { style: styles.hint }, t('picker.searching'))
                      : searchItems.length === 0
                        ? h('div', { style: styles.hint }, t('picker.empty'))
                        : searchItems.map((item, index) => {
                          const fileBlocked = item.kind === 'file' && (!item.selectable || item.alreadyConfigured || item.alreadyInherited)
                          const blocked = busy || fileBlocked
                          const isActive = index === scrollIndex
                          return h('div', {
                            key: `${item.kind}:${item.path}:${index}`,
                            id: `required-reading-option-${sessionId ?? 'session'}-${index}`,
                            style: { ...styles.candidate, ...isActive ? styles.candidateActive : {} },
                            role: 'option',
                            'aria-selected': isActive ? 'true' : 'false',
                            onMouseEnter: () => { setActiveIndex(index) },
                          },
                          h('div', { style: styles.grow },
                            h('div', { style: styles.candidatePath }, item.path),
                            h('div', { style: styles.hint },
                              item.kind === 'directory'
                                ? t('picker.directory')
                                : !item.selectable
                                  ? item.reason
                                  : item.alreadyInherited
                                    ? t('picker.inherited')
                                  : item.alreadyAgent
                                    ? t('picker.agent')
                                    : item.alreadyConfigured
                                      ? t('picker.configured')
                                      : item.relativePath || item.absolutePath)),
                          h('button', {
                            type: 'button',
                            disabled: blocked,
                            onMouseDown: (event) => { event.preventDefault() },
                            onClick: () => { addPickedDocument(item) },
                            style: styles.button(item.kind === 'file' && !fileBlocked, blocked),
                          }, item.kind === 'directory'
                            ? t('picker.enter')
                            : item.alreadyInherited
                              ? t('picker.inheritedAction')
                              : item.alreadyConfigured ? t('picker.configured') : t('picker.add')))
                        })
                )
                : null),
            h('span', { style: styles.hint }, t('picker.hint')),
            h('span', { style: styles.hint }, t('picker.keyHint'))),
          h('div', { style: styles.hint }, format(t('config.agentDocs'), {
            count: agentItems.length,
          })),
          h('label', { style: styles.row },
            h('span', { style: styles.grow },
              h('span', { style: styles.label }, t('config.limit')),
              h('span', { style: styles.hint }, t('config.limitHint'))),
            h('input', {
              type: 'number', min: 1024, max: 4194304, step: 1024,
              'aria-label': t('config.limit'),
              value: draft.maxTotalBytes,
              disabled: busy || !state.editable,
              style: styles.input,
              onChange: (event) => { setDraft({ ...draft, maxTotalBytes: event.target.value }) },
            })),
          h('div', { style: styles.hint }, state.editable ? t('config.hint') : t('config.readonly')),
          h('div', { style: styles.footer },
            h('button', {
              type: 'button',
              disabled: busy || !state.editable,
              onClick: save,
              style: styles.button(true, busy || !state.editable),
            }, t('config.save')))),

        inheritedItems.length > 0 || session?.isSubagent === true
          ? h('div', { style: styles.section },
            h('div', { style: styles.sectionTitle }, t('items.inheritedTitle')),
            inheritedItems.length === 0
              ? h('div', { style: styles.hint }, t('items.inheritedEmpty'))
              : inheritedItems.map(renderDocumentItem),
            h('div', { style: styles.hint }, t('items.inheritedNote')))
          : null,

        h('div', { style: styles.section },
          h('div', { style: styles.row },
            h('div', { style: styles.sectionTitle }, t('items.userTitle')),
            h('button', {
              type: 'button',
              disabled: busy || !canForceAll,
              onClick: () => { force(undefined) },
              style: styles.button(false, busy || !canForceAll),
            }, t('items.forceAll'))),
          userItems.length === 0
            ? h('div', { style: styles.hint }, t('items.userEmpty'))
            : userItems.map(renderDocumentItem)),

        h('div', { style: styles.section },
          h('div', { style: styles.sectionTitle }, t('items.agentTitle')),
          agentItems.length === 0
            ? h('div', { style: styles.hint }, t('items.agentEmpty'))
            : agentItems.map(renderDocumentItem),
          h('div', { style: styles.hint }, t('items.note')),
          h('div', { style: styles.hint }, t('items.disableNote'))),
      )
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'required-reading: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: PANEL_ID,
          kind: PANEL_KIND,
          title: () => t('panel.title'),
          guide: [{
            id: 'required-reading',
            order: 45,
            title: () => t('panel.title'),
            description: () => t('panel.description'),
          }],
        }), 'required-reading: sidebar tab type')
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: PANEL_ID,
          locale: NS,
        }, props => RequiredReadingPanel({
          ...props,
          openFile: path => ctx.sidebarRight.openResource(fileResourceAddress(props.sessionId, path)),
        })))
      },
    }
  },
})
