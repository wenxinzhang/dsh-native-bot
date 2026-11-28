/** @fuxing/dsh-group client UI：在会话视图里加一个「项目群」tab，内嵌插件页面。 */
window.__ModuleLoader__.load({
  id: '@fuxing/dsh-group',
  factory(require) {
    const React = require('react')
    let PANEL_PATH = '/fuxing-group/'

    function panelUrl(extra = {}) {
      try {
        const loc = window.location
        if (!/^https?:$/.test(loc.protocol)) return PANEL_PATH
        const u = new URL(loc.origin + PANEL_PATH)
        const q = new URLSearchParams(loc.search)
        for (const k of ['token', 'access_token', 'auth', 't', 'key']) if (q.has(k)) u.searchParams.set(k, q.get(k))
        for (const [k, v] of Object.entries(extra)) if (v) u.searchParams.set(k, v)
        return u.toString()
      } catch { return PANEL_PATH }
    }

    const pageStyle = { flex: '1 1 auto', minHeight: 0, position: 'relative', display: 'flex' }
    const cardStyle = { maxWidth: 560, margin: 'auto', padding: '22px 24px', borderRadius: 12, border: '1px solid rgba(127,127,127,.3)', fontFamily: 'system-ui,sans-serif' }

    // 当前主视图里的会话 → 它的目录和所属工作区名。项目群不再自己列项目，跟着 DSH 工作区走
    let sessionsSvc = null, workspacesSvc = null
    function currentWorkspace() {
      try {
        const rows = Object.values(sessionsSvc?.list?.getSnapshot?.().byId ?? {})
        const row = rows.find((r) => (r.retainedBy?.mainView ?? 0) > 0)
        if (!row?.cwd) return null
        const ws = workspacesSvc?.list?.getSnapshot?.().items?.find((w) => w.sessionIds?.includes(row.id) || normDir(w.path) === normDir(row.cwd))
        return { cwd: row.cwd, name: ws?.title || row.cwd.split(/[\\/]/).filter(Boolean).pop() || row.cwd }
      } catch { return null }
    }
    function useCurrentWorkspace() {
      const [ws, setWs] = React.useState(currentWorkspace)
      React.useEffect(() => {
        const update = () => setWs((old) => { const n = currentWorkspace(); return old?.cwd === n?.cwd && old?.name === n?.name ? old : n })
        update()
        const offs = [sessionsSvc?.list?.subscribe?.(update), workspacesSvc?.list?.subscribe?.(update)]
        return () => offs.forEach((f) => typeof f === 'function' && f())
      }, [])
      return ws
    }

    // ---- 底部输入框：项目群 tab 打开时，DSH 自己的输入框回车/点发送就发到群里（不往输入框塞任何指令文字） ----
    const OLD_TOKEN = /^(\s*\/项目群)+\s*/
    function groupApi(sessionId) {
      const u = new URL(panelUrl(), window.location.origin)
      u.pathname += 'api/groups/' + encodeURIComponent(sessionId) + '/messages'
      return u.toString()
    }
    function useGroupComposer(props) {
      const sessionId = props?.sessionId
      const actions = props?.inputActions
      const useInput = typeof props?.useInput === 'function' ? props.useInput : () => undefined
      const draft = useInput((s) => s?.draft)
      const latest = React.useRef({ draft, actions, sessionId }); latest.current = { draft, actions, sessionId }
      // 以前方案留在草稿里的「/项目群 /项目群 …」顺手清掉
      React.useEffect(() => {
        if (actions && typeof draft === 'string' && OLD_TOKEN.test(draft)) { try { actions.setDraft(draft.replace(OLD_TOKEN, '')) } catch {} }
      }, [actions, draft])
      // 只有点了群里的「引用」按钮，才把「引用 #N」放进 DSH 输入框开头
      React.useEffect(() => {
        const onMsg = (e) => {
          if (e.origin !== window.location.origin) return
          if (e.data?.type !== 'fuxing-group-quote') return
          const no = String(e.data.no ?? '').replace(/\D/g, '')
          const { draft: d, actions: a } = latest.current
          if (!no || !a) return
          const cur = String(d ?? '')
          const tag = `引用 #${no}`
          if (!cur.includes(tag)) { try { a.setDraft(`${tag} ${cur}`) } catch {} }
          setTimeout(() => document.querySelector('[data-composer-input]')?.focus(), 0)
        }
        window.addEventListener('message', onMsg)
        return () => window.removeEventListener('message', onMsg)
      }, [])
      React.useEffect(() => {
        if (!sessionId) return
        let sending = false
        async function send(e) {
          e.preventDefault(); e.stopImmediatePropagation()
          const { draft: d, actions: a, sessionId: sid } = latest.current
          const text = String(d ?? '').replace(/＠/g, '@').trim()
          if (!text || sending) return
          sending = true
          try {
            const r = await fetch(groupApi(sid), { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
            if (!r.ok) { let m = `HTTP ${r.status}`; try { m = (await r.json()).error || m } catch {} ; throw new Error(m) }
            let out = null; try { out = await r.json() } catch {}
            // 发给 DSH 的：草稿原样留着，用 DSH 自己的「发送」送进对话；回复由插件后台写回群里
            if (out?.user?.to === 'dsh' && typeof a?.submit === 'function') a.submit()
            else a?.setDraft('')
          } catch (err) { window.alert('发到项目群失败：' + (err?.message || err)) }
          finally { sending = false }
        }
        const inComposer = (t) => t instanceof Element && t.closest('[data-composer-input]')
        const onKey = (e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return
          if (!inComposer(e.target)) return
          // 有斜杠/@ 弹窗打开时让 DSH 自己处理回车（选候选项）
          if (document.querySelector('[data-composer-overlay] [role="listbox"], [data-composer-overlay] [role="option"]')) return
          send(e)
        }
        const onClick = (e) => {
          const b = e.target instanceof Element && e.target.closest('button')
          if (!b || !b.closest('[data-composer-card]') || !/_primary\b/.test(b.className)) return
          send(e)
        }
        window.addEventListener('keydown', onKey, true)
        window.addEventListener('click', onClick, true)
        return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener('click', onClick, true) }
      }, [sessionId])
    }

    function GroupView(props) {
      useGroupComposer(props)
      const ws = useCurrentWorkspace()
      // 群 ID 就是 DSH 会话 ID，工作目录跟着这个对话走
      const url = React.useMemo(() => panelUrl({ embed: '1', group: props?.sessionId, cwd: ws?.cwd, name: ws?.name }), [props?.sessionId, ws?.cwd, ws?.name])
      const [phase, setPhase] = React.useState('probe')
      const [detail, setDetail] = React.useState('')
      const probe = React.useCallback(() => {
        let alive = true
        setPhase('probe'); setDetail('')
        const health = new URL(url, window.location.origin); health.pathname += 'api/health'
        fetch(health.toString(), { credentials: 'include', cache: 'no-store' })
          .then(async (r) => { const j = await r.json(); if (!alive) return; if (r.ok && j.ok === true) setPhase('ready'); else { setDetail(j.error || `HTTP ${r.status}`); setPhase('fail') } })
          .catch((e) => { if (alive) { setDetail(String(e.message || e)); setPhase('fail') } })
        return () => { alive = false }
      }, [url])
      React.useEffect(() => probe(), [probe])
      if (phase === 'fail') return React.createElement('div', { style: pageStyle }, React.createElement('div', { style: cardStyle },
        React.createElement('strong', null, '项目群加载失败'),
        React.createElement('div', { style: { color: '#d55', margin: '10px 0' } }, detail),
        React.createElement('button', { type: 'button', onClick: probe }, '重试')))
      return React.createElement('div', { style: pageStyle },
        React.createElement('iframe', { src: url, title: '项目群', style: { position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0, opacity: phase === 'ready' ? 1 : 0 } }),
        phase === 'probe' ? React.createElement('div', { style: { margin: 'auto' } }, '正在连接项目群…') : null)
    }


    // ---- 右侧终端：每个 DSH 对话自动配一对 Claude Code / Codex 终端 ----
    // 终端启动时 DSH 会带上对话 ID，启动脚本按它接回这个对话自己的会话，所以关掉再开也能接上
    // 启动脚本的完整路径由 hub 的 /fuxing-group-config 告诉（插件装在哪就在哪），拿到之前为空
    const BIN_FILES = { claude: 'claude-code', codex: 'codex-cli', antigravity: 'antigravity' }
    const SHELL_OF = { claude: '', codex: '', antigravity: '' }
    function setBinDir(dir) {
      const d = String(dir).replace(/[\\/]+$/, ''), sep = d.includes('\\') && !d.includes('/') ? '\\' : '/'
      for (const [k, f] of Object.entries(BIN_FILES)) SHELL_OF[k] = d + sep + f
    }
    const ensureTerminalsSafe = () => { if (SHELL_OF.claude) ensureTerminals() }
    // 同时挂着终端的对话最多 4 个，多了就关掉最久没看的那个（切回去会自动接回）
    const MAX_LIVE = 4
    const RECENT_KEY = 'fuxing-group:recent'
    let sidebar = null, terminals = null
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

    // 页面刷新后 DSH 不保留 tab 的启动程序，所以自己记：每个对话哪个 tab 是 Claude Code、哪个是 Codex
    const TABS_KEY = 'fuxing-group:tabs'
    const loadTabs = () => { try { const o = JSON.parse(window.localStorage.getItem(TABS_KEY) || '{}'); return o && typeof o === 'object' ? o : {} } catch { return {} } }
    const saveTabs = (o) => { try { window.localStorage.setItem(TABS_KEY, JSON.stringify(o)) } catch { /* 无 localStorage */ } }
    const allTabs = (sid) => { try { return (sidebar?.tabsIn?.(sid) ?? []).filter((t) => t.kind === 'terminal') } catch { return [] } }
    // 这个对话里属于项目群的终端 tab：{ claude: tab, codex: tab }。只读，不改记录
    function ownTabs(sid) {
      const all = allTabs(sid), mine = loadTabs()[sid] ?? {}, out = {}
      for (const agent of Object.keys(SHELL_OF)) {
        const t = all.find((x) => x.contentId === mine[agent])
        if (t) out[agent] = t
      }
      return out
    }
    function forgetTab(sid, agent) {
      const map = loadTabs(); if (!map[sid]) return
      delete map[sid][agent]; if (!Object.keys(map[sid]).length) delete map[sid]; saveTabs(map)
    }
    // 页面刚加载时 DSH 还在恢复 tab 列表，这段时间里「记录里有、列表里没有」不算丢失
    const LOADED_AT = Date.now(), SETTLE_MS = 6000
    const agentTabs = (sid) => Object.values(ownTabs(sid))
    function rememberTab(sid, agent, tab) { const map = loadTabs(); (map[sid] ??= {})[agent] = tab.contentId; saveTabs(map) }
    // 这个 tab 的终端是否已经坏了：终端不存在、连接失败、进程退出
    function deadTab(sid, tab) {
      const st = terminals?.views?.get?.(sid)?.get?.(tab.id)?.state?.getSnapshot?.()
      if (!st) return false
      return st.issue === 'missingTerminal' || st.phase === 'failed' || st.phase === 'closed' || (st.info && st.info.state !== 'running')
    }
    // 关掉一个对话的项目群终端。对话不在屏幕上时，DSH 关 tab 只删 tab、不结束进程，
    // 所以再把这个对话里没挂 tab 的终端按编号逐个结束，不留孤儿进程
    async function closeConversation(sid) {
      const own = ownTabs(sid)
      for (const [agent, t] of Object.entries(own)) { try { sidebar.closeIn(sid, t.id) } catch { /* 已关 */ } forgetTab(sid, agent) }
      try {
        await sleep(500)
        for (const info of await terminals?.recover?.(sid) ?? []) {
          if (!Object.values(SHELL_OF).includes(info.shell?.path)) continue
          try { terminals.close(sid, `fg-reap-${info.id}`, `sidebar://terminal/fg-reap-${info.id}`, info.id) } catch { /* 已关 */ }
        }
      } catch (e) { console.warn('[fuxing-group] 结束后台终端失败', e) }
    }
    const recent = () => { try { return JSON.parse(window.localStorage.getItem(RECENT_KEY) || '[]').filter((x) => typeof x === 'string') } catch { return [] } }
    const saveRecent = (list) => { try { window.localStorage.setItem(RECENT_KEY, JSON.stringify(list)) } catch { /* 无 localStorage */ } }

    // 哪些命令装了：没装的不开页签，第一次发现时弹窗提示一次。查不到时先当都装了，不挡正常使用
    let installed = null, installedAt = 0
    const warned = new Set()
    const NICE = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }
    const HOWTO = { claude: 'npm install -g @anthropic-ai/claude-code', codex: '安装 ChatGPT 桌面版，或 npm install -g @openai/codex', antigravity: '安装 Antigravity 命令行（agy），放在 ~/.local/bin/agy' }
    // 返回值：结果有变化时为 true（调用方据此重跑一次检查，不会因网络失败来回循环）
    async function refreshInstalled() {
      installedAt = Date.now()
      try {
        const r = await window.fetch(PANEL_PATH + 'api/agents', { credentials: 'include', cache: 'no-store' })
        if (!r.ok) return false
        const v = await r.json()
        const changed = JSON.stringify(v) !== JSON.stringify(installed)
        installed = v
        return changed
      } catch { return false /* 查不到就沿用上次结果 */ }
    }
    const isInstalled = (agent) => !installed || installed[agent] !== false
    function warnMissing(agent) {
      if (warned.has(agent)) return
      warned.add(agent)
      // 没装的智能体直接不显示，不弹窗打扰；只在控制台留一句方便排查
      console.info(`[fuxing-group] 没找到 ${NICE[agent]}，不显示它的终端页签。安装：${HOWTO[agent]}`)
    }

    // 正在开的对话，避免订阅回调连着触发时重复开
    const opening = new Set()
    // 老对话里两个智能体终端挤在同一栏时，把后一个拖到右边新开一栏（不重启终端）。
    // 每个对话只自动拆一次：之后你手动合回去，不会再被拆开
    // 本次页面里已拆过栏的对话；刷新页面后清空，DSH 恢复成一栏时会重新拆开
    const splitThisPage = new Set()
    function splitAgents(sid) {
      try {
        // 只在本次页面里记「已拆过」：以前记在浏览器里永久不变，DSH 恢复布局把两栏合回去后插件就再也不拆了
        if (splitThisPage.has(sid)) return
        const own = ownTabs(sid), a = own.codex, b = own.claude
        if (!a || !b) return
        const layout = sidebar?.adopted?.get?.(sid)?.store?.getSnapshot?.()?.bySession?.[sid]?.layout
        const actions = sidebar?.actionsFor?.(sid)
        if (!layout || typeof actions?.dropTab !== 'function') return
        const paneOf = (id) => Object.entries(layout.nodes ?? {}).find(([, n]) => n?.kind === 'pane' && (n.tabs ?? []).some((t) => (t?.id ?? t) === id))?.[0]
        const pa = paneOf(a.id), pb = paneOf(b.id)
        if (!pa || !pb) return
        const markDone = () => { splitThisPage.add(sid) }
        // 已经各占一栏：记下，以后你手动合回去也不再拆
        if (pa !== pb) { markDone(); return }
        // 挤在同一栏：把 Claude Code 拖到右边新开一栏。DSH 最多两栏，已有两栏时它会拒绝
        actions.dropTab(sid, b.id, pa, 'right')
        // 只有真的拆开了才记下；没拆成下次切回这个对话再试
        const after = sidebar?.adopted?.get?.(sid)?.store?.getSnapshot?.()?.bySession?.[sid]?.layout
        const paneAfter = (id) => Object.entries(after?.nodes ?? {}).find(([, n]) => n?.kind === 'pane' && (n.tabs ?? []).some((t) => (t?.id ?? t) === id))?.[0]
        if (after && paneAfter(a.id) && paneAfter(b.id) && paneAfter(a.id) !== paneAfter(b.id)) markDone()
        else console.warn('[fuxing-group] 分栏没成功', { panes: Object.values(after?.nodes ?? {}).filter((n) => n?.kind === 'pane').length })
      } catch (e) { console.warn('[fuxing-group] 分栏失败', e) }
    }

    // ---- 右侧页签的「靠左/靠右」：鼠标停在页签上片刻，像 macOS 绿色按钮那样弹出小菜单 ----
    // 只在右侧栏内排布，最多两半：选中的页签单独占对应半边，其余页签合到另一半。
    // 上下排布上线有 bug，已去掉。若之前留下了上下布局，点靠左/靠右会先合并再左右分开，正好把它改回来
    const Dock = (() => { try { return require('@deepseek-ai/dsh-client-ui-dockkit') } catch { return null } })()
    function placeHalf(sid, tabId, zone) {
      const h = sidebar?.adopted?.get?.(sid)?.store
      const surf = h?.getSnapshot?.()?.bySession?.[sid]
      if (!Dock || typeof h?.store?.update !== 'function' || !surf?.layout?.tabs?.[tabId]) return false
      let n = surf.minted ?? 0
      const mint = (p) => `${p}${++n}`
      let state = surf.layout
      const ops = []
      const apply = (planned) => { if (planned?.length) { state = Dock.replay(state, planned); ops.push(...planned) } }
      const paneOf = (id) => Dock.findTabPane(state, id)?.id
      const home = paneOf(tabId)
      if (!home || !Dock.dockPaneIds(state).includes(home)) return false
      // 1. 先合成一栏：其它栏的页签都挪进这个页签所在的栏
      for (const p of Dock.dockPaneIds(state)) {
        if (p === home) continue
        for (const t of [...Dock.getPane(state, p).tabs]) apply(Dock.planPlaceTab(state, t, home, Dock.getPane(state, home).tabs.length))
      }
      apply(Dock.planSettle(state, mint, undefined))
      // 2. 再把这个页签拆到指定的半边；只有它一个页签时没法分
      const p = paneOf(tabId)
      if (!p || Dock.getPane(state, p).tabs.length < 2) return false
      apply(Dock.planDropTab(state, mint, tabId, p, zone, undefined))
      apply(Dock.planSettle(state, mint, undefined))
      if (!ops.length) return false
      const stepped = Dock.record(surf.history, surf.layout, ops)
      h.store.update((d) => { d.bySession[sid] = { layout: stepped.state, history: stepped.history, minted: n } })
      return true
    }

    function startTabMenu() {
      // 只保留左右：上下排布上线有 bug，已去掉（主人 2026-11-27 要求）
      const ZONES = [['left', '靠左', 'M2 2h6v12H2z'], ['right', '靠右', 'M8 2h6v12H8z']]
      const style = document.createElement('style')
      style.textContent = `.fx-snap{position:fixed;z-index:2147483000;display:flex;gap:6px;padding:7px;border-radius:10px;background:rgba(40,40,44,.92);backdrop-filter:blur(12px);box-shadow:0 6px 24px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.12);animation:fx-snap-in .12s ease-out}
.fx-snap button{all:unset;cursor:pointer;width:30px;height:24px;border-radius:6px;display:grid;place-items:center}
.fx-snap button:hover{background:rgba(255,255,255,.16)}
.fx-snap svg{width:20px;height:16px}
.fx-snap .bg{fill:none;stroke:rgba(255,255,255,.55);stroke-width:1.2}
.fx-snap .on{fill:rgba(255,255,255,.85)}
.fx-snap-tip{position:fixed;z-index:2147483000;padding:4px 8px;border-radius:6px;background:rgba(40,40,44,.92);color:#eee;font:12px system-ui,sans-serif}
@keyframes fx-snap-in{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}`
      document.head.append(style)
      const menu = document.createElement('div')
      menu.className = 'fx-snap'
      let cur = null, showT = 0, hideT = 0
      const hide = () => { clearTimeout(showT); menu.remove(); cur = null }
      const tip = (text, at) => {
        const t = document.createElement('div'); t.className = 'fx-snap-tip'; t.textContent = text
        t.style.left = `${at.left}px`; t.style.top = `${at.bottom + 6}px`
        document.body.append(t); setTimeout(() => t.remove(), 1800)
      }
      for (const [zone, label, d] of ZONES) {
        const b = document.createElement('button')
        b.title = label
        b.innerHTML = `<svg viewBox="0 0 16 16"><rect class="bg" x="2" y="2" width="12" height="12" rx="1.5"/><path class="on" d="${d}"/></svg>`
        b.addEventListener('click', (e) => {
          e.stopPropagation()
          const tabId = cur?.getAttribute('data-dockkit-tab'), at = menu.getBoundingClientRect()
          hide()
          try { if (!placeHalf(currentSessionId(), tabId, zone)) tip('这一栏只有这一个页签，没法分', at) } catch (err) { console.warn('[fuxing-group] 页签排布失败', err) }
        })
        menu.append(b)
      }
      // 只管右侧栏里的页签：这个页签必须在当前对话的右侧栏布局里
      const inRight = (el) => {
        const sid = currentSessionId(), id = el.getAttribute('data-dockkit-tab')
        return !!sid && !!sidebar?.adopted?.get?.(sid)?.store?.getSnapshot?.()?.bySession?.[sid]?.layout?.tabs?.[id]
      }
      const show = (tab) => {
        cur = tab
        const r = tab.getBoundingClientRect()
        document.body.append(menu)
        const w = menu.offsetWidth
        menu.style.left = `${Math.max(4, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 4))}px`
        menu.style.top = `${r.bottom + 4}px`
      }
      const over = (e) => {
        if (menu.contains(e.target)) { clearTimeout(hideT); return }
        const tab = e.target.closest?.('[data-dockkit-tab]')
        if (tab && inRight(tab)) {
          clearTimeout(hideT)
          if (cur !== tab) { clearTimeout(showT); showT = setTimeout(() => show(tab), 450) }
          return
        }
        clearTimeout(showT)
        if (menu.isConnected) { clearTimeout(hideT); hideT = setTimeout(hide, 250) }
      }
      // 按下页签（拖动、切换）时收起，免得挡住
      const down = (e) => { if (!menu.contains(e.target)) hide() }
      document.addEventListener('pointerover', over, true)
      document.addEventListener('pointerdown', down, true)
      return () => { document.removeEventListener('pointerover', over, true); document.removeEventListener('pointerdown', down, true); hide(); style.remove() }
    }

    function ensureTerminals() {
      if (!SHELL_OF.claude) return // 还没拿到启动脚本目录
      try {
        const sid = sidebar?.mounted?.getSnapshot?.()
        if (!sidebar || !sid) return
        // 最近使用顺序：当前对话放最前，超出的关掉终端
        const list = [sid, ...recent().filter((x) => x !== sid)]
        for (const old of list.slice(MAX_LIVE)) closeConversation(old)
        saveRecent(list.slice(0, MAX_LIVE))
        if (opening.has(sid)) return
        // 先关掉坏掉的（终端不存在、进程退出），再补缺的
        const own = ownTabs(sid)
        for (const [agent, t] of Object.entries(own)) if (deadTab(sid, t)) { try { sidebar.closeIn(sid, t.id) } catch { /* 已关 */ } forgetTab(sid, agent); delete own[agent] }
        // 没装的命令：已有页签关掉，不再补开，第一次发现时弹窗提示
        if (Date.now() - installedAt > 30_000) refreshInstalled().then((v) => { if (v) ensureTerminals() })
        for (const a of Object.keys(SHELL_OF)) if (!isInstalled(a)) {
          warnMissing(a)
          if (own[a]) { try { sidebar.closeIn(sid, own[a].id) } catch { /* 已关 */ } forgetTab(sid, a); delete own[a] }
        }
        const missing = Object.keys(SHELL_OF).filter((a) => !own[a] && isInstalled(a))
        // 终端都在了：老对话里两个终端若挤在一栏，拆成两栏
        if (!missing.length) { splitAgents(sid); return }
        const recorded = loadTabs()[sid] ?? {}
        if (missing.some((a) => recorded[a]) && Date.now() - LOADED_AT < SETTLE_MS) {
          clearTimeout(retryTimer); retryTimer = setTimeout(ensureTerminals, 1000); return
        }
        for (const a of missing) forgetTab(sid, a)
        opening.add(sid)
        // 出错也要放开标记，否则之后的重试都会被跳过
        try {
          // 收起状态不强行展开：终端在后台照样运行
          // 每个智能体独占一栏：已经有别的智能体终端时，新终端放进新分出的一栏（侧栏太窄时 DSH 会退回成同栏页签）
          let hasAgentTab = Object.keys(own).length > 0
          for (const agent of missing) {
            const before = new Set(allTabs(sid).map((t) => t.id))
            sidebar.openTab('terminal', { params: { shellPath: SHELL_OF[agent] }, ...(hasAgentTab ? { preferNewPane: true } : {}) })
            hasAgentTab = true
            const fresh = allTabs(sid).find((t) => !before.has(t.id))
            if (fresh) rememberTab(sid, agent, fresh)
          }
        } catch (e) { opening.delete(sid); throw e }
        // 终端开好后再走一遍：两个终端若被 DSH 退回成同栏页签，这一遍会把它们拆成两栏
        // （之前只在切换对话时才会拆，新开的对话一直停在一栏）
        // 只补拆栏，不重走整个补终端流程：万一新终端没记上，重走会反复多开终端
        setTimeout(() => { opening.delete(sid); splitAgents(sid) }, 1500)
      } catch (e) {
        if (/no session surface/i.test(String(e?.message))) { clearTimeout(retryTimer); retryTimer = setTimeout(ensureTerminals, 500); return }
        console.warn('[fuxing-group] 打开右侧终端失败', e)
      }
    }
    let retryTimer = null

    // 对话被删除（DSH 里删除 = 归档）：关掉它的两个终端，群消息先留着，恢复对话还能接上
    function closeArchived() {
      try {
        const archived = workspacesSvc?.list?.getSnapshot?.().archivedSessionIds ?? []
        if (!sidebar || !archived.length) return
        const gone = new Set(archived.map(String))
        for (const sid of gone) if (agentTabs(sid).length || recent().includes(sid)) closeConversation(sid)
        const list = recent(); const kept = list.filter((x) => !gone.has(x))
        if (kept.length !== list.length) saveRecent(kept)
      } catch (e) { console.warn('[fuxing-group] 关闭已删除对话的终端失败', e) }
    }

    // ---- 终端转发：hub 把群消息推过来，这里打进这个对话右侧对应的终端，再回执 ----
    // 终端输入只能从页面这一侧写，所以 DSH 页面要开着（侧栏收起、切到别的对话都没关系）
    // macOS 上 /tmp、/var 实际在 /private 下，DSH 报的是解析后的路径，比较前去掉这个前缀
    const normDir = (p) => String(p ?? '').replace(/[\\/]+$/, '').replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '')

    function findTerminal(agent, group) {
      const want = SHELL_OF[agent]
      // 只在这个对话自己的终端里找
      for (const view of terminals?.views?.get?.(group)?.values?.() ?? []) {
        const st = view?.state?.getSnapshot?.()
        if (st?.info?.state === 'running' && st.info.shell?.path === want) return { view, st }
      }
      return null
    }

    // 发给谁就把右侧切到谁的页签；只在这个对话正显示时切，切完把光标还给 DSH 输入框
    function showTab(agent, group) {
      try {
        if (!sidebar || sidebar.mounted?.getSnapshot?.() !== group) return
        const tab = ownTabs(group)[agent]
        if (!tab || sidebar.active?.()?.id === tab.id) return
        const keep = document.activeElement
        sidebar.focus(tab.id)
        if (keep instanceof HTMLElement && keep.closest('[data-composer-input]')) setTimeout(() => keep.focus(), 0)
      } catch (e) { console.warn('[fuxing-group] 切换右侧页签失败', e) }
    }

    async function typeInto(agent, group, cwd, text) {
      if (!terminals) throw new Error('这个 DSH 版本没有提供终端接口')
      const name = NICE[agent] ?? agent
      // 没装：不开页签，直接告诉群里怎么装
      if (Date.now() - installedAt > 10_000) await refreshInstalled()
      if (!isInstalled(agent)) { warnMissing(agent); throw new Error(`这台电脑上没有安装 ${name}，消息送不到。安装：${HOWTO[agent]}，装好后刷新页面`) }
      let hit = findTerminal(agent, group)
      if (!hit) {
        // 终端没了（服务重启、进程被关）：关掉坏页签，重开一个，最多等 15 秒
        try { const t = ownTabs(group)[agent]; if (t) { sidebar?.closeIn?.(group, t.id); forgetTab(group, agent) } } catch { /* 已关 */ }
        ensureTerminals()
        const until = Date.now() + 15000
        while (!(hit = findTerminal(agent, group))) {
          if (Date.now() > until) throw new Error(`右侧 ${name} 终端没能自动重开。切到这个对话再点「重发」`)
          await sleep(500)
          if (!ownTabs(group)[agent]) ensureTerminals()
        }
      }
      if (cwd && normDir(hit.st.info.cwd) !== normDir(cwd)) throw new Error(`右侧 ${name} 终端的目录是 ${hit.st.info.cwd}，不是这个对话的目录 ${cwd}`)
      showTab(agent, group)
      // 侧栏收起或 tab 不在前台时，DSH 会把终端视图卸下、断开连接（进程还在）。这里自己接上
      if (!hit.view.mounted || !hit.view.attachment) {
        try { hit.view.mount() } catch (e) { throw new Error(`接不上右侧终端：${e?.message ?? e}`) }
      }
      const until = Date.now() + 8000
      while (!(hit.view.attachment && hit.view.state.getSnapshot().writable)) {
        if (Date.now() > until) throw new Error('右侧终端 8 秒内没接上（不可写），稍后点「重发」')
        await sleep(200)
      }
      // 括号粘贴：多行消息整段进去，不会在第一个换行处就提交
      hit.view.write('\x1b[200~' + text + '\x1b[201~')
      await sleep(300)
      hit.view.write('\r')
    }

    function startRelay() {
      let es = null, stopped = false, retry = null
      const api = (p) => { const u = new URL(panelUrl(), window.location.origin); u.pathname += 'api/' + p; return u.toString() }
      const ack = (body) => window.fetch(api('relay/ack'), { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {})
      const open = () => {
        if (stopped) return
        es = new window.EventSource(api('relay/events'), { withCredentials: true })
        es.onmessage = async (ev) => {
          let m; try { m = JSON.parse(ev.data) } catch { return }
          try { await typeInto(m.agent, m.group, m.cwd, m.text); ack({ id: m.id, ok: true }) }
          catch (e) { ack({ id: m.id, ok: false, error: String(e?.message ?? e) }) }
        }
        // 断了 5 秒后重连（hub 重启、网络抖动）
        es.onerror = () => { es?.close(); es = null; clearTimeout(retry); retry = setTimeout(open, 5000) }
      }
      open()
      return () => { stopped = true; clearTimeout(retry); es?.close() }
    }

    // ---- 最左侧工具列（类似 ChatGPT 最左边那一列）----
    // DSH 没有常驻的「最左一列」位置，做法是：在浮层里固定一列，再把 DSH 主框架整体右移 RAIL_W。
    // 主框架按自己的实际宽度排版，左侧栏、中间区、右侧终端都会自动让出位置。
    // 以后加工具：在 RAIL_TOOLS 里加一项，或运行时调用 window.__fuxingRail.add({ id, label, icon, onClick })
    const RAIL_W = 48
    let layoutSvc = null
    // 第二列（DSH 左侧栏）收起时整列收没：DSH 网页版收起会留 56px 图标窄栏，
    // 这里在收起状态下把主框架第一条轨道改成 0px，中间区自动补上，右侧终端宽度不变。
    // DSH 以后改了布局写法只会失效（退回 56px 窄栏），开关本身不受影响。
    function mountSidebarFullCollapse() {
      let frame = null, mo = null
      const fix = () => {
        if (!frame || !frame.hasAttribute('data-sidebar-collapsed')) return
        const cur = frame.style.gridTemplateColumns || ''
        const next = cur.replace(/^\s*[\d.]+px/, '0px')
        if (next !== cur) frame.style.gridTemplateColumns = next
      }
      const attach = () => {
        if (frame?.isConnected) return
        mo?.disconnect(); mo = null
        frame = document.querySelector('[class*="_frame"][style*="grid-template-columns"]')
        if (!frame) return
        mo = new MutationObserver(fix)
        mo.observe(frame, { attributes: true, attributeFilter: ['style', 'data-sidebar-collapsed'] })
        fix()
      }
      attach()
      const timer = setInterval(attach, 1000)
      return () => { clearInterval(timer); mo?.disconnect() }
    }
    // ---- 第二列「项目文件」：点工具栏第二个图标，第二列换成当前对话工作区的文件树，点文件在右侧打开预览 ----
    // 列目录用 DSH 自带的 workspaceFiles.list，打开文件用 DSH 的文件地址，和右侧「文件」页签走同一条路
    let remoteSvc = null
    let filesOpen = false
    const filesListeners = new Set()
    function setFilesOpen(v) { filesOpen = !!v; filesListeners.forEach((f) => f()) }
    function useFilesOpen() {
      const [, bump] = React.useState(0)
      React.useEffect(() => { const f = () => bump((n) => n + 1); filesListeners.add(f); return () => filesListeners.delete(f) }, [])
      return filesOpen
    }
    function currentSessionId() {
      try { return Object.values(sessionsSvc?.list?.getSnapshot?.().byId ?? {}).find((r) => (r.retainedBy?.mainView ?? 0) > 0)?.id ?? null } catch { return null }
    }
    const encSeg = (s) => encodeURIComponent(s).replace(/%3A/gi, ':')
    function fileAddress(sid, root, path) {
      const p = path.replace(/\\/g, '/'), r = String(root ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
      const rel = r && p.startsWith(r + '/') ? p.slice(r.length + 1) : p
      return 'dsh-resource://file/session/' + encSeg(sid) + '/' + rel.split('/').map(encSeg).join('/')
    }
    const childPath = (parent, name) => `${parent.replace(/[/\\]+$/, '')}/${name}`
    const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    const sortEntries = (es) => [...es].sort((a, b) => (Number(b.type === 'directory') - Number(a.type === 'directory')) || byName.compare(a.name, b.name))
    function toggleFiles() {
      const next = !filesOpen
      // 文件树和容器面板占同一块地方，开一个就关另一个
      if (next) { dockerOpen = false; vaultOpen = false; dbOpen = false }
      setFilesOpen(next)
      // 第二列收着的话先展开，不然文件树没地方显示
      if (next && document.querySelector('[data-sidebar-collapsed]')) layoutSvc?.toggleSidebar?.()
    }
    function FilesPanel() {
      const open = useFilesOpen()
      // 当前对话和目录在定时器里取：这层面板比 sessions 服务先挂上，单靠订阅可能一直拿不到
      const [cur, setCur] = React.useState({ sid: null, ws: null })
      const sid = open ? cur.sid : null
      const ws = cur.ws
      const root = ws?.cwd ?? null
      React.useEffect(() => {
        if (!open) return
        const tick = () => setCur((o) => {
          const s = currentSessionId(), w = currentWorkspace()
          return o.sid === s && o.ws?.cwd === w?.cwd && o.ws?.name === w?.name ? o : { sid: s, ws: w }
        })
        tick()
        const t = setInterval(tick, 500)
        return () => clearInterval(t)
      }, [open])
      const [rect, setRect] = React.useState(null)
      const [dirs, setDirs] = React.useState({})
      const [expanded, setExpanded] = React.useState(() => new Set())
      const keyRef = React.useRef('')
      // 盖在第二列上：跟着第二列的位置和大小走
      React.useEffect(() => {
        if (!open) { setRect(null); return }
        const tick = () => {
          const r = document.querySelector('[class*="_sidebarCol"]')?.getBoundingClientRect()
          setRect((o) => {
            if (!r || r.width < 80) return null
            return o && o.left === r.left && o.top === r.top && o.width === r.width && o.height === r.height ? o : { left: r.left, top: r.top, width: r.width, height: r.height }
          })
        }
        tick()
        const t = setInterval(tick, 300)
        window.addEventListener('resize', tick)
        return () => { clearInterval(t); window.removeEventListener('resize', tick) }
      }, [open])
      const load = async (path) => {
        const key = keyRef.current
        setDirs((d) => ({ ...d, [path]: { ...(d[path] ?? {}), loading: true } }))
        let v
        try {
          const res = await remoteSvc.workspaceFiles.list(sid, path, new AbortController().signal)
          v = res?.ok ? { entries: sortEntries(res.value?.entries ?? []), truncated: !!res.value?.truncated } : { error: res?.error?.message || '读取失败' }
        } catch (e) { v = { error: String(e?.message ?? e) } }
        // 中途换了对话：旧结果丢掉
        if (keyRef.current === key) setDirs((d) => ({ ...d, [path]: v }))
      }
      React.useEffect(() => {
        keyRef.current = `${sid}|${root}`
        setDirs({}); setExpanded(new Set())
        if (sid && root && remoteSvc?.workspaceFiles?.list) load(root)
      }, [sid, root])
      if (!open || !rect) return null
      const toggleDir = (path) => {
        setExpanded((s) => { const n = new Set(s); if (n.has(path)) n.delete(path); else { n.add(path); if (!dirs[path]?.entries) load(path) } return n })
      }
      const openFile = (path) => {
        try { sidebar?.openResource?.(fileAddress(sid, root, path)) } catch (e) { console.warn('[fuxing-files] 打开文件失败', e) }
      }
      const h = React.createElement
      const note = (key, text, depth) => h('div', { key, className: 'fx-note', style: { paddingLeft: 12 + depth * 14 } }, text)
      const level = (path, depth) => {
        const d = dirs[path]
        if (!d || (d.loading && !d.entries)) return [note(path + '#l', '读取中…', depth)]
        if (d.error) return [note(path + '#e', `读不了：${d.error}`, depth)]
        if (!d.entries.length) return [note(path + '#0', '空文件夹', depth)]
        const rows = []
        for (const e of d.entries) {
          const p = childPath(path, e.name), isDir = e.type === 'directory', isOpen = expanded.has(p)
          rows.push(h('button', {
            key: p, type: 'button', className: 'fx-row', title: p, style: { paddingLeft: 8 + depth * 14 },
            onClick: () => (isDir ? toggleDir(p) : openFile(p)),
          }, h('span', { className: 'fx-caret' }, isDir ? (isOpen ? '▾' : '▸') : ''),
            h('span', { className: 'fx-icon' }, isDir ? '📁' : '📄'),
            h('span', { className: 'fx-name' }, e.name)))
          if (isDir && isOpen) rows.push(...level(p, depth + 1))
        }
        if (d.truncated) rows.push(note(path + '#t', '文件太多，只显示了一部分', depth))
        return rows
      }
      const body = !sid || !root ? [note('none', '当前对话没有工作区目录', 0)]
        : !remoteSvc?.workspaceFiles?.list ? [note('nosvc', '这个版本的 DSH 没有列目录接口', 0)]
        : level(root, 0)
      return h('aside', { className: 'fx-files', style: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, 'aria-label': '项目文件' },
        h('div', { className: 'fx-head' },
          h('span', { className: 'fx-title', title: root ?? '' }, ws?.name ?? '项目文件'),
          h('button', { type: 'button', title: '刷新', onClick: () => { setDirs({}); if (sid && root) { load(root); expanded.forEach((p) => load(p)) } } }, '⟳'),
          h('button', { type: 'button', title: '关闭，回到对话列表', onClick: () => setFilesOpen(false) }, '✕')),
        h('div', { className: 'fx-body' }, ...body))
    }
    // ---- 第二列「容器」：点工具栏鲸鱼图标，第二列换成 Docker 连接 → 容器列表 → 日志 ----
    // 后端在 hub/docker.mjs，直连 Docker Engine API（本机 socket / 经 SSH 转发 / TCP）
    let dockerOpen = false
    // 和文件树共用一组监听：开关任何一个，工具栏和两个面板都重画
    function setDockerOpen(v) { dockerOpen = !!v; filesListeners.forEach((f) => f()) }
    function toggleDocker() {
      const next = !dockerOpen
      if (next) { vaultOpen = false; dbOpen = false; setFilesOpen(false) }
      setDockerOpen(next)
      if (next && document.querySelector('[data-sidebar-collapsed]')) layoutSvc?.toggleSidebar?.()
    }
    async function dapi(path, { method = 'GET', body } = {}) {
      const u = new URL(panelUrl(), window.location.origin)
      const [p, q] = path.split('?')
      u.pathname += 'api/docker/' + p
      if (q) u.search = '?' + q
      const r = await window.fetch(u.toString(), { method, credentials: 'include', cache: 'no-store',
        headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
      let v = null
      try { v = await r.json() } catch { /* 不是 JSON */ }
      if (!r.ok || (v && typeof v.error === 'string')) throw new Error(v?.error || v?.message || `HTTP ${r.status}`)
      return v
    }
    // 跟着第二列的位置和大小走（和文件树同一个做法）
    function useSidebarRect(open) {
      const [rect, setRect] = React.useState(null)
      React.useEffect(() => {
        if (!open) { setRect(null); return }
        const tick = () => {
          const r = document.querySelector('[class*="_sidebarCol"]')?.getBoundingClientRect()
          setRect((o) => {
            if (!r || r.width < 80) return null
            return o && o.left === r.left && o.top === r.top && o.width === r.width && o.height === r.height ? o : { left: r.left, top: r.top, width: r.width, height: r.height }
          })
        }
        tick()
        const t = setInterval(tick, 300)
        window.addEventListener('resize', tick)
        return () => { clearInterval(t); window.removeEventListener('resize', tick) }
      }, [open])
      return rect
    }
    const DK_COLORS = { red: '#ff5f57', orange: '#ff9f0a', yellow: '#ffd60a', green: '#30d158', cyan: '#64d2ff', blue: '#0a84ff', purple: '#bf5af2', gray: '#8e8e93' }
    const DK_PROTO = [['unix', 'Unix Socket'], ['unix-nc', 'Unix Socket（nc 转发）'], ['unix-sudo-nc', 'Unix Socket（sudo nc）'], ['http', 'TCP（HTTP）'], ['https', 'TCP（HTTPS/TLS）']]
    const DK_BLANK = { name: '', color: 'blue', env: '', protocol: 'unix', via: 'local', sshUser: '', sshHost: '', sshPort: '', socket: '/var/run/docker.sock', host: '', port: '', note: '' }
    // 环境只给固定几项，下拉选；'' 表示未设置
    const DK_ENVS = ['', '生产', '预发', '测试', '开发']
    function DockerForm({ init, found, onDone }) {
      const h = React.createElement
      const [f, setF] = React.useState(() => {
        const o = { ...DK_BLANK, ...(init ?? {}) }
        // 旧连接只有 ssh 一个字段（user@地址:端口），打开时拆到三个框里
        if (!o.sshHost && o.ssh) {
          let v = String(o.ssh); const at = v.lastIndexOf('@')
          if (at > 0) { o.sshUser = o.sshUser || v.slice(0, at); v = v.slice(at + 1) }
          const m = /^([^:]+):(\d{1,5})$/.exec(v)
          if (m) { v = m[1]; o.sshPort = o.sshPort || m[2] }
          o.sshHost = v
        }
        if (!o.sshPort) o.sshPort = ''
        return o
      })
      const [msg, setMsg] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const set = (k) => (e) => { const v = e.target.value; setF((o) => ({ ...o, [k]: v })) }
      const unix = f.protocol.startsWith('unix')
      const run = async (kind) => {
        setBusy(true); setMsg(null)
        try {
          if (kind === 'test') {
            const p = await dapi('test', { method: 'POST', body: f })
            setMsg({ ok: true, text: `连上了：Docker ${p?.version ?? ''}，运行中 ${p?.running ?? '?'} / 共 ${p?.containers ?? '?'} 个容器` })
          } else onDone(await dapi('connections', { method: 'PUT', body: f }) ?? {})
        } catch (e) { setMsg({ ok: false, text: String(e?.message ?? e) }) }
        setBusy(false)
      }
      const row = (label, el) => h('label', { className: 'fx-field' }, h('span', null, label), el)
      const input = (k, ph, extra) => h('input', { value: f[k] ?? '', placeholder: ph, onChange: set(k), spellCheck: false, ...extra })
      return h('div', { className: 'fx-form' },
        row('名称', input('name', '比如 生产-web01')),
        row('颜色', h('div', { className: 'fx-colors' }, ...Object.entries(DK_COLORS).map(([k, c]) => h('button', {
          key: k, type: 'button', title: k, 'data-on': f.color === k ? '' : undefined, style: { background: c }, onClick: () => setF((o) => ({ ...o, color: k })) })))),
        row('环境', h('select', { value: f.env ?? '', onChange: set('env') },
          ...DK_ENVS.map((v) => h('option', { key: v, value: v }, v || '未设置')),
          // 旧配置里手填过别的环境名，保留它，不让下拉把值吞掉
          f.env && !DK_ENVS.includes(f.env) ? h('option', { key: f.env, value: f.env }, f.env) : null)),
        row('连接方式', h('select', { value: f.via, onChange: set('via') }, h('option', { value: 'local' }, '本机'), h('option', { value: 'ssh' }, '经 SSH'))),
        // SSH 三项分开填：地址 / 端口 / 用户名，不让人在一个框里混写 user@host:port
        f.via === 'ssh' ? row('SSH 地址', input('sshHost', 'IP 或域名，如 192.168.0.110；也可选 ~/.ssh/config 里的主机', { list: 'fx-ssh-hosts' })) : null,
        f.via === 'ssh' ? h('div', { className: 'fx-row2' },
          row('SSH 端口', input('sshPort', '22（不填就用默认）', { inputMode: 'numeric' })),
          row('SSH 用户名', input('sshUser', '如 root（不填用 ssh 配置里的）'))) : null,
        f.via === 'ssh' ? h('div', { className: 'fx-hint' }, '登录用本机 ~/.ssh 里的密钥，不需要填密码。') : null,
        f.via === 'ssh' ? h('datalist', { id: 'fx-ssh-hosts' }, ...(found?.sshHosts ?? []).map((x) => h('option', { key: x, value: x }))) : null,
        row('协议', h('select', { value: f.protocol, onChange: set('protocol') }, ...DK_PROTO.map(([v, t]) => h('option', { key: v, value: v }, t)))),
        unix ? row('Socket 路径', input('socket', '/var/run/docker.sock'))
          : row('地址', input('host', f.via === 'ssh' ? '127.0.0.1（远端机器上看到的地址）' : '192.168.1.10')),
        unix ? null : row('端口', input('port', f.protocol === 'https' ? '2376' : '2375', { inputMode: 'numeric' })),
        row('备注', h('textarea', { value: f.note ?? '', rows: 2, onChange: set('note') })),
        msg ? h('div', { className: 'fx-msg', 'data-ok': msg.ok ? '' : undefined }, msg.text) : null,
        h('div', { className: 'fx-actions' },
          h('button', { type: 'button', disabled: busy, onClick: () => run('test') }, busy ? '请稍候…' : '测试连接'),
          h('button', { type: 'button', disabled: busy, className: 'fx-primary', onClick: () => run('save') }, '保存'),
          h('button', { type: 'button', onClick: () => onDone(null) }, '取消')))
    }
    function useDockerOpen() {
      const [, bump] = React.useState(0)
      React.useEffect(() => { const f = () => bump((n) => n + 1); filesListeners.add(f); return () => filesListeners.delete(f) }, [])
      return dockerOpen
    }
    const DK_STATE = { running: '运行中', exited: '已停止', paused: '已暂停', restarting: '重启中', created: '已创建', dead: '已失效' }
    // 第二列的容器面板：连接列表 → 某个连接的容器 → 某个容器的日志
    function DockerPanel() {
      const open = useDockerOpen()
      const rect = useSidebarRect(open)
      const h = React.createElement
      const [conns, setConns] = React.useState(null)
      const [found, setFound] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [form, setForm] = React.useState(null) // null | {} 新建 | 某个连接 修改
      const [cur, setCur] = React.useState(null)    // 当前连接
      const [info, setInfo] = React.useState({})     // 每个连接的概况 / 错误
      const [list, setList] = React.useState(null)
      const [listErr, setListErr] = React.useState(null)
      const [log, setLog] = React.useState(null)     // { c: 容器, text, loading, error }
      const [busy, setBusy] = React.useState('')
      const loadConns = async () => {
        setErr(null)
        try {
          const v = await dapi('connections'); setConns(v ?? [])
          for (const c of v ?? []) dapi(`connections/${encodeURIComponent(c.id)}/info`)
            .then((p) => setInfo((o) => ({ ...o, [c.id]: { ok: true, ...p } })))
            .catch((e) => setInfo((o) => ({ ...o, [c.id]: { ok: false, error: String(e?.message ?? e) } })))
        } catch (e) { setErr(String(e?.message ?? e)) }
      }
      const loadList = async (c = cur) => {
        if (!c) return
        setListErr(null)
        try { setList(await dapi(`connections/${encodeURIComponent(c.id)}/containers`) ?? []) } catch (e) { setListErr(String(e?.message ?? e)); setList(null) }
      }
      React.useEffect(() => { if (open) { loadConns(); dapi('discover').then(setFound).catch(() => {}) } }, [open])
      // 看着容器列表时每 5 秒刷新一次状态
      React.useEffect(() => {
        if (!open || !cur || form) return
        loadList(cur)
        const t = setInterval(() => loadList(cur), 5000)
        return () => clearInterval(t)
      }, [open, cur?.id, !!form])
      if (!open || !rect) return null
      const base = (c) => `connections/${encodeURIComponent(c.id)}`
      const act = async (x, a) => {
        if (a === 'stop' && !window.confirm(`停止容器 ${x.name}？`)) return
        setBusy(x.id + a)
        try { await dapi(`${base(cur)}/containers/${x.id}/${a}`, { method: 'POST' }) } catch (e) { window.alert(`操作失败：${e?.message ?? e}`) }
        setBusy(''); loadList()
      }
      const openLog = async (x) => {
        setLog({ c: x, loading: true, text: '' })
        try { const v = await dapi(`${base(cur)}/containers/${x.id}/logs?tail=300`); setLog({ c: x, text: v?.text ?? '' }) }
        catch (e) { setLog({ c: x, error: String(e?.message ?? e) }) }
      }
      const del = async (c) => {
        if (!window.confirm(`删除连接「${c.name}」？只删配置，不动 Docker。`)) return
        try { await dapi(base(c), { method: 'DELETE' }) } catch (e) { window.alert(String(e?.message ?? e)) }
        if (cur?.id === c.id) { setCur(null); setLog(null) }
        loadConns()
      }
      const note = (key, text) => h('div', { key, className: 'fx-note', style: { paddingLeft: 12 } }, text)
      const dot = (c) => h('span', { className: 'dk-dot', style: { background: DK_COLORS[c.color] ?? DK_COLORS.blue } })
      const headBtn = (title, text, onClick) => h('button', { type: 'button', title, onClick }, text)
      // 第二列是一棵树：连接 → 容器 → 日志；新建、修改连接用弹窗
      let title = '容器', back = null, extra = [], body
      // 树状：点连接在它下面展开容器，点「日志」在容器下面展开日志，不再另开一栏
      const logBox = (x) => log?.c.id !== x.id ? null : h('div', { key: 'log', className: 'dk-logbox' },
        log.loading ? note('l', '读取中…') : log.error ? note('e', `读不了：${log.error}`)
          : h('pre', { className: 'dk-log' }, log.text || '（没有日志）'),
        h('div', { className: 'dk-btns' },
          h('button', { type: 'button', onClick: () => openLog(x) }, '重新读取'),
          h('button', { type: 'button', onClick: () => setLog(null) }, '收起日志')))
      const tree = !cur ? null : listErr ? [note('e', `连不上：${listErr}`)] : !list ? [note('l', '读取中…')] : !list.length ? [note('0', '没有容器')]
        : list.map((x) => h('div', { key: x.id, className: 'dk-ct', 'data-state': x.state },
          h('div', { className: 'dk-ct-top' }, h('span', { className: 'dk-st', title: x.status }), h('span', { className: 'fx-name', title: x.name }, x.name)),
          h('div', { className: 'dk-sub', title: x.image }, `${DK_STATE[x.state] ?? x.state} · ${x.image}`),
          x.ports.length ? h('div', { className: 'dk-sub' }, x.ports.join('  ')) : null,
          h('div', { className: 'dk-btns' },
            x.state === 'running' ? null : h('button', { type: 'button', disabled: !!busy, onClick: () => act(x, 'start') }, busy === x.id + 'start' ? '…' : '启动'),
            x.state === 'running' ? h('button', { type: 'button', disabled: !!busy, onClick: () => act(x, 'stop') }, busy === x.id + 'stop' ? '…' : '停止') : null,
            h('button', { type: 'button', disabled: !!busy, onClick: () => act(x, 'restart') }, busy === x.id + 'restart' ? '…' : '重启'),
            h('button', { type: 'button', 'data-on': log?.c.id === x.id ? '' : undefined, onClick: () => (log?.c.id === x.id ? setLog(null) : openLog(x)) }, '日志')),
          logBox(x)))
      {
        extra = [headBtn('新建连接', '＋', () => setForm({})), headBtn('刷新', '⟳', () => { loadConns(); loadList() })]
        body = err ? [note('e', `读不了：${err}`)] : !conns ? [note('l', '读取中…')]
          : !conns.length ? [note('0', '还没有连接。点右上角 ＋ 新建。')]
          : conns.map((c) => {
            const i = info[c.id]
            const sub = !i ? '检查中…' : i.ok ? `Docker ${i.version ?? ''} · 运行中 ${i.running ?? '?'} / ${i.containers ?? '?'}` : `连不上：${i.error}`
            return h('div', { key: c.id, className: 'dk-conn', 'data-bad': i && !i.ok ? '' : undefined, 'data-cur': cur?.id === c.id ? '' : undefined },
              h('button', { type: 'button', className: 'fx-row', onClick: () => { setCur(cur?.id === c.id ? null : c); setList(null); setLog(null) } }, dot(c),
                h('span', { className: 'dk-caret' }, cur?.id === c.id ? '▾' : '▸'), h('span', { className: 'fx-name' }, c.name), c.env ? h('span', { className: 'dk-env' }, c.env) : null),
              h('div', { className: 'dk-sub', title: c.note || '' }, sub),
              h('div', { className: 'dk-btns' },
                h('button', { type: 'button', onClick: () => setForm(c) }, '修改'),
                h('button', { type: 'button', onClick: () => del(c) }, '删除')),
              cur?.id === c.id ? h('div', { className: 'dk-tree' }, ...(tree ?? [])) : null)
          })
      }
      const main = h('aside', { key: 'main', className: 'fx-files fx-docker', style: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, 'aria-label': '容器' },
        h('div', { className: 'fx-head' },
          back ? headBtn('返回', '‹', back) : null,
          h('span', { className: 'fx-title', title }, title), ...extra,
          headBtn('关闭，回到对话列表', '✕', () => setDockerOpen(false))),
        h('div', { className: 'fx-body' }, ...body))
      // 新建 / 修改连接：弹窗
      const modal = form ? h('div', { key: 'modal', className: 'dk-mask', onMouseDown: (e) => { if (e.target === e.currentTarget) setForm(null) } },
        h('div', { className: 'fx-files fx-docker dk-modal', role: 'dialog', 'aria-label': form.id ? '修改连接' : '新建连接' },
          h('div', { className: 'fx-head' },
            h('span', { className: 'fx-title' }, form.id ? `修改：${form.name}` : '新建连接'),
            headBtn('关闭', '✕', () => setForm(null))),
          h('div', { className: 'fx-body' }, h(DockerForm, { init: form, found, onDone: (saved) => {
            setForm(null)
            if (saved) { loadConns(); if (cur?.id && cur.id === saved.id) setCur(saved) }
          } })))) : null
      return h(React.Fragment, null, main, modal)
    }
    const RAIL_CSS_ID = 'fuxing-rail-css'
    // 线条图标（18px，跟随文字颜色），样式参照 HexHub 最左一列
    const railIcon = (...parts) => () => React.createElement('svg', {
      width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    }, ...parts.map((d, i) => React.createElement('path', { key: i, d })))
    // ---- 第二列「环境变量」：账号 / 地址 / 密码集中管理（后端 hub/vault.mjs）----
    // 密码只进 macOS 钥匙串，接口从不返回；大模型用 `dsh-vault run <变量名> -- <命令>` 以环境变量拿到
    let vaultOpen = false
    function setVaultOpen(v) { vaultOpen = !!v; filesListeners.forEach((f) => f()) }
    function useVaultOpen() {
      const [, bump] = React.useState(0)
      React.useEffect(() => { const f = () => bump((n) => n + 1); filesListeners.add(f); return () => filesListeners.delete(f) }, [])
      return vaultOpen
    }
    function toggleVault() {
      const next = !vaultOpen
      if (next) { dockerOpen = false; dbOpen = false; setFilesOpen(false) }
      setVaultOpen(next)
      if (next && document.querySelector('[data-sidebar-collapsed]')) layoutSvc?.toggleSidebar?.()
    }
    async function vapi(path, { method = 'GET', body } = {}) {
      const u = new URL(panelUrl(), window.location.origin)
      u.pathname += 'api/vault/' + path
      const r = await window.fetch(u.toString(), { method, credentials: 'include', cache: 'no-store',
        headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
      let v = null
      try { v = await r.json() } catch { /* 不是 JSON */ }
      if (!r.ok || (v && typeof v.error === 'string')) throw new Error(v?.error || `HTTP ${r.status}`)
      return v
    }
    // [值, 显示名, 默认端口]
    const VT_KINDS = [['mysql', 'MySQL', 3306], ['mariadb', 'MariaDB', 3306], ['postgresql', 'PostgreSQL', 5432], ['kingbase', '人大金仓', 54321],
      ['dameng', '达梦', 5236], ['oracle', 'Oracle', 1521], ['sqlserver', 'SQL Server', 1433], ['redis', 'Redis', 6379], ['mongodb', 'MongoDB', 27017],
      ['elasticsearch', 'Elasticsearch', 9200], ['clickhouse', 'ClickHouse', 8123], ['doris', 'Doris', 9030], ['starrocks', 'StarRocks', 9030],
      ['tdengine', 'TDengine', 6041], ['hive', 'Hive', 10000], ['hbase', 'HBase', 9090], ['sqlite', 'SQLite', ''], ['duckdb', 'DuckDB', ''],
      ['ssh', 'SSH', 22], ['http', 'HTTP / API', ''], ['other', '其他', '']]
    const VT_BLANK = { name: '', env: '', kind: 'mysql', host: '', port: '', user: '', database: '', tag: '', note: '' }
    function VaultForm({ init, onDone }) {
      const h = React.createElement
      const [f, setF] = React.useState(() => ({ ...VT_BLANK, ...(init ?? {}), password: '', clearSecret: false }))
      const [msg, setMsg] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const set = (k) => (e) => { const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value; setF((o) => ({ ...o, [k]: v })) }
      const kind = VT_KINDS.find((k) => k[0] === f.kind)
      const field = (label, k, props = {}) => h('label', { className: 'fx-field' }, h('span', null, label), h('input', { value: f[k], onChange: set(k), ...props }))
      const save = async () => {
        setBusy(true); setMsg(null)
        try { const body = { ...f }; if (!body.password) delete body.password; onDone(await vapi('entries', { method: 'PUT', body })) }
        catch (e) { setMsg(e.message) } finally { setBusy(false) }
      }
      return h('div', { className: 'fx-form' },
        field('名称', 'name', { placeholder: '如 星舟 MySQL' }),
        field('变量名', 'env', { placeholder: 'XINGZHOU_MYSQL', onChange: (e) => setF((o) => ({ ...o, env: e.target.value.toUpperCase() })) }),
        h('div', { className: 'fx-hint' }, `用的时候是 $${f.env || '变量名'}_HOST、_USER、_PASSWORD 这样`),
        h('label', { className: 'fx-field' }, h('span', null, '类型'),
          h('select', { value: f.kind, onChange: set('kind') }, ...VT_KINDS.map(([v, t]) => h('option', { key: v, value: v }, t)))),
        field('地址', 'host', { placeholder: 'IP、域名或主机名，不带端口和用户名' }),
        h('div', { className: 'fx-row2' },
          field('端口', 'port', { placeholder: String(kind?.[2] ?? ''), inputMode: 'numeric' }),
          field('用户名', 'user', { autoComplete: 'off' })),
        field('库名', 'database', { placeholder: '可不填' }),
        h('label', { className: 'fx-field' }, h('span', null, '密码'),
          h('input', { type: 'password', value: f.password, onChange: set('password'), autoComplete: 'new-password', disabled: f.clearSecret,
            placeholder: init?.hasSecret ? '已保存，留空则不改' : '可不填' })),
        init?.hasSecret ? h('label', { className: 'fx-hint', style: { marginTop: 0 } },
          h('input', { type: 'checkbox', checked: f.clearSecret, onChange: set('clearSecret') }), ' 清除已保存的密码') : null,
        field('备注', 'note', { placeholder: '可不填' }),
        h('div', { className: 'fx-hint' }, '密码只存进本机钥匙串，页面和大模型都看不到明文'),
        msg ? h('div', { className: 'fx-msg' }, msg) : null,
        h('div', { className: 'fx-actions' },
          h('button', { type: 'button', className: 'fx-primary', disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', onClick: () => onDone(null) }, '取消')))
    }
    function VaultPanel() {
      const h = React.createElement
      const open = useVaultOpen()
      const rect = useSidebarRect(open)
      const [list, setList] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [cur, setCur] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [copied, setCopied] = React.useState(null)
      const load = React.useCallback(async () => { try { setList(await vapi('entries')); setErr(null) } catch (e) { setErr(e.message) } }, [])
      React.useEffect(() => { if (open) load() }, [open])
      if (!open || !rect) return null
      const del = async (c) => {
        if (!window.confirm(`删除「${c.name}」？钥匙串里的密码也会一起删掉`)) return
        try { await vapi('entries/' + encodeURIComponent(c.id), { method: 'DELETE' }); setCur(null); load() } catch (e) { setErr(e.message) }
      }
      const copy = (c) => {
        navigator.clipboard?.writeText(`dsh-vault run ${c.env} -- <命令>`).then(() => { setCopied(c.id); setTimeout(() => setCopied(null), 1500) }, () => {})
      }
      const kindName = (k) => VT_KINDS.find((x) => x[0] === k)?.[1] ?? k
      const addr = (c) => [c.user, c.host && (c.host + (c.port ? ':' + c.port : ''))].filter(Boolean).join(' @ ') || '未填地址'
      const vars = (c) => [['HOST', c.host], ['PORT', c.port], ['USER', c.user], ['DATABASE', c.database], ['PASSWORD', c.hasSecret ? '*' : '']]
        .filter((x) => x[1]).map((x) => `$${c.env}_${x[0]}`).join('\n')
      const note = (k, t) => h('div', { key: k, className: 'dk-sub', style: { padding: '8px 10px', whiteSpace: 'normal' } }, t)
      const rows = err ? [note('e', err)] : !list ? [note('l', '加载中…')] : !list.length ? [note('0', '还没有条目。点右上角 ＋ 新建。')]
        : list.map((c) => h('div', { key: c.id, className: 'dk-conn', 'data-cur': cur === c.id ? '' : undefined },
          h('button', { type: 'button', className: 'fx-row', onClick: () => setCur(cur === c.id ? null : c.id) },
            h('span', { className: 'dk-caret' }, cur === c.id ? '▾' : '▸'),
            h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, c.name),
            h('span', { className: 'dk-env' }, kindName(c.kind))),
          h('div', { className: 'dk-sub' }, `$${c.env} · ${addr(c)}${c.hasSecret ? ' · 已存密码' : ''}`),
          cur === c.id ? h('div', { className: 'dk-tree' },
            h('pre', { className: 'dk-log' }, vars(c) || '还没填任何字段'),
            c.note ? h('div', { className: 'dk-sub', style: { whiteSpace: 'normal' } }, c.note) : null,
            h('div', { className: 'dk-btns' },
              h('button', { type: 'button', onClick: () => setForm(c) }, '修改'),
              h('button', { type: 'button', title: '复制给大模型用的命令', onClick: () => copy(c) }, copied === c.id ? '已复制' : '复制用法'),
              h('button', { type: 'button', onClick: () => del(c) }, '删除'))) : null))
      const head = (title, ...btns) => h('div', { className: 'fx-head' }, h('span', { style: { flex: '1 1 auto', fontWeight: 600 } }, title), ...btns)
      const main = h('aside', { key: 'main', className: 'fx-files fx-docker', style: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, 'aria-label': '环境变量' },
        head('环境变量',
          h('button', { key: 'a', type: 'button', title: '新建', onClick: () => setForm({}) }, '＋'),
          h('button', { key: 'r', type: 'button', title: '刷新', onClick: load }, '⟳'),
          h('button', { key: 'x', type: 'button', title: '关闭，回到对话列表', onClick: () => setVaultOpen(false) }, '✕')),
        h('div', { className: 'fx-body' }, ...rows))
      if (!form) return main
      return [main, h('div', { key: 'modal', className: 'dk-mask', onMouseDown: (e) => { if (e.target === e.currentTarget) setForm(null) } }, h('div', { className: 'fx-files fx-docker dk-modal', role: 'dialog', 'aria-label': form.id ? '修改条目' : '新建条目' },
        head(form.id ? '修改条目' : '新建条目', h('button', { key: 'x', type: 'button', title: '关闭', onClick: () => setForm(null) }, '✕')),
        h('div', { className: 'fx-body' }, h(VaultForm, { init: form.id ? form : null, onDone: (saved) => { setForm(null); if (saved) { setCur(saved.id); load() } } }))))]
    }
    // ---- 第二列「数据库」：连接 → 库 → 表，点表在大窗口看数据 / 字段 / 跑查询（后端 hub/db.mjs）----
    // 账号密码不在这里填：每条连接选一个「环境变量」里的数据库条目，密码运行时从钥匙串取
    let dbOpen = false
    function setDbOpen(v) { dbOpen = !!v; filesListeners.forEach((f) => f()) }
    function useDbOpen() {
      const [, bump] = React.useState(0)
      React.useEffect(() => { const f = () => bump((n) => n + 1); filesListeners.add(f); return () => filesListeners.delete(f) }, [])
      return dbOpen
    }
    function toggleDb() {
      const next = !dbOpen
      if (next) { dockerOpen = false; vaultOpen = false; setFilesOpen(false) }
      setDbOpen(next)
      if (next && document.querySelector('[data-sidebar-collapsed]')) layoutSvc?.toggleSidebar?.()
    }
    async function dbapi(path, { method = 'GET', body } = {}) {
      const u = new URL(panelUrl(), window.location.origin)
      const [p, q] = path.split('?')
      u.pathname += 'api/db/' + p
      if (q) u.search = '?' + q
      const r = await window.fetch(u.toString(), { method, credentials: 'include', cache: 'no-store',
        headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
      let v = null
      try { v = await r.json() } catch { /* 不是 JSON */ }
      if (!r.ok || (v && typeof v.error === 'string')) throw new Error(v?.error || `HTTP ${r.status}`)
      return v
    }
    const DB_NOT = new Set(['ssh', 'http', 'other'])
    const DB_BLANK = { name: '', vaultEnv: '', via: 'local', sshHost: '', sshPort: '', sshUser: '', writable: false, note: '' }
    function DbForm({ init, onDone }) {
      const h = React.createElement
      const [f, setF] = React.useState(() => ({ ...DB_BLANK, ...(init ?? {}) }))
      const [entries, setEntries] = React.useState(null)
      const [msg, setMsg] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      React.useEffect(() => { vapi('entries').then((l) => setEntries(l.filter((x) => !DB_NOT.has(x.kind))), (e) => setMsg({ text: e.message })) }, [])
      const set = (k) => (e) => { const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value; setF((o) => ({ ...o, [k]: v })) }
      const field = (label, k, props = {}) => h('label', { className: 'fx-field' }, h('span', null, label), h('input', { value: f[k], onChange: set(k), ...props }))
      const pick = (env) => setF((o) => ({ ...o, vaultEnv: env, name: o.name || entries?.find((x) => x.env === env)?.name || '' }))
      const run = async (test) => {
        setBusy(true); setMsg(null)
        try {
          if (test) { const r = await dbapi('test', { method: 'POST', body: { ...f, name: f.name || '测试' } }); setMsg({ ok: true, text: `连接成功，能看到 ${r.databases} 个库` }) }
          else onDone(await dbapi('connections', { method: 'PUT', body: f }))
        } catch (e) { setMsg({ text: e.message }) } finally { setBusy(false) }
      }
      const kindName = (k) => VT_KINDS.find((x) => x[0] === k)?.[1] ?? k
      return h('div', { className: 'fx-form' },
        h('label', { className: 'fx-field' }, h('span', null, '账号条目（来自「环境变量」）'),
          h('select', { value: f.vaultEnv, onChange: (e) => pick(e.target.value) },
            h('option', { value: '' }, entries ? (entries.length ? '请选择' : '还没有数据库条目，先去「环境变量」新建') : '加载中…'),
            ...(entries ?? []).map((x) => h('option', { key: x.id, value: x.env }, `${x.name}（${kindName(x.kind)} · $${x.env}）`)))),
        field('名称', 'name', { placeholder: '如 星舟 MySQL' }),
        h('label', { className: 'fx-field' }, h('span', null, '连接方式'),
          h('select', { value: f.via, onChange: set('via') }, h('option', { value: 'local' }, '本机直连'), h('option', { value: 'ssh' }, '经 SSH 隧道'))),
        f.via === 'ssh' ? field('SSH 地址', 'sshHost', { placeholder: 'IP、域名，或 ~/.ssh/config 里的 Host 名' }) : null,
        f.via === 'ssh' ? h('div', { className: 'fx-row2' },
          field('SSH 端口', 'sshPort', { placeholder: '22', inputMode: 'numeric' }),
          field('SSH 用户名', 'sshUser', { placeholder: '可不填', autoComplete: 'off' })) : null,
        f.via === 'ssh' ? h('div', { className: 'fx-hint' }, '数据库地址按条目里填的，从 SSH 那台机器上看过去；用系统 ssh 和密钥') : null,
        h('label', { className: 'fx-hint', style: { marginTop: 0, opacity: .8 } },
          h('input', { type: 'checkbox', checked: f.writable, onChange: set('writable') }), ' 允许写入（默认只读：只放行 SELECT / SHOW / DESC / EXPLAIN）'),
        field('备注', 'note', { placeholder: '可不填' }),
        msg ? h('div', { className: 'fx-msg', 'data-ok': msg.ok ? '' : undefined }, msg.text) : null,
        h('div', { className: 'fx-actions' },
          h('button', { type: 'button', className: 'fx-primary', disabled: busy, onClick: () => run(false) }, busy ? '处理中…' : '保存'),
          h('button', { type: 'button', disabled: busy || !f.vaultEnv, onClick: () => run(true) }, '测试连接'),
          h('button', { type: 'button', onClick: () => onDone(null) }, '取消')))
    }
    function DbGrid({ res }) {
      const h = React.createElement
      if (!res) return null
      const show = (v) => v == null ? h('span', { className: 'db-null' }, 'NULL') : typeof v === 'object' ? JSON.stringify(v) : String(v)
      return h('div', { className: 'db-res' },
        h('div', { className: 'dk-sub' }, `${res.rows.length} 行${res.note ? ' · ' + res.note : ''}`),
        h('div', { className: 'db-grid' }, h('table', null,
          h('thead', null, h('tr', null, h('th', null, '#'), ...res.columns.map((c, i) => h('th', { key: i }, String(c))))),
          h('tbody', null, ...res.rows.map((r, i) => h('tr', { key: i }, h('td', { className: 'db-n' }, i + 1), ...r.map((v, j) => h('td', { key: j, title: v == null ? '' : String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 500) }, show(v)))))))))
    }
    // 大窗口：一张表的 数据 / 字段，或在某个库上跑查询（⌘/Ctrl + Enter 执行）
    function DbView({ view, onClose }) {
      const h = React.createElement
      const { c, db, table } = view
      const [tab, setTab] = React.useState(table ? 'rows' : 'query')
      const [res, setRes] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [sql, setSql] = React.useState('')
      const base = 'connections/' + encodeURIComponent(c.id) + '/'
      const fetchTab = async (t) => {
        setRes((o) => ({ ...o, [t]: { loading: true } }))
        try { const v = await dbapi(`${base}${t}?db=${encodeURIComponent(db)}&table=${encodeURIComponent(table)}`); setRes((o) => ({ ...o, [t]: { v } })) }
        catch (e) { setRes((o) => ({ ...o, [t]: { err: e.message } })) }
      }
      React.useEffect(() => { if (tab !== 'query' && table && !res[tab]) fetchTab(tab) }, [tab])
      const runSql = async () => {
        if (!sql.trim() || busy) return
        setBusy(true); setRes((o) => ({ ...o, query: { loading: true } }))
        try { const v = await dbapi(base + 'query', { method: 'POST', body: { db, sql } }); setRes((o) => ({ ...o, query: { v } })) }
        catch (e) { setRes((o) => ({ ...o, query: { err: e.message } })) } finally { setBusy(false) }
      }
      const r = res[tab]
      const sub = (t) => h('div', { className: 'dk-sub', style: { whiteSpace: 'normal' } }, t)
      const body = !r ? (tab === 'query' ? sub(c.writable ? '这条连接允许写入，执行前请看清语句' : '只读连接：只放行 SELECT / SHOW / DESC / EXPLAIN / WITH') : null)
        : r.loading ? sub('加载中…') : r.err ? h('div', { className: 'fx-msg' }, r.err) : h(DbGrid, { res: r.v })
      const TABS = [['rows', '数据（前 100 行）'], ['columns', '字段'], ['query', '查询']].filter((x) => table || x[0] === 'query')
      return h('div', { className: 'dk-mask', onMouseDown: (e) => { if (e.target === e.currentTarget) onClose() } },
        h('div', { className: 'fx-files fx-docker dk-modal db-modal', role: 'dialog', 'aria-label': table || db },
          h('div', { className: 'fx-head' },
            h('span', { className: 'fx-title' }, [c.name, db, table].filter(Boolean).join(' · ')),
            h('span', { className: 'dk-env' }, c.writable ? '可写' : '只读'),
            tab !== 'query' && table ? h('button', { type: 'button', title: '刷新', onClick: () => fetchTab(tab) }, '⟳') : null,
            h('button', { type: 'button', title: '关闭', onClick: onClose }, '✕')),
          h('div', { className: 'dk-btns db-tabs' }, ...TABS.map(([k, t]) =>
            h('button', { key: k, type: 'button', 'data-on': tab === k ? '' : undefined, onClick: () => setTab(k) }, t))),
          tab === 'query' ? h('div', { className: 'db-q' },
            h('textarea', { value: sql, spellCheck: false, autoFocus: true, onChange: (e) => setSql(e.target.value),
              placeholder: 'SQL 语句；Redis 写命令（如 HGETALL key）',
              onKeyDown: (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); runSql() } } }),
            h('div', { className: 'fx-actions' },
              h('button', { type: 'button', className: 'fx-primary', disabled: busy || !sql.trim(), onClick: runSql }, busy ? '执行中…' : '执行'))) : null,
          h('div', { className: 'fx-body db-body' }, body)))
    }
    function DbPanel() {
      const h = React.createElement
      const open = useDbOpen()
      const rect = useSidebarRect(open)
      const [list, setList] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [view, setView] = React.useState(null)
      const [cur, setCur] = React.useState(null)
      const [curDb, setCurDb] = React.useState(null)
      // 'c:<连接>' → 库列表，'t:<连接>|<库>' → 表列表；值为 { loading } / { err } / { list }
      const [kids, setKids] = React.useState({})
      const [kw, setKw] = React.useState('')
      const load = React.useCallback(async () => { try { setList(await dbapi('connections')); setErr(null) } catch (e) { setErr(e.message) } }, [])
      React.useEffect(() => { if (open) load() }, [open])
      if (!open || !rect) return null
      const fetchKids = async (key, path) => {
        setKids((o) => ({ ...o, [key]: { loading: true } }))
        try { const l = await dbapi(path); setKids((o) => ({ ...o, [key]: { list: l } })) } catch (e) { setKids((o) => ({ ...o, [key]: { err: e.message } })) }
      }
      const base = (c) => 'connections/' + encodeURIComponent(c.id)
      const openConn = (c) => {
        if (cur === c.id) { setCur(null); return }
        setCur(c.id); setCurDb(null); setKw('')
        if (!kids['c:' + c.id]?.list) fetchKids('c:' + c.id, base(c) + '/databases')
      }
      const openDbNode = (c, d) => {
        if (curDb === d) { setCurDb(null); return }
        setCurDb(d); setKw('')
        const k = 't:' + c.id + '|' + d
        if (!kids[k]?.list) fetchKids(k, base(c) + '/tables?db=' + encodeURIComponent(d))
      }
      const del = async (c) => {
        if (!window.confirm(`删除连接「${c.name}」？「环境变量」里的账号条目不受影响`)) return
        try { await dbapi(base(c), { method: 'DELETE' }); setCur(null); load() } catch (e) { setErr(e.message) }
      }
      const note = (k, t, bad) => h('div', { key: k, className: 'dk-sub', style: { padding: '4px 8px', whiteSpace: 'normal', ...(bad ? { color: '#ff6b5f', opacity: .9 } : {}) } }, t)
      const state = (x, empty) => !x || x.loading ? note('s', '加载中…') : x.err ? note('s', x.err, true) : !x.list.length ? note('s', empty) : null
      const ICON = { view: '◫', key: '⚿' }
      const tablesOf = (c, d) => {
        const x = kids['t:' + c.id + '|' + d]
        const s0 = state(x, '这个库里没有表'); if (s0) return [s0]
        const w = kw.trim().toLowerCase()
        const shown = x.list.filter((t) => !w || String(t.name).toLowerCase().includes(w))
        return [
          x.list.length > 15 ? h('input', { key: 'kw', className: 'db-kw', value: kw, placeholder: `筛选（共 ${x.list.length} 项）`, onChange: (e) => setKw(e.target.value) }) : null,
          ...shown.slice(0, 500).map((t) => h('button', { key: t.name, type: 'button', className: 'fx-row', title: t.name, onClick: () => setView({ c, db: d, table: t.name }) },
            h('span', { className: 'fx-icon' }, ICON[t.type] ?? '▦'), h('span', { className: 'fx-name' }, t.name))),
          shown.length > 500 ? note('more', `还有 ${shown.length - 500} 项没列出，用筛选找`) : null]
      }
      const dbsOf = (c) => {
        const x = kids['c:' + c.id]
        const s0 = state(x, '没有能看的库'); if (s0) return [s0]
        return x.list.map((d) => h('div', { key: d },
          h('div', { className: 'db-dbrow' },
            h('button', { type: 'button', className: 'fx-row', onClick: () => openDbNode(c, d) },
              h('span', { className: 'dk-caret' }, curDb === d ? '▾' : '▸'), h('span', { className: 'fx-name' }, d)),
            h('button', { type: 'button', className: 'db-qbtn', title: '在这个库上跑查询', onClick: () => setView({ c, db: d, table: '' }) }, '查询')),
          curDb === d ? h('div', { className: 'dk-tree' }, ...tablesOf(c, d)) : null))
      }
      const rows = err ? [note('e', err, true)] : !list ? [note('l', '加载中…')] : !list.length ? [note('0', '还没有连接。先在「环境变量」里建好数据库账号，再点右上角 ＋。')]
        : list.map((c) => h('div', { key: c.id, className: 'dk-conn', 'data-cur': cur === c.id ? '' : undefined },
          h('button', { type: 'button', className: 'fx-row', onClick: () => openConn(c) },
            h('span', { className: 'dk-caret' }, cur === c.id ? '▾' : '▸'),
            h('span', { className: 'fx-name', style: { flex: '1 1 auto' } }, c.name),
            h('span', { className: 'dk-env' }, c.writable ? '可写' : '只读')),
          h('div', { className: 'dk-sub' }, `$${c.vaultEnv}${c.via === 'ssh' ? ' · 经 SSH ' + c.sshHost : ' · 本机直连'}`),
          cur === c.id ? h('div', { className: 'dk-tree' },
            h('div', { className: 'dk-btns' },
              h('button', { type: 'button', onClick: () => { setCurDb(null); fetchKids('c:' + c.id, base(c) + '/databases') } }, '刷新'),
              h('button', { type: 'button', onClick: () => setForm(c) }, '修改'),
              h('button', { type: 'button', onClick: () => del(c) }, '删除')),
            ...dbsOf(c)) : null))
      const head = (title, ...btns) => h('div', { className: 'fx-head' }, h('span', { style: { flex: '1 1 auto', fontWeight: 600 } }, title), ...btns)
      const out = [h('aside', { key: 'main', className: 'fx-files fx-docker', style: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, 'aria-label': '数据库' },
        head('数据库',
          h('button', { key: 'a', type: 'button', title: '新建连接', onClick: () => setForm({}) }, '＋'),
          h('button', { key: 'r', type: 'button', title: '刷新', onClick: () => { setKids({}); setCur(null); load() } }, '⟳'),
          h('button', { key: 'x', type: 'button', title: '关闭，回到对话列表', onClick: () => setDbOpen(false) }, '✕')),
        h('div', { className: 'fx-body' }, ...rows))]
      if (form) out.push(h('div', { key: 'modal', className: 'dk-mask', onMouseDown: (e) => { if (e.target === e.currentTarget) setForm(null) } },
        h('div', { className: 'fx-files fx-docker dk-modal', role: 'dialog', 'aria-label': form.id ? '修改连接' : '新建连接' },
          head(form.id ? '修改连接' : '新建连接', h('button', { key: 'x', type: 'button', title: '关闭', onClick: () => setForm(null) }, '✕')),
          h('div', { className: 'fx-body' }, h(DbForm, { init: form.id ? form : null, onDone: (saved) => {
            setForm(null)
            if (saved) { setKids({}); setCurDb(null); setCur(null); load() }
          } })))))
      if (view) out.push(h(DbView, { key: `view|${view.c.id}|${view.db}|${view.table}`, view, onClose: () => setView(null) }))
      return out
    }
    const RAIL_ICONS = {
      spark: railIcon('M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'M19 17v4M17 19h4'),
      folder: railIcon('M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'),
      list: railIcon('M9 6h11M9 12h11M9 18h11', 'M4 6h.01M4 12h.01M4 18h.01'),
      terminal: railIcon('M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M7 9l3 3-3 3M13 15h4'),
      database: railIcon('M4 5c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z', 'M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5', 'M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3'),
      docker: railIcon('M5 9h3v3H5zM8 9h3v3H8zM11 9h3v3h-3zM8 6h3v3H8z', 'M2 12h17c1 0 2-.5 2.5-1.5M2 12c0 4.5 3.5 7 8.5 7s9-3 10-7.5'),
      remote: railIcon('M20 12V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8', 'M8 20h5M10.5 16v4', 'M19 14l-2 3.5h3L18 21'),
      plus: railIcon('M12 5v14M5 12h14'),
    }
    // 先只放图标，功能以后再定：给某一项补上 onClick 就能用
    const RAIL_TOOLS = [
      // 最上面这个：收起 / 展开第二列（DSH 左侧栏），收起时整列收没
      { id: 'ai', label: '收起 / 展开侧栏', icon: RAIL_ICONS.spark, toggle: true, onClick: () => layoutSvc?.toggleSidebar?.() },
      { id: 'files', label: '项目文件', icon: RAIL_ICONS.folder, toggle: true, onClick: toggleFiles, isActive: () => filesOpen },
      { id: 'vault', label: '环境变量', icon: RAIL_ICONS.list, toggle: true, onClick: toggleVault, isActive: () => vaultOpen },
      { id: 'terminal', label: '终端', icon: RAIL_ICONS.terminal },
      { id: 'database', label: '数据库', icon: RAIL_ICONS.database, toggle: true, onClick: toggleDb, isActive: () => dbOpen },
      { id: 'docker', label: '容器', icon: RAIL_ICONS.docker, toggle: true, onClick: toggleDocker, isActive: () => dockerOpen },
      { id: 'remote', label: '远程桌面', icon: RAIL_ICONS.remote },
    ]
    const railListeners = new Set()
    const railTools = [...RAIL_TOOLS]
    window.__fuxingRail = {
      add(tool) { if (!tool?.id || railTools.some((t) => t.id === tool.id)) return; railTools.push(tool); railListeners.forEach((f) => f()) },
      remove(id) { const i = railTools.findIndex((t) => t.id === id); if (i >= 0) { railTools.splice(i, 1); railListeners.forEach((f) => f()) } },
      list: () => railTools.slice(),
    }
    function mountRailCss() {
      if (document.getElementById(RAIL_CSS_ID)) return () => {}
      const tag = document.createElement('style')
      tag.id = RAIL_CSS_ID
      tag.textContent = `
        [data-fuxing-rail-on] [class$="_frame"][class*="pI_"] { margin-left: ${RAIL_W}px; width: calc(100% - ${RAIL_W}px); }
        .fuxing-rail { position: fixed; left: 0; top: 0; bottom: 0; width: ${RAIL_W}px; z-index: 30; pointer-events: auto;
          display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 14px 0 12px; box-sizing: border-box;
          background: var(--dsw-specific-sidebar-fill, #f7f7f8); border-right: .5px solid rgba(127,127,127,.22);
          font-family: system-ui, sans-serif; -webkit-app-region: no-drag; }
        .fuxing-rail button { width: 36px; height: 36px; border: 0; border-radius: 10px; background: transparent; cursor: pointer;
          color: inherit; font-size: 15px; display: flex; align-items: center; justify-content: center; opacity: .75; }
        .fuxing-rail button:hover { background: rgba(127,127,127,.14); opacity: 1; }
        .fuxing-rail button[data-active] { background: rgba(127,127,127,.2); opacity: 1; }
        .fuxing-rail .sep { width: 22px; height: 1px; background: rgba(127,127,127,.25); margin: 4px 0; }
        .fuxing-rail .grow { flex: 1 1 auto; }
        .fx-files { position: fixed; z-index: 25; display: flex; flex-direction: column; box-sizing: border-box; overflow: hidden;
          background: var(--dsw-specific-sidebar-fill, #f7f7f8); border-right: .5px solid rgba(127,127,127,.22);
          font: 13px/1.4 system-ui, sans-serif; color: inherit; -webkit-app-region: no-drag; }
        .fx-files .fx-head { display: flex; align-items: center; gap: 4px; padding: 12px 10px 8px 14px; flex: 0 0 auto; }
        .fx-files .fx-title { flex: 1 1 auto; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .fx-files .fx-head button { border: 0; background: transparent; color: inherit; cursor: pointer; border-radius: 6px;
          width: 26px; height: 26px; opacity: .7; }
        .fx-files .fx-head button:hover { background: rgba(127,127,127,.14); opacity: 1; }
        .fx-files .fx-body { flex: 1 1 auto; overflow: auto; padding: 0 6px 12px; }
        .fx-files .fx-row { display: flex; align-items: center; gap: 4px; width: 100%; border: 0; background: transparent;
          color: inherit; font: inherit; text-align: left; cursor: pointer; border-radius: 6px; height: 26px; padding-right: 8px; }
        .fx-files .fx-row:hover { background: rgba(127,127,127,.14); }
        .fx-files .fx-caret { width: 12px; flex: 0 0 12px; opacity: .6; font-size: 11px; }
        .fx-files .fx-icon { flex: 0 0 auto; font-size: 13px; }
        .fx-files .fx-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .fx-files .fx-note { opacity: .55; padding-top: 4px; padding-bottom: 4px; }
        .fx-docker .dk-conn, .fx-docker .dk-ct { padding: 6px 8px; margin: 2px 0 6px; border-radius: 8px; background: rgba(127,127,127,.06); }
        .fx-docker .dk-conn .fx-row { padding: 2px 0; }
        .fx-docker .dk-conn[data-bad] .dk-sub { color: #ff6b5f; opacity: .9; }
        .fx-docker .dk-dot { width: 9px; height: 9px; border-radius: 50%; flex: 0 0 9px; margin-right: 4px; }
        .fx-docker .dk-env { margin-left: auto; font-size: 11px; padding: 0 6px; border-radius: 8px; background: rgba(127,127,127,.18); flex: 0 0 auto; }
        .fx-docker .dk-sub { font-size: 11.5px; opacity: .6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px; }
        .fx-docker .dk-ct-top { display: flex; align-items: center; gap: 6px; }
        .fx-docker .dk-st { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 8px; background: #8e8e93; }
        .fx-docker .dk-ct[data-state="running"] .dk-st { background: #30d158; }
        .fx-docker .dk-ct[data-state="restarting"] .dk-st, .fx-docker .dk-ct[data-state="paused"] .dk-st { background: #ffd60a; }
        .fx-docker .dk-ct[data-state="dead"] .dk-st { background: #ff5f57; }
        .fx-docker .dk-btns { display: flex; gap: 4px; margin-top: 5px; flex-wrap: wrap; }
        .fx-docker .dk-btns button, .fx-docker .fx-actions button { border: 1px solid rgba(127,127,127,.3); background: transparent; color: inherit;
          cursor: pointer; border-radius: 6px; padding: 2px 8px; font-size: 12px; }
        .fx-docker .dk-btns button:hover, .fx-docker .fx-actions button:hover { background: rgba(127,127,127,.14); }
        .fx-docker button:disabled { opacity: .45; cursor: default; }
        .fx-docker .dk-log { margin: 0; padding: 6px 8px; font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-all; user-select: text; }
        .fx-docker .fx-form { display: flex; flex-direction: column; gap: 8px; padding: 4px 8px; }
        .fx-docker .fx-field { display: flex; flex-direction: column; gap: 3px; font-size: 12px; }
        .fx-docker .fx-field > span { opacity: .65; }
        .fx-docker .fx-field input, .fx-docker .fx-field select, .fx-docker .fx-field textarea { box-sizing: border-box; width: 100%; padding: 5px 7px; border-radius: 6px;
          border: 1px solid rgba(127,127,127,.3); background: rgba(127,127,127,.08); color: inherit; font: inherit; }
        .fx-docker .fx-colors { display: flex; gap: 6px; }
        .fx-docker .fx-colors button { width: 16px; height: 16px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
        .fx-docker .fx-colors button[data-on] { border-color: currentColor; }
        .fx-docker .fx-msg { font-size: 12px; color: #ff6b5f; white-space: pre-wrap; }
        .fx-docker .fx-row2 { display: grid; grid-template-columns: 1fr 1.4fr; gap: 10px; }
        .fx-docker .fx-hint { font-size: 11px; opacity: .5; margin-top: -4px; }
        .fx-docker .fx-msg[data-ok] { color: #30d158; }
        .fx-docker .fx-actions { display: flex; gap: 6px; }
        .fx-docker .fx-actions .fx-primary { background: #0a84ff; border-color: #0a84ff; color: #fff; }
        .fx-docker .dk-conn[data-cur] { background: rgba(10,132,255,.13); border-radius: 6px; }
        .fx-docker .dk-caret { width: 12px; flex: 0 0 12px; font-size: 10px; opacity: .55; }
        .fx-docker .dk-tree { margin: 6px 0 2px 4px; padding-left: 8px; border-left: 1px solid rgba(127,127,127,.25); }
        .fx-docker .dk-tree .dk-ct { margin: 4px 0; background: rgba(127,127,127,.07); }
        .fx-docker .dk-btns button[data-on] { background: rgba(10,132,255,.22); }
        .fx-docker .dk-logbox { margin-top: 6px; }
        .fx-docker .dk-logbox .dk-log { max-height: 280px; overflow: auto; border-radius: 6px; background: rgba(0,0,0,.28); }
        .dk-mask { position: fixed; inset: 0; z-index: 2147482000; background: rgba(0,0,0,.38); display: flex; align-items: center; justify-content: center; }
        .fx-files.dk-modal { position: relative; z-index: auto; width: 440px; max-width: calc(100vw - 40px); max-height: 86vh; border-radius: 12px; border: .5px solid rgba(127,127,127,.3);
          box-shadow: 0 12px 40px rgba(0,0,0,.35); }
        .fx-files.dk-modal .fx-body { overflow: auto; padding-bottom: 12px; }
        .fx-files.dk-modal.db-modal { width: min(1100px, calc(100vw - 40px)); height: 80vh; display: flex; flex-direction: column; }
        .db-modal .db-tabs { padding: 4px 12px; display: flex; gap: 6px; }
        .db-modal .db-body { flex: 1 1 auto; min-height: 0; }
        .db-modal .db-q { padding: 4px 12px; }
        .db-modal .db-q textarea { width: 100%; box-sizing: border-box; min-height: 96px; resize: vertical; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
          background: rgba(127,127,127,.08); color: inherit; border: .5px solid rgba(127,127,127,.35); border-radius: 6px; padding: 6px 8px; }
        .db-grid { overflow: auto; max-width: 100%; }
        .db-grid table { border-collapse: collapse; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
        .db-grid th, .db-grid td { border: .5px solid rgba(127,127,127,.25); padding: 3px 8px; text-align: left; white-space: nowrap; max-width: 360px; overflow: hidden; text-overflow: ellipsis; }
        .db-grid th { position: sticky; top: 0; background: rgba(127,127,127,.18); backdrop-filter: blur(6px); font-weight: 600; }
        .db-grid .db-n { opacity: .45; text-align: right; }
        .db-grid .db-null { opacity: .4; font-style: italic; }
        .fx-docker .db-dbrow { display: flex; align-items: center; gap: 4px; }
        .fx-docker .db-dbrow .fx-row { flex: 1 1 auto; min-width: 0; }
        .fx-docker .db-qbtn { flex: 0 0 auto; font-size: 11px; padding: 1px 6px; opacity: .7; }
        .fx-docker .db-kw { width: 100%; box-sizing: border-box; margin: 2px 0 4px; padding: 3px 6px; font-size: 12px; }
      `
      document.head.appendChild(tag)
      document.documentElement.setAttribute('data-fuxing-rail-on', '')
      return () => { tag.remove(); document.documentElement.removeAttribute('data-fuxing-rail-on') }
    }
    function Rail() {
      const [, bump] = React.useState(0)
      const [active, setActive] = React.useState(null)
      useFilesOpen() // 文件树开关变化时让工具栏重画高亮
      React.useEffect(() => { const f = () => bump((n) => n + 1); railListeners.add(f); return () => railListeners.delete(f) }, [])
      const btn = (t) => React.createElement('button', {
        key: t.id, type: 'button', title: t.label, 'aria-label': t.label,
        'data-active': (t.isActive ? t.isActive() : active === t.id) ? '' : undefined,
        onClick: () => { if (!t.toggle) setActive(t.id); try { t.onClick?.() } catch (e) { console.warn('[fuxing-rail]', t.id, e) } },
      }, typeof t.icon === 'function' ? React.createElement(t.icon) : (t.icon ?? t.label.slice(0, 1)))
      return React.createElement('nav', { className: 'fuxing-rail', 'aria-label': '工具' },
        ...railTools.map(btn),
        railTools.length ? React.createElement('div', { className: 'sep', key: 'sep' }) : null,
        React.createElement('button', { key: 'add', type: 'button', title: '这里以后放工具', 'aria-label': '添加工具' }, React.createElement(RAIL_ICONS.plus)),
        React.createElement('div', { className: 'grow', key: 'grow' }))
    }

    const inject = ['slots']
    async function apply(ctx) {
      ctx.effect(() => mountRailCss())
      ctx.effect(() => mountSidebarFullCollapse())
      // 右侧页签悬停出「靠左/靠右」小菜单；插件卸载时一起拆掉
      ctx.effect(() => startTabMenu())
      // 左上角按钮用 DSH 自带的切换侧栏（DSH 自己的插件也这么调）
      ctx.inject(['layout'], (c) => { layoutSvc = c.layout; c.effect(() => () => { layoutSvc = null }) })
      ctx.effect(() => ctx.slots.inject('shell.overlay', function* () {
        yield ctx.slots.register({ name: 'shell.overlay', id: 'fuxing-rail', order: 0, label: () => '工具列' }, Rail)
        yield ctx.slots.register({ name: 'shell.overlay', id: 'fuxing-files', order: 1, label: () => '项目文件' }, FilesPanel)
        yield ctx.slots.register({ name: 'shell.overlay', id: 'fuxing-docker', order: 2, label: () => '容器' }, DockerPanel)
        yield ctx.slots.register({ name: 'shell.overlay', id: 'fuxing-vault', order: 3, label: () => '环境变量' }, VaultPanel)
        yield ctx.slots.register({ name: 'shell.overlay', id: 'fuxing-db', order: 4, label: () => '数据库' }, DbPanel)
      }))
      // 列目录接口挂在根上下文的 remote 上（DSH 自带文件树也这么拿）
      // 没声明就直接读 ctx.remote 会让整个插件激活失败，所以按需注入（没有这个服务时文件树只显示提示）
      ctx.inject(['remote', 'remote.workspaceFiles'], (c) => { remoteSvc = c.remote; c.effect(() => () => { remoteSvc = null }) })
      ctx.inject(['webTerminals'], (c) => { terminals = c.webTerminals; c.effect(() => () => { terminals = null }) })
      // 先问 hub 前缀和启动脚本目录，再配终端：拿不到目录就不自动开终端
      try {
        const r = await window.fetch('/fuxing-group-config', { credentials: 'include', cache: 'no-store' })
        if (r?.ok) {
          const s = await r.json()
          if (s.ok && /^\/(?!\/)[a-zA-Z0-9_/-]+$/.test(s.prefix)) PANEL_PATH = s.prefix.replace(/\/$/, '') + '/'
          if (s.ok && typeof s.bin === 'string' && s.bin) setBinDir(s.bin)
        }
      } catch { /* 用默认前缀 */ }
      // sidebarRight 可选：没有右侧栏时项目群照常显示
      ctx.inject(['sidebarRight'], (c) => {
        sidebar = c.sidebarRight
        // 切到哪个对话，就给它配好终端
        ensureTerminalsSafe()
        const off = sidebar.mounted?.subscribe?.(ensureTerminalsSafe)
        c.effect(() => () => { if (typeof off === 'function') off(); sidebar = null })
      })
      // 前缀定下来后再连 hub 的转发通道；页面开着就一直连着
      ctx.effect(() => startRelay())
      // 进对话默认显示「项目群」：DSH 没有记录时会退回「对话」页。每个对话在本次页面里只切一次，
      // 之后你手动切到「对话」就不再干预；刷新页面后又会默认回到项目群。空白对话没有 tab 栏，等出现了再切
      ctx.effect(() => {
        const done = new Set()
        const t = setInterval(() => {
          try {
            const sid = currentSessionId()
            if (!sid || done.has(sid)) return
            const bar = document.querySelector('[data-conversation-tabs]')
            const btn = bar && [...bar.querySelectorAll('[role="tab"]')].find((b) => b.textContent.trim() === '项目群')
            if (!btn) return
            done.add(sid)
            if (btn.getAttribute('aria-selected') !== 'true') btn.click()
          } catch (e) { console.warn('[fuxing-group] 默认切到项目群失败', e) }
        }, 300)
        return () => clearInterval(t)
      })
      ctx.inject(['sessions'], (c) => { sessionsSvc = c.sessions; c.effect(() => () => { sessionsSvc = null }) })
      ctx.inject(['workspaces'], (c) => {
        workspacesSvc = c.workspaces
        closeArchived()
        const off = workspacesSvc.list?.subscribe?.(closeArchived)
        c.effect(() => () => { if (typeof off === 'function') off(); workspacesSvc = null })
      })
      ctx.effect(() => ctx.slots.inject('conversation.view', function* () {
        yield ctx.slots.register({ name: 'conversation.view', id: 'fuxing-group', order: 20, label: () => '项目群' }, GroupView)
      }))
    }
    return { apply, inject }
  },
})
