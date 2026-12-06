/**
 * Client half of the opencode-go refresh panel.
 *
 * Registers one Settings section (`settings.section`) with a five-tab card
 * under Settings > Catalog refresh:
 *
 *   1. Log      — the rolling refresh log, last result, and the three
 *                 subscription windows underneath it;
 *   2. NVIDIA   — one-button probe, with the measured decode rate beside
 *                 the latency of each model;
 *   3. Hybrid   — the model combos: one planner for the conversation, one
 *                 executor for delegated subagents, an optional reviewer;
 *   4. Refresh  — the auto-refresh schedule, the sidebar entry switch, and a
 *                 compact session-header block;
 *   5. Usage    — local usage of every watched route: route cards, today's
 *                 numbers, a bar chart, and the per-model speed table.
 *
 * All work lives in the host services `ctx.get('remote.ogrefresh')`,
 * `ctx.get('remote.nvprobe')` and `ctx.get('remote.hybpanel')`; this module
 * only renders and drives them. The card header carries one primary action
 * per tab — refresh/cancel on the log page, the probe on the NVIDIA page,
 * the new-combo toggle on the hybrid page, nothing on the others — because an
 * action belongs to the route it acts on and a schedule starts nothing.
 * Polling is 300ms while a refresh runs and 3s when idle (6s once the
 * window is hidden — hidden only slows the panel-level status poll), and a
 * tab that is not on screen polls nothing, because only the active tab is
 * mounted: the card keeps its request rate proportional to what the reader
 * can actually see.
 */
window.__ModuleLoader__.load({
  id: 'opencodego-buddy',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const useRef = React.useRef

    const PANEL_ID = 'og-refresh'
    const NS = 'ogrefresh'
    const NV_NS = 'nvprobe'
    const HYB_NS = 'hybpanel'
    /** Route names the host ledger keys its rows by (see index.js). */
    const ROUTE_OG = 'opencode-go'
    const NV_ROUTE = 'nvidia'
    const HYB_ROUTE = 'hybrid'
    /**
     * The string `routeLabel` in hybrid.js writes for a route with no
     * provider/model. The summary carries labels, not fields, so the list
     * reads it to tell a configured route from an absent one.
     */
    const HYB_UNSET_LABEL = '(未设置)'
    const LOG_MAX = 400
    // Matches the host-side 60s cache; polling faster only repeats same data.
    const QUOTA_POLL_MS = 60_000
    /**
     * How a poller reacts to failures.
     *
     * A dead host must not be hammered at the idle cadence forever: each
     * consecutive failure doubles the wait, capped so the retry never drifts
     * out of the session. `POLL_FAIL_LIMIT` is where the panel-level status
     * poll stops asking altogether and says the host is unavailable — the
     * reader keeps an explicit retry, because a silent "idle" panel reads as
     * "nothing to do" rather than "the host is gone".
     */
    const POLL_FAIL_LIMIT = 5
    const POLL_FAIL_MAX_MS = 60_000
    const pollDelay = (baseMs, fails) => (fails > 0
      ? Math.min(baseMs * 2 ** (fails - 1), POLL_FAIL_MAX_MS)
      : baseMs)

    const DEFAULT_SCHEDULE = { enabled: false, mode: 'daily', weekdays: [1], time: '09:00', intervalMin: 60 }

    const ZH = {
      locale: 'zh-CN',
      title: '模型目录刷新',
      tabsLabel: '页面切换',
      tabRefresh: '刷新',
      tabLog: '日志',
      subtitle: '保持 OpenCode Go 模型目录新鲜、可用',
      statusReady: '目录已就绪',
      statusIdle: '待命',
      statusWorking: '正在刷新目录',
      statusFailed: '刷新需要处理',
      // Said when the status poll has given up on an unreachable host; the
      // two lines are the same fact at two lengths (header line / notice).
      hostUnavailable: '宿主服务不可用：已停止轮询。完全退出并重启 DSH，或点「重试」再试一次。',
      hostDown: '宿主不可用',
      retryPoll: '重试',
      scheduleHint: '选择适合你的更新频率',
      logEmptyTitle: '等待第一次刷新',
      sessionEmpty: '尚未产生会话请求',
      logCount: (n) => `${n} 条记录`,
      refreshNow: '立即刷新',
      refreshing: '刷新中…',
      refreshHint: '强制重新探活全部模型',
      probed: (done, total) => `探活进度 ${done}/${total}`,
      writing: '正在写入配置…',
      autoRefresh: '自动刷新',
      autoOn: '已开启',
      autoOff: '已关闭',
      mode: '执行方式',
      modeDaily: '每天',
      modeWeekly: '每周指定星期',
      modeInterval: '按间隔',
      weekdays: '星期（1=一 … 7=日）',
      refreshTime: '刷新时间',
      intervalMin: '间隔（分钟）',
      next: (v) => `下次：${v}`,
      soon: '即将触发',
      tomorrow: (t) => `明天 ${t}`,
      weekday: (label, t) => `周${label} ${t}`,
      dateLabel: (m, d, t) => `${m}月${d}日 ${t}`,
      cancel: '取消刷新',
      weekdayNames: ['日', '一', '二', '三', '四', '五', '六'],
      headerPending: '等待首次请求',
      statusLabel: '状态',
      sessionRunning: '运行中',
      sessionIdle: '待命',
      sessionHits: (n, at) => `命中 ${n} 次 · 最近 ${at}`,
      quotaTitle: '剩余额度显示',
      sidebarEntry: '侧栏入口',
      sidebarOn: '已显示',
      sidebarOff: '已隐藏',
      sidebarHint: '在左侧栏底部显示额度状态灯；关闭后不在侧栏显示，仍可在此查看。',
      clear: '清除',
      lastRefresh: '最近一次刷新',
      failed: (e) => `失败：${e}`,
      added: '新增 ',
      removed: '移除 ',
      none: '无',
      resultMeta: (at, count, ms) => `${at} · ${count} 个模型 · ${ms} ms`,
      rolling: '滚动',
      weekly: '每周',
      monthly: '每月',
      resetSoon: '即将重置',
      resetMin: (m) => `${m} 分钟后重置`,
      resetHour: (hh, mm) => `${hh} 小时${mm ? ` ${mm} 分` : ''}后重置`,
      resetDay: (d, hh) => `${d} 天${hh ? ` ${hh} 小时` : ''}后重置`,
      quotaTip: (label, used, left, reset) => `${label} · 已用 ${used} · 剩余 ${left} · 重置 ${reset}`,
      noData: (label) => `${label}：暂无数据`,
      noDataShort: '暂无数据',
      unknown: '未知',
      weekdaysShort: [
        { v: 1, label: '一', full: '星期一' },
        { v: 2, label: '二', full: '星期二' },
        { v: 3, label: '三', full: '星期三' },
        { v: 4, label: '四', full: '星期四' },
        { v: 5, label: '五', full: '星期五' },
        { v: 6, label: '六', full: '星期六' },
        { v: 7, label: '日', full: '星期日' },
      ],
      // ── NVIDIA tab ──────────────────────────────────────────────────────
      tabNvidia: 'NVIDIA',
      nvSubtitle: '探活 nvidia 路由的全部模型，写入可用的那些',
      nvColModel: '模型',
      nvColState: '状态',
      nvColMs: '延迟',
      nvStateOk: '可用',
      nvStateDead: '不可用',
      nvStateSlow: '异常',
      nvInCatalog: '目录中',
      nvNotInCatalog: '未写入目录',
      nvProbeNow: '一键探活',
      nvProbingShort: '探活中…',
      nvProbeHint: '探活全部模型，显示可用与延迟，并把可用的写回模型目录',
      nvListing: '正在读取模型列表…',
      nvProbing: (done, total) => `探活中 ${done}/${total}`,
      nvIdle: '点击「一键探活」开始',
      nvSummary: (ok, total, inCatalog) => `${ok}/${total} 可用 · 目录中 ${inCatalog} 个`,
      nvLastRun: (at, elapsed) => `${at} · 用时 ${elapsed}`,
      nvRouteUnavailable: '未找到 nvidia 路由，请先在 cordis.patch.yml 中配置',
      nvEmpty: '还没有探活结果',
      nvColSpeed: '测速',
      nvSpeedTip: '历史实测解码速度（token/秒）的加权均值，来自这两个路由的真实对话；没有可用样本时显示 —。',
      // ── hybrid tab ──────────────────────────────────────────────────────
      tabHybrid: '混合',
      hybSubtitle: '组合 planner（对话所用模型）、executor（subagent 委派路由）与可选的 reviewer，保存后成为可选模型 hybrid/<组合名>。',
      hybNew: '+ 新建',
      hybCollapse: '收起',
      hybNewHint: '展开或收起新建组合表单',
      hybUnavailable: '混合组合暂不可用：宿主没有应答混合面板（hybpanel）接口。通常是宿主与界面版本不一致——完全退出并重启 DSH 后恢复。',
      hybEmpty: '还没有组合',
      hybEmptyHint: '点右上角「+ 新建」创建第一个组合；一个组合就是一组可复用的模型路由。',
      hybListTitle: '组合',
      hybCount: (n) => `${n} 个组合`,
      hybActive: '当前',
      hybSetActive: '设为当前',
      hybEdit: '修改',
      hybDelete: '删除',
      hybDeleteAsk: (name) => `确认删除 ${name}？`,
      hybDeleteYes: '确认删除',
      hybDeleteNo: '取消',
      hybModePlan: '先规划后执行',
      hybModePlanReview: '规划-执行-复核',
      hybModePlanHint: '先规划后执行：planner 出计划，executor 逐步落实；规划-执行-复核：收尾前再由 reviewer 质疑一遍。',
      hybPlanner: 'planner',
      hybExecutor: 'executor',
      hybReviewer: 'reviewer',
      hybUnset: '未设置',
      hybFieldName: '组合名',
      hybFieldTitle: '标题',
      hybFieldDesc: '描述',
      hybFieldMode: '模式',
      hybFieldPlanner: 'planner（对话实际使用的模型）',
      hybFieldExecutor: 'executor（subagent 委派路由）',
      hybFieldReviewer: 'reviewer（复核路由，可选）',
      hybFieldProvider: 'provider',
      hybFieldModel: 'model',
      hybFieldEffort: 'reasoningEffort（可选）',
      hybFieldInstructions: '附加说明',
      hybSave: '保存',
      hybSaving: '保存中…',
      hybCancel: '取消',
      hybNamePlaceholder: '例如 deep-research',
      hybInstructionsPlaceholder: '写给 planner 的额外要求，可留空。',
      hybFlagInject: '注入协议到系统提示',
      hybFlagTool: '暴露 hybrid_profile 工具',
      hybFlagInjectHint: '选中的组合会把它的一段规划协议写进系统提示，对话才知道该怎么分工。',
      hybFlagToolHint: '允许在对话里列出、查看、切换组合；关掉后只能在设置页管理。',
      hybRoutesLoading: '正在读取可选路由目录…',
      hybRoutesEmpty: '宿主没有返回可选路由目录，provider 与 model 需要手动输入。',
      hybRoutesError: (e) => `路由目录读取失败：${e}`,
      hybChainHint: '输入宿主已配置的 provider 与 model；未设置的环节在调用时退回默认模型。',
      // ── usage page ──────────────────────────────────────────────────────
      tabUsage: '用量',
      usageSubtitle: '两个路由的真实对话用量与实测速度',
      usageRange: (today, all) => `今日 ${today} 次 · 累计 ${all} 次`,
      usageRouteTitle: '按路由',
      usageStatTokens: '今日 token',
      usageStatIn: (n) => `输入 ${n}`,
      usageStatThink: (n) => `思考 ${n}`,
      usageStatRequests: '今日请求',
      usageStatTtft: '首帧均值',
      usageStatTps: '解码速度',
      usageNone: '—',
      usageEmpty: '还没有记录：用任一路由的模型聊一句，这里就会开始累计。',
      usageUnavailable: '用量数据暂不可用：宿主没有应答用量账本（ledger）接口。通常是宿主与界面版本不一致——完全退出并重启 DSH 后恢复。',
      usageScope: '只统计本机经 opencode-go 与 nvidia 两个路由发出的真实对话；探活请求不计入，也不等于订阅余额（三个时间窗口见「日志」页）。',
      // ── usage chart ─────────────────────────────────────────────────────
      usageChartTitle: '用量',
      usageChartHour: '时',
      usageChartDay: '天',
      usageChartWeek: '周',
      usageChartRangeHour: (day) => `${day} · 逐小时`,
      usageChartRangeDay: '近 14 天 · 每日',
      usageChartRangeWeek: '近 8 周 · 每周',
      usageChartHint: '柱子是按该时段的 token 总量；悬停看具体数值与两条路由的拆分。',
      usageModelTitle: '按模型',
      usageColModel: '模型',
      usageColRoute: '路由',
      usageColCalls: '请求',
      usageColTokens: 'token',
      usageColTtft: '首帧',
      usageColTps: 'tok/s',
      usageColFail: '失败',
      usageTpsNone: '暂无实测',
      usageTipTps: '速度',
      usageRouteOg: 'OpenCode Go',
      usageRouteNv: 'NVIDIA',
      usageRouteHybrid: '混合组合',
      usageRouteHybridNote: '组合调用记在 hybrid/<组合名> 下；它转给 planner 的请求不重复计入。',
      quotaSectionTitle: '订阅余额',
    }

    const EN = {
      locale: 'en-US',
      title: 'Catalog refresh',
      tabsLabel: 'Sections',
      tabRefresh: 'Refresh',
      tabLog: 'Log',
      subtitle: 'Keep your OpenCode Go model catalog fresh and usable',
      statusReady: 'Catalog ready',
      statusIdle: 'Idle',
      statusWorking: 'Refreshing catalog',
      statusFailed: 'Refresh needs attention',
      // Said when the status poll has given up on an unreachable host; the
      // two lines are the same fact at two lengths (header line / notice).
      hostUnavailable: 'Host service unavailable: polling stopped. Quit DSH fully and restart, or press “Retry”.',
      hostDown: 'Host unavailable',
      retryPoll: 'Retry',
      scheduleHint: 'Choose a cadence that works for you',
      logEmptyTitle: 'Ready for the first refresh',
      sessionEmpty: 'No session requests yet',
      logCount: (n) => `${n} entr${n === 1 ? 'y' : 'ies'}`,
      refreshNow: 'Refresh now',
      refreshing: 'Refreshing…',
      refreshHint: 'Force-probe every model',
      probed: (done, total) => `Probing ${done}/${total}`,
      writing: 'Writing config…',
      autoRefresh: 'Auto refresh',
      autoOn: 'On',
      autoOff: 'Off',
      mode: 'Schedule',
      modeDaily: 'Daily',
      modeWeekly: 'Weekly',
      modeInterval: 'Interval',
      weekdays: 'Weekdays (1=Mon … 7=Sun)',
      refreshTime: 'Time',
      intervalMin: 'Interval (minutes)',
      next: (v) => `Next: ${v}`,
      soon: 'about to run',
      tomorrow: (t) => `tomorrow ${t}`,
      weekday: (label, t) => `${label} ${t}`,
      dateLabel: (m, d, t) => `${m}/${d} ${t}`,
      cancel: 'Cancel',
      weekdayNames: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      headerPending: 'Awaiting first request',
      statusLabel: 'Status',
      sessionRunning: 'Active',
      sessionIdle: 'Standby',
      sessionHits: (n, at) => `${n} hit${n === 1 ? '' : 's'} · last ${at}`,
      quotaTitle: 'Remaining quota',
      sidebarEntry: 'Sidebar entry',
      sidebarOn: 'Visible',
      sidebarOff: 'Hidden',
      sidebarHint: 'Shows a quota status light in the sidebar footer; when hidden it stays available here.',
      clear: 'Clear',
      lastRefresh: 'Last refresh',
      failed: (e) => `Failed: ${e}`,
      added: 'Added ',
      removed: 'Removed ',
      none: 'none',
      resultMeta: (at, count, ms) => `${at} · ${count} models · ${ms} ms`,
      rolling: 'Rolling',
      weekly: 'Weekly',
      monthly: 'Monthly',
      resetSoon: 'resets soon',
      resetMin: (m) => `resets in ${m} min`,
      resetHour: (hh, mm) => `resets in ${hh}h${mm ? ` ${mm}m` : ''}`,
      resetDay: (d, hh) => `resets in ${d}d${hh ? ` ${hh}h` : ''}`,
      quotaTip: (label, used, left, reset) => `${label} · used ${used} · left ${left} · reset ${reset}`,
      noData: (label) => `${label}: no data`,
      noDataShort: 'No data',
      unknown: 'unknown',
      weekdaysShort: [
        { v: 1, label: 'M', full: 'Monday' },
        { v: 2, label: 'T', full: 'Tuesday' },
        { v: 3, label: 'W', full: 'Wednesday' },
        { v: 4, label: 'T', full: 'Thursday' },
        { v: 5, label: 'F', full: 'Friday' },
        { v: 6, label: 'S', full: 'Saturday' },
        { v: 7, label: 'S', full: 'Sunday' },
      ],
      // ── NVIDIA tab ──────────────────────────────────────────────────────
      tabNvidia: 'NVIDIA',
      nvSubtitle: 'Probe every model on the nvidia route and write the usable ones',
      nvColModel: 'Model',
      nvColState: 'State',
      nvColMs: 'Latency',
      nvStateOk: 'Usable',
      nvStateDead: 'Offline',
      nvStateSlow: 'Error',
      nvInCatalog: 'In catalog',
      nvNotInCatalog: 'not in catalog',
      nvProbeNow: 'Probe all',
      nvProbingShort: 'Probing…',
      nvProbeHint: 'Probe every model, show verdicts and latency, and write the usable ones back',
      nvListing: 'Reading the model list…',
      nvProbing: (done, total) => `Probing ${done}/${total}`,
      nvIdle: 'Click “Probe all” to start',
      nvSummary: (ok, total, inCatalog) => `${ok}/${total} usable · ${inCatalog} in catalog`,
      nvLastRun: (at, elapsed) => `${at} · ${elapsed}`,
      nvRouteUnavailable: 'No nvidia route found — configure it in cordis.patch.yml first',
      nvEmpty: 'No probe results yet',
      nvColSpeed: 'Speed',
      nvSpeedTip: 'Weighted historical decode rate (tok/s) from real conversation on either route; shown as — when no usable sample exists.',
      // ── hybrid tab ──────────────────────────────────────────────────────
      tabHybrid: 'Hybrid',
      hybSubtitle: 'Combos pair a planner (the model the conversation talks to) with an executor (the subagent route) and an optional reviewer; each saved one becomes the model hybrid/<name>.',
      hybNew: '+ New',
      hybCollapse: 'Collapse',
      hybNewHint: 'Open or close the new-combo form',
      hybUnavailable: 'Hybrid combos are unavailable for now: the host did not answer the hybrid panel (hybpanel) interface. That usually means the host and the page are different versions — fully quit and restart DSH.',
      hybEmpty: 'No combos yet',
      hybEmptyHint: 'Use “+ New” in the header to create the first one; a combo is a reusable set of model routes.',
      hybListTitle: 'Combos',
      hybCount: (n) => `${n} combo${n === 1 ? '' : 's'}`,
      hybActive: 'Active',
      hybSetActive: 'Set active',
      hybEdit: 'Edit',
      hybDelete: 'Delete',
      hybDeleteAsk: (name) => `Delete ${name}?`,
      hybDeleteYes: 'Delete',
      hybDeleteNo: 'Cancel',
      hybModePlan: 'Plan, then execute',
      hybModePlanReview: 'Plan, execute, review',
      hybModePlanHint: 'Plan-then-execute: the planner lays out the steps, the executor carries them out. Plan-execute-review: a reviewer challenges the result before the final answer.',
      hybPlanner: 'planner',
      hybExecutor: 'executor',
      hybReviewer: 'reviewer',
      hybUnset: 'not set',
      hybFieldName: 'Combo name',
      hybFieldTitle: 'Title',
      hybFieldDesc: 'Description',
      hybFieldMode: 'Mode',
      hybFieldPlanner: 'planner (the model the conversation uses)',
      hybFieldExecutor: 'executor (the subagent route)',
      hybFieldReviewer: 'reviewer (the review route, optional)',
      hybFieldProvider: 'provider',
      hybFieldModel: 'model',
      hybFieldEffort: 'reasoningEffort (optional)',
      hybFieldInstructions: 'Extra instructions',
      hybSave: 'Save',
      hybSaving: 'Saving…',
      hybCancel: 'Cancel',
      hybNamePlaceholder: 'e.g. deep-research',
      hybInstructionsPlaceholder: 'Anything extra for the planner; may be left empty.',
      hybFlagInject: 'Inject the protocol into the system prompt',
      hybFlagTool: 'Expose the hybrid_profile tool',
      hybFlagInjectHint: 'The active combo writes its planning protocol into the system prompt, so the conversation knows how to divide the work.',
      hybFlagToolHint: 'Allows listing, reading and switching combos from a conversation; when off they are managed here only.',
      hybRoutesLoading: 'Reading the route catalog…',
      hybRoutesEmpty: 'The host returned no route catalog, so provider and model are typed by hand.',
      hybRoutesError: (e) => `Could not read the route catalog: ${e}`,
      hybChainHint: 'Type a provider and model the host already has configured; an unset step falls back to the default model.',
      // ── usage page ──────────────────────────────────────────────────────
      tabUsage: 'Usage',
      usageSubtitle: 'Real conversation usage and measured speed on both routes',
      usageRange: (today, all) => `${today} today · ${all} all time`,
      usageRouteTitle: 'By route',
      usageStatTokens: 'Tokens today',
      usageStatIn: (n) => `in ${n}`,
      usageStatThink: (n) => `thinking ${n}`,
      usageStatRequests: 'Requests today',
      usageStatTtft: 'First token',
      usageStatTps: 'Decode rate',
      usageNone: '—',
      usageEmpty: 'Nothing recorded yet: send one message through either route and it starts counting.',
      usageUnavailable: 'Usage data is unavailable for now: the host did not answer the ledger interface. That usually means the host and the page are different versions — fully quit and restart DSH.',
      usageScope: 'Counts only real conversation sent through the opencode-go and nvidia routes on this machine. Probe requests are excluded, and this is not the subscription balance (the three time windows live on the Log page).',
      // ── usage chart ─────────────────────────────────────────────────────
      usageChartTitle: 'Usage',
      usageChartHour: 'Hour',
      usageChartDay: 'Day',
      usageChartWeek: 'Week',
      usageChartRangeHour: (day) => `${day} · by hour`,
      usageChartRangeDay: 'Last 14 days · per day',
      usageChartRangeWeek: 'Last 8 weeks · per week',
      usageChartHint: 'Each bar is that period\u2019s token total; hover for the exact figure and the split per route.',
      usageModelTitle: 'By model',
      usageColModel: 'Model',
      usageColRoute: 'Route',
      usageColCalls: 'Calls',
      usageColTokens: 'Tokens',
      usageColTtft: 'TTFT',
      usageColTps: 'tok/s',
      usageColFail: 'Failed',
      usageTpsNone: 'no sample',
      usageTipTps: 'Rate',
      usageRouteOg: 'OpenCode Go',
      usageRouteNv: 'NVIDIA',
      usageRouteHybrid: 'Hybrid combos',
      usageRouteHybridNote: 'Combo calls are counted under hybrid/<name>; the planner request it forwards is not counted again.',
      quotaSectionTitle: 'Subscription balance',
    }

    // ── UI language ──────────────────────────────────────────────────────
    // locale/*.json covers the plugin list; these objects are the in-page copy.
    // The browser tag is only the initial guess: once the host locale service
    // is available it owns the choice, including a live language switch.
    let T = (() => {
      const tag = String((typeof navigator !== 'undefined' && (navigator.languages?.[0] || navigator.language)) || 'zh')
      return tag.toLowerCase().startsWith('zh') ? ZH : EN
    })()
    const localeSubs = new Set()

    /** Re-render a mounted component when the host locale changes. */
    function useLocaleTick() {
      const [, force] = useState(0)
      useEffect(() => {
        const fn = () => force((n) => n + 1)
        localeSubs.add(fn)
        return () => { localeSubs.delete(fn) }
      }, [])
    }

    // ── remote plumbing ──────────────────────────────────────────────────
    const strictCodec = (typeSymbol) => ({
      mode: 'strict',
      typeSymbol,
      create: () => ({ parse: (value) => value }),
    })

    const desc = (method, params = []) => ({
      id: `opencodego-buddy#${NS}/${method}`,
      service: 'ogRefreshPanel',
      namespace: NS,
      method,
      invocation: { kind: 'direct' },
      parameters: params.map((name) => ({
        name,
        wire: name,
        source: 'json',
        codec: strictCodec(`opencodego-buddy/types#${method}.${name}`),
      })),
      result: {
        mode: 'strict',
        typeSymbol: `opencodego-buddy/types#${method}.result`,
        create: () => ({ parse: (value) => value }),
      },
    })

    /**
     * The hybrid panel's descriptors, in the same shape as `desc` but for its
     * own namespace and service. They are positional on purpose (see
     * hybrid-methods.js): the gateway maps parameters by index, so a wrapped
     * object is rejected at the host boundary after passing every client
     * check.
     */
    const hybDesc = (method, params = []) => ({
      id: `opencodego-buddy#${HYB_NS}/${method}`,
      service: 'hybridPanel',
      namespace: HYB_NS,
      method,
      invocation: { kind: 'direct' },
      parameters: params.map((name) => ({
        name,
        wire: name,
        source: 'json',
        codec: strictCodec(`opencodego-buddy/types#${method}.${name}`),
      })),
      result: {
        mode: 'strict',
        typeSymbol: `opencodego-buddy/types#${method}.result`,
        create: () => ({ parse: (value) => value }),
      },
    })

    const REMOTE_CONTRIBUTION = {
      package: 'opencodego-buddy',
      descriptors: [
        desc('refresh', ['force']),
        desc('abort'),
        desc('status', ['cursor', 'epoch']),
        desc('setSchedule', ['next']),
        desc('setSidebar', ['enabled']),
        desc('clearLogs'),
        desc('usage'),
        desc('refreshUsage'),
        desc('ledger'),
      ],
      // The hybrid page's namespace travels with the same package: one
      // contribution, one `$mount`, all three services installed atomically.
      hybrid: [
        hybDesc('status'),
        hybDesc('routes'),
        hybDesc('save', ['profile']),
        hybDesc('remove', ['name']),
        hybDesc('setActive', ['name']),
        hybDesc('setFlags', ['injectPrompt', 'exposeTool']),
      ],
    }

    /**
     * Descriptors of the NVIDIA namespace.
     *
     * One package may mount several Remote namespaces: each descriptor names
     * its own namespace and service, and the gateway dispatches by the
     * service's `typertRemote` binding, so `nvprobe` and `ogrefresh` coexist.
     */
    const nvDesc = (method) => ({
      id: `opencodego-buddy#${NV_NS}/${method}`,
      service: 'nvProbePanel',
      namespace: NV_NS,
      method,
      invocation: { kind: 'direct' },
      parameters: [],
      result: {
        mode: 'strict',
        typeSymbol: `opencodego-buddy/types#${method}.result`,
        create: () => ({ parse: (value) => value }),
      },
    })

    /**
     * Both namespaces travel in ONE contribution.
     *
     * `$mount` registers the contribution with the client Typert registry,
     * which rejects a second contribution from the same `package` in the same
     * batch — two `$mount` calls under one package name fail, and the failure
     * takes the whole `.then` chain with it (that is exactly how this panel
     * once disappeared from Settings). `mountContribution` already groups
     * descriptors by namespace and installs one service per group, so a single
     * contribution is both legal and atomic: either both namespaces mount or
     * neither does.
     */
    const MOUNT_CONTRIBUTION = {
      package: 'opencodego-buddy',
      descriptors: [
        ...REMOTE_CONTRIBUTION.descriptors,
        ...REMOTE_CONTRIBUTION.hybrid,
        nvDesc('refresh'),
        nvDesc('status'),
      ],
    }

    // Set by apply(); the whole module shares this closure, so no window global.
    let hostCtx = null

    const apiOf = () => {
      if (!hostCtx) throw new Error('刷新面板：宿主上下文尚未就绪')
      const api = hostCtx.get('remote.ogrefresh')
      if (!api || typeof api.status !== 'function') {
        throw new Error('刷新面板：宿主服务 remote.ogrefresh 尚未挂载')
      }
      return api
    }

    /**
     * The hybrid panel's service.
     *
     * Kept beside `nvApi` rather than folded into it: the guard has to name
     * its own namespace, and a page that confused the two would call the
     * wrong host service and read back someone else's payload.
     */
    const hybApi = () => {
      if (!hostCtx) throw new Error('混合面板：宿主上下文尚未就绪')
      const api = hostCtx.get('remote.hybpanel')
      if (!api || typeof api.status !== 'function') {
        throw new Error('混合面板：宿主服务 remote.hybpanel 尚未挂载')
      }
      return api
    }

    const unwrap = (result, what) => {
      if (result && result.ok === true) return result.value
      if (result && result.error) {
        const e = result.error
        throw new Error(`${what}: ${e.message ?? String(e)}`)
      }
      return result
    }

    /**
     * Read a hybrid panel result.
     *
     * The hybrid host (hybrid.js) answers its writes with the result itself —
     * `{ok:true, …}` or `{ok:false, error}` — and NOT with the Remote envelope
     * `unwrap` expects, so `unwrap` would read `{ok:true,…}` as a wrapper and
     * hand back its `.value`, which does not exist: every successful save
     * would silently look like an empty answer. Reads (`status`, `routes`)
     * carry no `ok` at all and pass through unchanged.
     */
    const hybResult = (result, what) => {
      if (result && result.ok === false) throw new Error(result.error || what)
      return result
    }

    const sameSchedule = (a, b) => !!a && !!b
      && a.enabled === b.enabled
      && a.mode === b.mode
      && a.time === b.time
      && a.intervalMin === b.intervalMin
      && JSON.stringify(a.weekdays) === JSON.stringify(b.weekdays)

    const fmtTime = (iso) => {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso)
      return d.toLocaleString(T.locale, {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      })
    }

    const fmtLogTime = (iso) => {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso)
      return d.toLocaleTimeString(T.locale, {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      })
    }

    const quotaTone = (pct) => !Number.isFinite(pct) ? 'none' : pct < 20 ? 'bad' : pct < 50 ? 'warn' : 'ok'

    /** True when two flat id→value maps hold the same entries. */
    const sameKeys = (a, b) => {
      if (a === b) return true
      const ka = Object.keys(a || {})
      const kb = Object.keys(b || {})
      if (ka.length !== kb.length) return false
      return ka.every((k) => a[k] === b[k])
    }

    // Countdown text for a window's next reset, recomputed on each render.
    const quotaUntil = (iso) => {
      if (!iso) return ''
      const ms = Date.parse(iso) - Date.now()
      if (!Number.isFinite(ms)) return ''
      if (ms <= 0) return T.resetSoon
      const mins = Math.floor(ms / 60_000)
      if (mins < 60) return T.resetMin(mins)
      const hours = Math.floor(mins / 60)
      if (hours < 24) return T.resetHour(hours, mins % 60)
      const days = Math.floor(hours / 24)
      return T.resetDay(days, hours % 24)
    }

    /**
     * Render the host's structured next-trigger descriptor in the active
     * locale. The host only reports `{ kind, at }`, so this is the single place
     * that knows how "today / tomorrow / weekday / date" reads.
     */
    const fmtNextFire = (info) => {
      if (!info || typeof info !== 'object') return ''
      if (info.kind === 'off') return ''
      if (info.kind === 'soon') return T.soon
      if (!info.at) return ''
      const when = new Date(info.at)
      if (Number.isNaN(when.getTime())) return ''
      const hhmm = when.toLocaleTimeString(T.locale, {
        hour: '2-digit', minute: '2-digit', hour12: false,
      })
      const now = new Date()
      const target = new Date(when.getFullYear(), when.getMonth(), when.getDate())
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      const dayDiff = Math.round((target - today) / 86_400_000)
      if (dayDiff <= 0) return hhmm
      if (dayDiff === 1) return T.tomorrow(hhmm)
      if (dayDiff < 7) return T.weekday(T.weekdayNames[when.getDay()], hhmm)
      return T.dateLabel(when.getMonth() + 1, when.getDate(), hhmm)
    }

    const LEVEL_COLOR = {
      info: 'var(--dsw-alias-label-secondary)',
      warn: 'var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary))',
      error: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary))',
    }

    const css = `
/* Four-tab card in the style of DSH CodeArts: one settings card, a compact
   header, a segmented tab strip, and one active panel. Theme tokens only. */
.ogr-root{--og-accent:var(--dsw-alias-brand-primary);--og-good:var(--dsw-alias-state-success-primary,var(--og-accent));--og-warn:var(--dsw-alias-state-warn-primary,var(--og-accent));--og-bad:var(--dsw-alias-state-error-primary,var(--og-accent));box-sizing:border-box;width:100%;max-width:none;padding:calc(16px + var(--dsh-frame-top-clearance,0px)) clamp(16px,2vw,24px) 32px;color:var(--dsw-alias-label-primary);overflow:auto}
.ogr-card{border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));box-sizing:border-box;width:100%;max-width:none}
.ogr-head{align-items:flex-start;gap:12px;padding:14px 16px;display:flex;flex-wrap:wrap}
.ogr-headText{flex-direction:column;flex:1;gap:6px;min-width:220px;display:flex}
.ogr-name{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:22px;margin:0}
.ogr-desc{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px;margin:0}
.ogr-statusLine{color:var(--dsw-alias-label-primary);align-items:center;gap:6px;font-size:14px;font-weight:500;line-height:22px;display:inline-flex}
.ogr-statusDot{width:7px;height:7px;border-radius:50%;background:var(--og-good);flex:none}
.ogr-statusLine[data-tone='working'] .ogr-statusDot{background:var(--og-accent)}
.ogr-statusLine[data-tone='bad'] .ogr-statusDot{background:var(--og-bad)}
.ogr-headActions{flex:none;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.ogr-btn{appearance:none;font-family:inherit;cursor:pointer;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l2);padding:5px 12px;font-size:13px;line-height:20px;display:inline-flex;align-items:center;gap:6px}
.ogr-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.ogr-btn:disabled{opacity:.42;cursor:default}
/* DSH's brand-primary is intentionally near-black in light theme; the matching
   readable text token is label-on-color (white). Do NOT use bg-canvas here —
   it is also dark in light theme and produced invisible black-on-black text. */
.ogr-btn-primary{background:var(--dsw-alias-brand-primary,var(--og-accent));color:var(--dsw-alias-label-on-color,var(--dsw-alias-bg-canvas));border-color:transparent}
.ogr-btn-primary:hover:not(:disabled){filter:brightness(1.06)}
.ogr-btn:focus-visible,.ogr-tab:focus-visible,.ogr-switch:focus-visible,.ogr-day:focus-visible{outline:2px solid var(--og-accent);outline-offset:2px}
.ogr-icon{width:15px;height:15px;flex:none;display:block}
.ogr-body{border-top:.5px solid var(--dsw-alias-border-l2);margin:0 16px;padding:4px 0 16px}
.ogr-tabs{margin-top:12px;display:flex;gap:4px;padding:3px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.ogr-tab{flex:1;min-width:0;appearance:none;font-family:inherit;cursor:pointer;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);padding:7px 8px;font-size:13px;font-weight:500;line-height:18px;white-space:nowrap}
.ogr-tab:hover{color:var(--dsw-alias-label-primary)}
.ogr-tab[data-active='1']{background:var(--dsw-alias-bg-canvas);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px var(--dsw-alias-border-l2);font-weight:600}
.ogr-tabPanel{padding-top:12px}
.ogr-notice{min-height:18px;margin:0 0 8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.ogr-nvStatus{margin:0;min-width:0;flex:1 1 180px}
.ogr-notice[data-tone='error']{color:var(--og-bad)}
.ogr-progress{height:3px;margin-top:6px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden}
.ogr-progress-fill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary,var(--og-accent));transition:width .2s}
.ogr-entry{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);padding:12px;margin-top:10px}
.ogr-row{align-items:center;gap:10px;padding:8px 0;display:flex;min-height:36px}
.ogr-label{color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;white-space:nowrap;flex:none}
.ogr-input{box-sizing:border-box;min-width:0;width:100%;max-width:200px;height:32px;padding:0 10px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none;margin-left:auto}
.ogr-input:focus{border-color:var(--dsw-alias-border-selected)}
.ogr-meta{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:12px;line-height:18px;margin:0}
.ogr-hint{color:var(--dsw-alias-label-tertiary);margin:0;padding:0 0 8px;font-size:12px;line-height:18px}
.ogr-days{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}
.ogr-day{width:30px;height:30px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}
.ogr-day[data-on='1']{background:color-mix(in srgb,var(--og-accent) 14%,var(--dsw-alias-bg-layer-1));color:var(--og-accent);border-color:color-mix(in srgb,var(--og-accent) 40%,var(--dsw-alias-border-l3))}
.ogr-next{display:flex;align-items:center;gap:7px;padding:8px 10px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.ogr-switch-group{display:inline-flex;align-items:center;gap:8px;margin-left:auto}
.ogr-switch-copy{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ogr-switch{position:relative;box-sizing:border-box;display:block;flex:none;width:38px;height:22px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer;transition:background .18s ease}
.ogr-switch[data-on='1']{background:var(--dsw-alias-brand-primary,var(--og-accent))}
.ogr-switch:disabled{opacity:.45;cursor:default}
/* White thumb on the near-black track; bg-canvas is dark in light theme. */
.ogr-switch-thumb{position:absolute;top:2px;left:2px;box-sizing:border-box;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-label-on-color,var(--dsw-alias-bg-layer-2));border:.5px solid var(--dsw-alias-border-l3);box-shadow:0 1px 2px var(--dsw-alias-border-l2);transition:transform .18s ease}
.ogr-switch[data-on='1'] .ogr-switch-thumb{transform:translateX(16px);border-color:transparent}
.ogr-loghead{display:flex;align-items:center;justify-content:space-between;gap:10px}
.ogr-loghead .ogr-meta{margin-right:auto}
.ogr-log{box-sizing:border-box;height:360px;min-height:180px;overflow-y:auto;padding:4px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:19px}
.ogr-line{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:10px;padding:5px 0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ogr-line:last-child{border-bottom:0}
.ogr-ts{color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ogr-empty-state{height:100%;min-height:200px;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:13px}
.ogr-summary{border-top:.5px solid var(--dsw-alias-border-l2);padding:12px 0 0;margin-top:10px;max-height:170px;overflow-y:auto}
.ogr-summary[data-ok='false'] .ogr-sumtitle{color:var(--og-bad)}
.ogr-sumtitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0 0 8px}
.ogr-result-meta{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:12px;margin:0 0 8px}
.ogr-result-error{font-size:12px;line-height:18px;color:var(--og-bad);white-space:pre-wrap;word-break:break-word}
.ogr-result-row{display:flex;align-items:flex-start;gap:8px;font-size:12px;margin-top:6px}
.ogr-result-label{flex:none;min-width:32px;color:var(--dsw-alias-label-secondary)}
.ogr-chip{display:inline-block;margin:0 4px 4px 0;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-size:11px}
.ogr-chip[data-k='add']{color:var(--og-good)}
.ogr-chip[data-k='rm']{color:var(--og-bad)}
.ogr-balanceRow{flex-wrap:wrap;align-items:baseline;gap:6px;display:flex}
.ogr-balance{color:var(--dsw-alias-label-primary);letter-spacing:-.02em;font-variant-numeric:tabular-nums;font-size:28px;font-weight:600;line-height:34px}
.ogr-balanceUnit{color:var(--dsw-alias-label-secondary);font-size:12px}
.ogr-creditRows{flex-direction:column;gap:4px;margin-top:8px;display:flex}
.ogr-creditRow{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;justify-content:space-between;align-items:baseline;gap:12px;font-size:12px;line-height:18px;display:flex}
.ogr-bar{background:var(--dsw-alias-border-l2);border-radius:2px;height:4px;margin-top:4px;display:block;overflow:hidden}
.ogr-barFill{background:var(--dsw-alias-brand-primary,var(--og-accent));border-radius:2px;height:100%;transition:width .2s;display:block}
.ogr-entry[data-tone='warn'] .ogr-barFill{background:var(--og-warn)}
.ogr-entry[data-tone='bad'] .ogr-barFill{background:var(--og-bad)}
.ogr-entry[data-tone='none'] .ogr-barFill{background:var(--dsw-alias-border-l3)}
.ogr-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
.ogr-session-detail{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;margin-top:2px}
/* ── NVIDIA tab: one button, verdicts, latency ───────────────────────── */
.ogr-nvAction{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px}
.ogr-nvStatus{margin:0;min-width:0;flex:1 1 180px}
.ogr-nvStats{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.ogr-nvStat{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-size:12px;line-height:18px;padding:2px 9px;border-radius:999px;border:.5px solid transparent;font-variant-numeric:tabular-nums}
.ogr-nvStat[data-tone='ok']{color:var(--og-good);background:color-mix(in srgb,var(--og-good) 12%,transparent);border-color:color-mix(in srgb,var(--og-good) 32%,transparent)}
.ogr-nvStat[data-tone='bad']{color:var(--og-bad);background:color-mix(in srgb,var(--og-bad) 12%,transparent);border-color:color-mix(in srgb,var(--og-bad) 32%,transparent)}
.ogr-nvStat[data-tone='warn']{color:var(--og-warn);background:color-mix(in srgb,var(--og-warn) 12%,transparent);border-color:color-mix(in srgb,var(--og-warn) 32%,transparent)}
.ogr-nvStat[data-tone='none']{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-border-l2)}
.ogr-nvBadge{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-size:11px;line-height:16px;padding:1px 8px;border-radius:999px;border:.5px solid transparent}
.ogr-nvBadge[data-tone='ok']{color:var(--og-good);background:color-mix(in srgb,var(--og-good) 12%,transparent);border-color:color-mix(in srgb,var(--og-good) 32%,transparent)}
.ogr-nvBadge[data-tone='bad']{color:var(--og-bad);background:color-mix(in srgb,var(--og-bad) 12%,transparent);border-color:color-mix(in srgb,var(--og-bad) 32%,transparent)}
.ogr-nvBadge[data-tone='warn']{color:var(--og-warn);background:color-mix(in srgb,var(--og-warn) 12%,transparent);border-color:color-mix(in srgb,var(--og-warn) 32%,transparent)}
.ogr-nvBadge[data-tone='none']{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-border-l2)}
.ogr-nvTablewrap{box-sizing:border-box;max-height:440px;overflow:auto;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
/* Fixed layout: a long model id must never steal width from the verdict and
   latency columns, and a 60-character id must not wrap into a six-line row. */
.ogr-nvTable{table-layout:fixed;box-sizing:border-box;width:100%;border-collapse:collapse;font-size:12px}
.ogr-nvTable th{position:sticky;top:0;z-index:1;text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;white-space:nowrap}
.ogr-nvTable td{border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;color:var(--dsw-alias-label-secondary);vertical-align:middle;overflow:hidden}
.ogr-nvTable tr:last-child td{border-bottom:0}
/* Column widths are explicit on every column: with only some widths set, a
   fixed-layout table can starve the auto column, which is what left the model
   id at ~170px while the mostly-empty detail column held ~200px. The model id
   is the field the reader scans, so it takes everything the three short
   columns leave; latency and the measured rate are pure numbers. */
.ogr-nvTable th:nth-child(1){width:auto}
/* 84px fits the widest verdict badge in either language: Chinese "不可用"
   needs ~65px, English "Offline" needs ~75px (11px text + the badge's 8px
   padding each side + this cell's 8px). A clipped badge is worse than a
   narrower model column. */
.ogr-nvTable th:nth-child(2){width:84px}
.ogr-nvTable th:nth-child(3){width:60px}
.ogr-nvTable th:nth-child(4){width:64px}
/* One line, ellipsis, full id on hover (the cell carries a title). */
.ogr-nvId{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ogr-nvIdTag{margin-left:6px;font-family:inherit;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary);border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 5px;vertical-align:1px}
/* Latency is the reason this table exists, so it gets tabular figures. */
.ogr-nvNum{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ogr-nvTable tr[data-kind='ok'] .ogr-nvNum{font-weight:600}
.ogr-nvTable tr[data-kind='dead'] td{opacity:.62}
/* The measured rate is history, not this run's verdict: it reads quieter
   than the latency beside it and never carries a tone of its own. */
.ogr-nvRate{color:var(--dsw-alias-label-tertiary)}
.ogr-nvTable tr[data-kind='ok'] .ogr-nvRate{color:var(--dsw-alias-label-primary)}
.ogr-nvEmpty{padding:26px 8px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px}
/* ── hybrid tab: combo rows, one inline form, two switches ──────────────────
   A list first and a form after it, because reading what exists comes before
   writing one more. The three route fields sit in one bordered block so the
   eye groups them as "one combo's routes" rather than three loose inputs. */
.ogr-hybActions{margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex:none}
.ogr-hybList{display:flex;flex-direction:column;gap:8px}
.ogr-hybRow{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0}
.ogr-hybRow[data-active='1']{border-color:color-mix(in srgb,var(--og-accent) 45%,var(--dsw-alias-border-l2))}
/* Deletion confirmation: the row itself turns into the question, so nothing
   appears in the middle of the screen and nothing can be confirmed by reflex. */
.ogr-hybRow[data-confirm='1']{border-color:color-mix(in srgb,var(--og-bad) 55%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--og-bad) 6%,var(--dsw-alias-bg-layer-2))}
.ogr-hybTop{align-items:center;gap:8px;display:flex;flex-wrap:wrap}
.ogr-hybName{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:18px}
.ogr-hybId{color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;word-break:break-all}
.ogr-hybMode{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);border:.5px solid var(--dsw-alias-border-l2);white-space:nowrap}
.ogr-hybActive{color:var(--og-accent);font-size:11px;line-height:16px;padding:1px 7px;border-radius:999px;border:.5px solid color-mix(in srgb,var(--og-accent) 40%,transparent);background:color-mix(in srgb,var(--og-accent) 12%,transparent);white-space:nowrap;font-weight:600}
.ogr-hybRow .ogr-hybActions{margin-left:auto}
.ogr-hybChain{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.ogr-hybChainRole{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.ogr-hybChainVal{color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;word-break:break-all}
.ogr-hybChain[data-unset='1'] .ogr-hybChainVal{color:var(--dsw-alias-label-tertiary);font-family:inherit}
.ogr-hybArrow{color:var(--dsw-alias-label-tertiary);flex:none}
.ogr-hybConfirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--og-bad)}
.ogr-hybForm{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);padding:12px;margin-top:10px;display:flex;flex-direction:column;gap:10px}
.ogr-hybFormGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.ogr-hybField{display:flex;flex-direction:column;gap:4px;min-width:0}
.ogr-hybFieldWide{grid-column:1/-1}
.ogr-hybLabel{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.ogr-hybInput{box-sizing:border-box;width:100%;min-width:0;height:32px;padding:0 10px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none}
.ogr-hybInput:focus{border-color:var(--dsw-alias-border-selected)}
.ogr-hybText{box-sizing:border-box;width:100%;min-width:0;padding:6px 10px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;outline:none;resize:vertical}
.ogr-hybText:focus{border-color:var(--dsw-alias-border-selected)}
.ogr-hybRoutes{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.ogr-hybRouteRow{display:flex;flex-direction:column;gap:4px;min-width:0}
.ogr-hybRouteHead{align-items:baseline;gap:8px;display:flex}
.ogr-hybRouteFields{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.ogr-hybModes{display:flex;gap:14px;flex-wrap:wrap;align-items:center}
.ogr-hybModeOpt{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:pointer}
.ogr-hybInput[type='radio']{width:auto;height:auto;margin:0;accent-color:var(--dsw-alias-brand-primary,var(--og-accent))}
.ogr-hybSave{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ogr-hybError{color:var(--og-bad);font-size:12px;line-height:18px;margin:0;white-space:pre-wrap;word-break:break-word}
.ogr-hybHint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;margin:0}
.ogr-hybFlags{display:flex;flex-direction:column;gap:8px}
.ogr-hybFlag{align-items:center;gap:10px;display:flex;min-height:36px}
.ogr-hybEmptyState{padding:26px 8px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px}
/* A route the ledger knows but the panel does not: the card keeps its tone,
   the id keeps its own name, and neither half of the page is the authority. */
.ogr-route[data-route='hybrid']{border-color:color-mix(in srgb,var(--og-accent) 40%,var(--dsw-alias-border-l2))}
/* ── usage page: route cards, stat grid, calendar heat, model table ───────
   The look is deliberately its own rather than a copy of the CodeArts page:
   route cards carry the "both routes" answer first, the calendar tints with
   the theme's brand colour at five strengths instead of a fixed green ramp
   (so it follows light/dark), and numbers stay tabular throughout. */
.ogr-sec{margin-top:16px}
.ogr-secHead{justify-content:space-between;align-items:baseline;gap:12px;display:flex}
.ogr-secLabel{color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:500}
.ogr-count{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;flex:none;font-size:12px}
.ogr-routes{grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-top:10px;display:grid}
.ogr-route{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0}
.ogr-route[data-empty='1']{opacity:.72}
.ogr-routeName{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:18px}
.ogr-routeVal{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;font-size:20px;font-weight:600;line-height:26px;letter-spacing:-.01em}
.ogr-routeSub{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:11px;line-height:16px}
.ogr-statGrid{grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:8px;margin-top:10px;display:grid}
.ogr-statCard{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);flex-direction:column;gap:1px;padding:8px 10px;display:flex;min-width:0}
.ogr-statLabel{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.ogr-statValue{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;font-size:15px;line-height:20px}
.ogr-statSub{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:11px;line-height:16px}
/* ── usage chart: three ranges, vertical bars ─────────────────────────────
   A bar chart rather than a calendar: the question is "how much, over what
   span", and a bar answers it by height, which reads faster than a tint.
   Bars are pure divs so the page stays dependency-free. */
.ogr-seg{gap:2px;padding:2px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);display:inline-flex}
.ogr-segBtn{appearance:none;font-family:inherit;cursor:pointer;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);padding:3px 10px;font-size:11px;font-weight:500;line-height:16px;white-space:nowrap}
.ogr-segBtn:hover{color:var(--dsw-alias-label-primary)}
.ogr-segBtn[data-active='1']{background:var(--dsw-alias-bg-canvas);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px var(--dsw-alias-border-l2)}
.ogr-chart{height:132px;margin-top:10px;display:flex;align-items:flex-end;gap:3px}
.ogr-chartCol{flex:1 1 0;min-width:0;height:100%;display:flex;flex-direction:column;justify-content:flex-end;gap:4px;cursor:default}
/* The track keeps an empty bar visible as a baseline rather than nothing. */
.ogr-chartTrack{flex:1 1 auto;min-height:0;display:flex;align-items:flex-end;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}
.ogr-chartFill{background:color-mix(in srgb,var(--og-accent) 82%,var(--dsw-alias-bg-layer-2));border-radius:3px 3px 0 0;width:100%;min-height:2px;transition:height .16s ease-out}
.ogr-chartCol:hover .ogr-chartFill{background:var(--og-accent)}
.ogr-chartCol[data-zero='1'] .ogr-chartFill{background:0 0;min-height:0}
.ogr-chartLabel{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;text-align:center;font-size:10px;line-height:14px;white-space:nowrap;overflow:hidden}
.ogr-chartCol[data-peak='1'] .ogr-chartLabel{color:var(--dsw-alias-label-primary);font-weight:600}
.ogr-tip{z-index:40;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);min-width:180px;max-width:260px;color:var(--dsw-alias-label-secondary);text-align:left;font-variant-numeric:tabular-nums;pointer-events:none;padding:8px 10px;font-size:12px;line-height:1.9;position:fixed;box-shadow:0 10px 28px #00000073}
.ogr-tipName{max-width:240px;color:var(--dsw-alias-label-primary);text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.ogr-tipSep{background:var(--dsw-alias-border-l2);height:1px;margin:4px 0}
.ogr-tipRow{justify-content:space-between;gap:24px;display:flex}
.ogr-tipRow span:last-child{color:var(--dsw-alias-label-primary);font-weight:600}
.ogr-uWrap{box-sizing:border-box;max-height:420px;overflow:auto;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);margin-top:10px}
.ogr-uTable{table-layout:fixed;box-sizing:border-box;width:100%;border-collapse:collapse;font-size:12px}
.ogr-uTable th{position:sticky;top:0;z-index:1;text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;white-space:nowrap}
.ogr-uTable td{border-bottom:.5px solid var(--dsw-alias-border-l2);padding:7px 8px;color:var(--dsw-alias-label-secondary);vertical-align:middle;overflow:hidden}
.ogr-uTable tr:last-child td{border-bottom:0}
/* Every column is sized explicitly, and the model column takes the largest
   share: it is the field the reader scans. With only some widths set, a fixed
   table can starve the auto column — the failure mode that once left a model
   id at ~170px while a near-empty detail column held ~200px. */
.ogr-uTable th:nth-child(1){width:46%}
.ogr-uTable th:nth-child(2){width:15%}
.ogr-uTable th:nth-child(3){width:8%}
.ogr-uTable th:nth-child(4){width:10%}
.ogr-uTable th:nth-child(5){width:8%}
.ogr-uTable th:nth-child(6){width:7%}
.ogr-uTable th:nth-child(7){width:6%}
.ogr-num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ogr-uName{color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media(max-width:700px){
  .ogr-uTable th:nth-child(1){width:40%}
  .ogr-uTable th:nth-child(2){width:22%}
  .ogr-uTable th:nth-child(3),.ogr-uTable th:nth-child(4),.ogr-uTable th:nth-child(5),.ogr-uTable th:nth-child(6),.ogr-uTable th:nth-child(7){width:7%}
}
@media(max-width:700px){
  /* The id keeps its auto share; only the two numeric columns tighten. */
  .ogr-nvTable th:nth-child(2){width:80px}
  .ogr-nvTable th:nth-child(3){width:58px}
  .ogr-nvTable th:nth-child(4){width:62px}
}
@media(max-width:700px){.ogr-head{flex-direction:column}.ogr-headActions{width:100%}.ogr-log{height:280px}}
`

    // Quota visuals. The sidebar shows a one-line status light; hovering (or
    // focusing) it reveals the three windows in a fixed-position popover, so it
    // never crowds the footer row it shares with other plugins' actions. The
    // Settings page keeps the full three-row block (QuotaBlock).
    const quotaCss = `
/* ── three-row detail (popover + Settings block) ─────────────────────── */
.ogq-row{margin-top:12px}
/* label never wraps: a 2-char Chinese label must stay on one line even in the
   narrow sidebar; the value sits right, the reset line goes below the bar. */
.ogq-line{display:flex;align-items:baseline;justify-content:space-between;gap:8px;line-height:18px;font-size:12.5px}
.ogq-label{flex:none;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.ogq-value{flex:none;margin-left:auto;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ogq-track{margin-top:6px;height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}
.ogq-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,color-mix(in srgb,var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary)) 58%,var(--dsw-alias-bg-layer-2)),color-mix(in srgb,var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary)) 32%,var(--dsw-alias-bg-layer-2)));transition:width .35s ease}
.ogq-row[data-tone='warn'] .ogq-fill{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 58%,var(--dsw-alias-bg-layer-2))}
.ogq-row[data-tone='bad'] .ogq-fill{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,var(--dsw-alias-brand-primary)) 58%,var(--dsw-alias-bg-layer-2))}
.ogq-row[data-tone='none'] .ogq-fill{background:var(--dsw-alias-bg-layer-3)}
/* Reset text gets its own full-width line so it is never truncated. */
.ogq-reset{margin-top:3px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ogq-err{margin-top:7px;font-size:10px;line-height:13px;color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* ── one-line status light (sidebar footer) ──────────────────────────── */
/* A small rounded rectangle split into three equal segments, one per window
   (rolling / weekly / monthly). Each segment is tinted by that window's
   remaining level in soft pastel tones; no text, so it never crowds the
   footer row. Hover/focus opens the detail popover. */
.ogq-bars{position:relative;box-sizing:border-box;display:inline-flex;gap:2px;height:14px;flex:1 1 64px;min-width:40px;max-width:100%;padding:2px;border-radius:999px;background:var(--dsw-alias-bg-layer-1);border:0.5px solid var(--dsw-alias-border-l2);cursor:default;outline:none;overflow:hidden}
.ogq-bars:focus-visible{border-color:var(--dsw-alias-border-selected);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-border-selected,var(--dsw-alias-brand-primary)) 30%,transparent)}
.ogq-seg{flex:1 1 0;min-width:0;border-radius:999px;background:var(--dsw-alias-bg-layer-3);transition:background .25s ease}
/* Stronger 60% mix so the three states are clearly visible in both themes. */
.ogq-seg[data-tone='ok']{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary)) 60%,var(--dsw-alias-bg-layer-2))}
.ogq-seg[data-tone='warn']{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,var(--dsw-alias-brand-primary)) 60%,var(--dsw-alias-bg-layer-2))}
.ogq-seg[data-tone='bad']{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,var(--dsw-alias-brand-primary)) 60%,var(--dsw-alias-bg-layer-2))}
.ogq-seg[data-tone='none']{background:var(--dsw-alias-bg-layer-3)}
/* Popover is fixed-positioned from the chip rect so a clipping ancestor (the
   sidebar's overflow:hidden) cannot cut it off. */
.ogq-pop{position:fixed;z-index:90;box-sizing:border-box;width:236px;padding:10px 12px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l2);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);pointer-events:none}
.ogq-pop-head{font-weight:600;font-size:12px;margin-bottom:2px;color:var(--dsw-alias-label-primary)}
/* A popover inside a menu would be redundant/clipped — hide the chip there. */
[role='menu'] .ogq-bars{display:none !important}
`

    const EMPTY_QUOTA = {
      rolling: { found: false },
      weekly: { found: false },
      monthly: { found: false },
    }

    // One poller shared by the sidebar card and the settings block. The host
    // caches for 60s; this avoids two independent 60s timers.
    let quotaState = { state: 'idle', windows: EMPTY_QUOTA, error: null }
    const quotaSubs = new Set()
    let quotaTimer = null
    let quotaInFlight = null
    // Consecutive quota-poll failures; drives the backoff, reset on success.
    let quotaFails = 0

    // Sidebar-entry preference shared by the sidebar card (reads it) and the
    // Settings toggle (writes it). Kept at module scope so the two slot
    // components — which never see each other's props — agree instantly.
    let sidebarPref = true
    const sidebarPrefSubs = new Set()
    function setSidebarPref(next) {
      const value = next !== false
      if (value === sidebarPref) return
      sidebarPref = value
      for (const fn of sidebarPrefSubs) fn()
    }
    function useSidebarPref() {
      const [, force] = useState(0)
      useEffect(() => {
        const fn = () => force((n) => n + 1)
        sidebarPrefSubs.add(fn)
        return () => { sidebarPrefSubs.delete(fn) }
      }, [])
      return sidebarPref
    }

    function stopQuota() {
      if (quotaTimer) {
        window.clearTimeout(quotaTimer)
        quotaTimer = null
      }
    }

    function quotaPoll() {
      if (quotaInFlight) return quotaInFlight
      quotaInFlight = (async () => {
        try {
          const api = apiOf()
          const snapshot = unwrap(await api.usage(), 'usage')
          quotaFails = 0
          if (snapshot) {
            quotaState = snapshot
            for (const notify of quotaSubs) notify(snapshot)
          }
        } catch (e) {
          // "No data" and "could not read" are different states: the last good
          // snapshot stays on screen, but the failure is recorded so the
          // cards can say the read failed instead of silently repeating
          // stale numbers that look live.
          quotaFails += 1
          const message = e && e.message ? e.message : String(e)
          quotaState = { ...quotaState, error: message }
          for (const notify of quotaSubs) notify(quotaState)
        } finally {
          quotaInFlight = null
          stopQuota()
          if (quotaSubs.size > 0) {
            quotaTimer = window.setTimeout(() => {
              quotaTimer = null
              void quotaPoll()
            }, pollDelay(QUOTA_POLL_MS, quotaFails))
          }
        }
      })()
      return quotaInFlight
    }

    function useQuota(enabled = true) {
      const [data, setData] = useState(quotaState)
      useEffect(() => {
        if (!enabled) return undefined
        quotaSubs.add(setData)
        setData(quotaState)
        if (!quotaTimer && !quotaInFlight) void quotaPoll()
        return () => {
          quotaSubs.delete(setData)
          if (quotaSubs.size === 0) stopQuota()
        }
      }, [enabled])
      return data
    }

    // Small inline icons keep the page self-contained; no Harness Client package
    // or icon font is imported, and they inherit the surrounding text color.
    function Icon({ name, size = 16 }) {
      const paths = {
        refresh: [h('path', { key: 'a', d: 'M20 11a8 8 0 1 0-2.3 5.7' }), h('path', { key: 'b', d: 'M20 4v7h-7' })],
        calendar: [h('rect', { key: 'a', x: 3, y: 5, width: 18, height: 16, rx: 3 }), h('path', { key: 'b', d: 'M8 3v4M16 3v4M3 10h18' })],
        clock: [h('circle', { key: 'a', cx: 12, cy: 12, r: 9 }), h('path', { key: 'b', d: 'M12 7v5l3 2' })],
        link: [h('path', { key: 'a', d: 'M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1' }), h('path', { key: 'b', d: 'M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1' })],
        activity: [h('path', { key: 'a', d: 'M3 12h4l2-7 4 14 2-7h6' })],
        // The probe button asks for `pulse`: without this entry the icon
        // fell through to `activity`, so the button silently wore the log's
        // glyph and the two actions looked identical at a glance.
        pulse: [h('path', { key: 'a', d: 'M2 12h3.5l2-6.5 3.5 13 2.5-6.5H22' })],
        terminal: [h('rect', { key: 'a', x: 3, y: 4, width: 18, height: 16, rx: 3 }), h('path', { key: 'b', d: 'm7 9 3 3-3 3M13 15h4' })],
        quota: [h('path', { key: 'a', d: 'M12 3v18M17 6.5c0-1.4-2.2-2.5-5-2.5S7 5.1 7 6.5 9.2 9 12 9s5 1.1 5 2.5-2.2 2.5-5 2.5-5 1.1-5 2.5S9.2 19 12 19s5-1.1 5-2.5' })],
      }
      return h('svg', {
        className: 'ogr-icon', width: size, height: size, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, paths[name] || paths.activity)
    }

    function SwitchControl({ value, onChange, disabled, label, onText, offText }) {
      return h('span', { className: 'ogr-switch-group' },
        h('span', { className: 'ogr-switch-copy' }, value ? onText : offText),
        h('button', {
          type: 'button', className: 'ogr-switch', 'data-on': value ? '1' : '0',
          role: 'switch', 'aria-checked': value, 'aria-label': label,
          disabled, onClick: onChange,
        }, h('span', { className: 'ogr-switch-thumb', 'aria-hidden': 'true' })),
      )
    }

    function QuotaRows({ data }) {
      useLocaleTick()
      const rows = ['rolling', 'weekly', 'monthly'].map((key) => {
        const w = (data && data.windows && data.windows[key]) || {}
        const pct = Number.isFinite(w.remainingPercent)
          ? Math.max(0, Math.min(100, w.remainingPercent)) : null
        const text = pct === null ? '–' : `${Math.round(pct)}%`
        const tone = quotaTone(pct)
        const resetText = quotaUntil(w.resetsAt)
        const usedText = Number.isFinite(w.usedPercent) ? `${Math.round(w.usedPercent)}%` : '–'
        const tip = w.found
          ? T.quotaTip(T[key], usedText, text, fmtTime(w.resetsAt) || T.unknown)
          : T.noData(T[key])
        return h('div', { key, className: 'ogq-row', 'data-tone': tone, title: tip },
          h('div', { className: 'ogq-line' },
            h('span', { className: 'ogq-label' }, T[key]),
            h('span', { className: 'ogq-value' }, text),
          ),
          h('div', { className: 'ogq-track' },
            h('div', {
              className: 'ogq-fill',
              style: { width: pct === null ? '0%' : `${pct}%` },
            }),
          ),
          h('div', { className: 'ogq-reset' }, resetText || (w.found ? T.unknown : T.noDataShort)),
        )
      })
      const hasData = !!(data && data.windows
        && ['rolling', 'weekly', 'monthly'].some((k) => data.windows[k] && data.windows[k].found))
      if (data && data.error && !hasData) {
        rows.push(h('div', { key: 'err', className: 'ogq-err', title: data.error }, data.error))
      }
      return rows
    }

    function QuotaCard({ wide }) {
      useLocaleTick()
      // The hook runs unconditionally, but disabled in the collapsed rail or
      // when the sidebar entry is off, so no poller stays alive invisibly.
      const enabled = useSidebarPref()
      const data = useQuota(!!wide && enabled)
      const chipRef = useRef(null)
      const [pop, setPop] = useState(null)
      if (!wide || !enabled) return null
      // One segment per window, each tinted by its own remaining level.
      const segs = ['rolling', 'weekly', 'monthly'].map((k) => {
        const w = (data && data.windows && data.windows[k]) || {}
        const pct = Number.isFinite(w.remainingPercent) ? w.remainingPercent : null
        const tone = quotaTone(pct)
        return { k, pct, tone }
      })
      const summary = segs
        .map((s) => `${T[s.k]} ${s.pct === null ? '–' : `${Math.round(s.pct)}%`}`)
        .join(' · ')
      const show = () => {
        const el = chipRef.current
        if (!el || typeof el.getBoundingClientRect !== 'function') return
        const r = el.getBoundingClientRect()
        const viewport = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 0
        setPop({
          left: Math.max(8, Math.min(Math.round(r.left), (window.innerWidth || 0) - 244)),
          bottom: Math.max(8, Math.round(viewport - r.top + 8)),
        })
      }
      const hide = () => setPop(null)
      return h('div', {
        className: 'ogq-bars',
        ref: chipRef,
        tabIndex: 0,
        role: 'img',
        'aria-label': `${T.quotaTitle} · ${summary}`,
        title: summary,
        onMouseEnter: show,
        onMouseLeave: hide,
        onFocus: show,
        onBlur: hide,
      },
        h('style', null, quotaCss),
        segs.map((s) => h('span', { key: s.k, className: 'ogq-seg', 'data-tone': s.tone, 'aria-hidden': 'true' })),
        pop
          ? h('div', { className: 'ogq-pop', role: 'tooltip', style: { left: `${pop.left}px`, bottom: `${pop.bottom}px` } },
            h('div', { className: 'ogq-pop-head' }, T.quotaTitle),
            h(QuotaRows, { data }),
          )
          : null,
      )
    }

    /**
     * The three subscription windows as balance cards.
     *
     * No longer a tab of its own: the balance is context for the log printed
     * above it, not a destination. The sidebar switch deliberately did not
     * travel with it — that control belongs with the refresh settings.
     */
    function QuotaCards() {
      useLocaleTick()
      const data = useQuota(true)
      // CodeArts-style balance cards: one big number per window plus a thin bar.
      const windows = ['rolling', 'weekly', 'monthly'].map((key) => {
        const w = (data && data.windows && data.windows[key]) || {}
        const pct = Number.isFinite(w.remainingPercent)
          ? Math.max(0, Math.min(100, w.remainingPercent)) : null
        const tone = quotaTone(pct)
        return h('div', { key, className: 'ogr-entry', 'data-tone': tone },
          h('div', { className: 'ogr-balanceRow' },
            h('span', { className: 'ogr-balance' }, pct === null ? '–' : `${Math.round(pct)}`),
            h('span', { className: 'ogr-balanceUnit' }, '%'),
            h('span', { className: 'ogr-label', style: { marginLeft: 'auto' } }, T[key]),
          ),
          h('span', { className: 'ogr-bar' },
            h('span', { className: 'ogr-barFill', style: { width: pct === null ? '0%' : `${pct}%` } }),
          ),
          h('div', { className: 'ogr-creditRow' },
            h('span', null, quotaUntil(w.resetsAt) || (w.found ? T.unknown : T.noDataShort)),
            h('span', null, w.found ? `${T.quotaTitle}` : T.noDataShort),
          ),
        )
      })
      return h('div', { className: 'ogr-sec' },
        h('div', { className: 'ogr-secHead' },
          h('span', { className: 'ogr-secLabel' }, T.quotaSectionTitle),
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: '10px', marginTop: '8px' } }, windows),
        data && data.error ? h('p', { className: 'ogr-hint', title: data.error }, data.error) : null,
      )
    }

    /**
     * The sidebar quota-entry switch, moved under the refresh schedule.
     *
     * It stays on this page rather than beside the balance it controls: the
     * balance now shares the log page, and a display control belongs with
     * the other display controls, not between the reader and the numbers.
     */
    function SidebarToggle() {
      useLocaleTick()
      const sidebarOn = useSidebarPref()
      const [saving, setSaving] = useState(false)
      const toggleSidebar = async () => {
        if (saving) return
        const next = !sidebarOn
        setSaving(true)
        setSidebarPref(next) // optimistic; reverted below on failure
        try {
          unwrap(await apiOf().setSidebar(next), 'setSidebar')
        } catch {
          setSidebarPref(sidebarOn)
        } finally {
          setSaving(false)
        }
      }
      return h('div', { className: 'ogr-entry' },
        h('div', { className: 'ogr-row' },
          h('span', { className: 'ogr-label' }, T.sidebarEntry),
          h('span', { className: 'ogr-switch-group' },
            h('span', { className: 'ogr-switch-copy' }, sidebarOn ? T.sidebarOn : T.sidebarOff),
            h('button', {
              className: 'ogr-switch', 'data-on': sidebarOn ? '1' : '0',
              role: 'switch', 'aria-checked': sidebarOn, 'aria-label': T.sidebarEntry,
              disabled: saving, onClick: toggleSidebar,
            }, h('span', { className: 'ogr-switch-thumb', 'aria-hidden': 'true' })),
          ),
        ),
        h('p', { className: 'ogr-hint', style: { margin: '6px 0 0' } }, T.sidebarHint),
      )
    }

    // ── NVIDIA tab ────────────────────────────────────────────────────────
    // One button, verdicts and latencies, nothing else. The page exists to
    // answer "which nvidia models work right now, and how fast" — not to
    // manage a subscription over time.

    /** Verdict → badge tone, shared by the table and the counters. */
    const NV_TONE = { ok: 'ok', dead: 'bad', slow: 'warn' }

    const nvApi = () => {
      if (!hostCtx) throw new Error('NVIDIA 面板：宿主上下文尚未就绪')
      const api = hostCtx.get('remote.nvprobe')
      if (!api || typeof api.status !== 'function') {
        throw new Error('NVIDIA 面板：宿主服务 remote.nvprobe 尚未挂载')
      }
      return api
    }

    /** Latency in a form the eye can compare at a glance. */
    const nvMs = (ms) => {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return '—'
      return n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`
    }

    /** An ISO instant as a short wall-clock stamp. */
    const nvWhen = (iso) => {
      if (!iso) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso)
      const today = new Date()
      const sameDay = d.getFullYear() === today.getFullYear()
        && d.getMonth() === today.getMonth()
        && d.getDate() === today.getDate()
      return sameDay
        ? d.toLocaleTimeString(T.locale, { hour: '2-digit', minute: '2-digit', hour12: false })
        : d.toLocaleString(T.locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    }

    const NV_LABEL = {
      ok: () => T.nvStateOk,
      dead: () => T.nvStateDead,
      slow: () => T.nvStateSlow,
    }

    function NvBadge({ kind }) {
      const label = NV_LABEL[kind] ? NV_LABEL[kind]() : T.nvStateSlow
      return h('span', { className: 'ogr-nvBadge', 'data-tone': NV_TONE[kind] || 'none' }, label)
    }

    /**
     * The whole NVIDIA page.
     *
     * No visibility flag of its own: the card renders the active tab only, so
     * mounting is the switch. A page that is not on screen is unmounted, and
     * an unmounted page polls nothing — a flag that is always `true` would
     * only pretend to be that guarantee.
     */
    function NvTab({ actRef, onBusy }) {
      const [data, setData] = useState({
        running: false, progress: null, models: [], lastRun: null,
        route: null, routeError: null,
        counts: { total: 0, ok: 0, dead: 0, slow: 0, inConfig: 0 },
      })
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const busyRef = useRef(false)
      /** Measured decode rate per model id, from the local usage ledger. */
      const [speeds, setSpeeds] = useState({})

      // A probe takes tens of seconds, so the table refreshes on a timer while
      // it runs and the page shows progress instead of a frozen list. The
      // ledger rides the same tick: it changes only when a real call finishes,
      // so 5s is already generous and no extra request is made for it.
      useEffect(() => {
        let stopped = false
        let timer = null
        let fails = 0
        const tick = async () => {
          if (stopped) return
          try {
            const snapshot = unwrap(await nvApi().status(), 'status')
            if (!stopped && snapshot) { setData(snapshot); fails = 0 }
          } catch (e) {
            // A failing poll doubles the wait instead of knocking every 5s.
            fails += 1
            if (!stopped && e && e.message) setError(e.message)
          }
          // The ledger is optional history ridden along on the same tick. It
          // has its own catch on purpose: a host whose route table predates
          // this method answers 404, and that must not turn the probe page
          // into an error page — the speed column simply stays "—".
          try {
            const ledger = unwrap(await apiOf().ledger(), 'ledger')
            if (!stopped && ledger && Array.isArray(ledger.models)) {
              const next = {}
              for (const row of ledger.models) {
                if (row && row.provider === NV_ROUTE && Number.isFinite(row.tps)) {
                  next[row.model] = row.tps
                }
              }
              setSpeeds((prev) => (sameKeys(prev, next) ? prev : next))
            }
          } catch {
            // No measured history available; the column reads as "—".
          }
          if (!stopped) {
            // A running probe stays fast: progress is the reason to be here.
            const base = busyRef.current ? 500 : 5000
            timer = window.setTimeout(tick, pollDelay(base, fails))
          }
        }
        void tick()
        return () => { stopped = true; if (timer) window.clearTimeout(timer) }
      }, [])

      const doProbe = async () => {
        if (busy || data.running) return
        setError('')
        setBusy(true)
        busyRef.current = true
        try {
          unwrap(await nvApi().refresh(), 'refresh')
        } catch (e) {
          setError(e.message)
        } finally {
          busyRef.current = false
          setBusy(false)
          // Pull the finished snapshot immediately instead of waiting a tick.
          try {
            const snapshot = unwrap(await nvApi().status(), 'status')
            if (snapshot) setData(snapshot)
          } catch {
            // The poller will pick it up.
          }
        }
      }

      const busyNow = busy || data.running
      const counts = data.counts || { total: 0, ok: 0, dead: 0, slow: 0, inConfig: 0 }
      const progress = data.progress
      const lastRun = data.lastRun
      const models = Array.isArray(data.models) ? data.models : []

      // Publish the action to the card header (see Panel) on every render, so
      // the button up there always calls the current closure; and report the
      // busy edge only when it changes, so the header is not re-rendered into
      // a loop.
      useEffect(() => { if (actRef) actRef.current = { run: doProbe, busy: busyNow } })
      useEffect(() => {
        if (!onBusy) return undefined
        onBusy(busyNow)
        return () => onBusy(false)
      }, [busyNow])

      const statusText = data.routeError
        ? data.routeError
        : error
          ? error
          : busyNow
            ? (progress && progress.total > 0
              ? T.nvProbing(progress.done, progress.total)
              : T.nvListing)
            : lastRun && !lastRun.error && counts.total > 0
              ? T.nvSummary(counts.ok, counts.total, counts.inConfig)
              : T.nvIdle

      return h('div', null,
        // The probe button moved up to the card header, where the log page's
        // refresh button already is. What stays here is the answer the button
        // produces: progress while it runs, the verdict summary once it is done.
        h('div', { className: 'ogr-nvAction' },
          h('span', {
            className: 'ogr-notice ogr-nvStatus',
            'data-tone': error || data.routeError ? 'error' : undefined,
          }, statusText),
        ),

        lastRun && lastRun.error
          ? h('div', { className: 'ogr-result-error', style: { marginTop: '8px' } }, lastRun.error)
          : null,

        // Counters: the one-line answer before the table.
        h('div', { className: 'ogr-nvStats' },
          h('span', { className: 'ogr-nvStat', 'data-tone': 'ok' }, `${T.nvStateOk} ${counts.ok}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'bad' }, `${T.nvStateDead} ${counts.dead}`),
          h('span', { className: 'ogr-nvStat', 'data-tone': 'warn' }, `${T.nvStateSlow} ${counts.slow}`),
          data.route
            ? h('span', { className: 'ogr-nvStat', 'data-tone': 'none' }, `${T.nvInCatalog} ${counts.inConfig}`)
            : null,
          lastRun && lastRun.at && !lastRun.error
            ? h('span', { className: 'ogr-meta', style: { marginLeft: 'auto' } },
              T.nvLastRun(nvWhen(lastRun.at), nvMs(lastRun.elapsedMs)))
            : null,
        ),

        // The table: model, verdict, latency, measured rate. The "why" column is
        // gone — a 400 that only names a rejected parameter told the reader
        // nothing they could act on, and the width it held now goes to the id.
        h('div', { className: 'ogr-nvTablewrap' },
          models.length === 0
            ? h('div', { className: 'ogr-nvEmpty' },
              data.routeError ? T.nvRouteUnavailable : T.nvEmpty)
            : h('table', { className: 'ogr-nvTable' },
              h('thead', null, h('tr', null,
                h('th', null, T.nvColModel),
                h('th', null, T.nvColState),
                h('th', { className: 'ogr-nvNum', title: T.nvColMs }, T.nvColMs),
                h('th', { className: 'ogr-nvNum', title: T.nvSpeedTip }, T.nvColSpeed),
              )),
              h('tbody', null, models.map((m) => {
                const tps = speeds[m.id]
                return h('tr', { key: m.id, 'data-kind': m.kind },
                  h('td', null, h('div', { className: 'ogr-nvId', title: m.id }, m.id,
                    m.inConfig ? null : h('span', { className: 'ogr-nvIdTag' }, T.nvNotInCatalog))),
                  h('td', null, h(NvBadge, { kind: m.kind })),
                  h('td', { className: 'ogr-nvNum', title: m.status ? `HTTP ${m.status}` : undefined }, nvMs(m.ms)),
                  // History, not this run: it is the weighted rate of real
                  // calls, so "—" means "never measured", never "measured slow".
                  h('td', {
                    className: 'ogr-nvNum ogr-nvRate',
                    title: tps === undefined ? T.nvSpeedTip : `${tps} ${T.usageColTps} · ${T.nvSpeedTip}`,
                  }, tps === undefined ? T.usageNone : tps),
                )
              })),
            ),
        ),
        h('p', { className: 'ogr-hint', style: { marginTop: '8px' } }, T.nvSpeedTip),
      )
    }

    /**
     * The hybrid page: combos, one inline form, two flags.
     *
     * No visibility flag of its own, like the NVIDIA page before it: only the
     * active tab is mounted, so mounting is the switch. And nothing here
     * polls. A combo is written by this page and by nothing else — every
     * mutation below re-reads the list on the way back — so a timer would
     * spend requests re-reading what the reader just wrote. What the page
     * cannot see changing (another DSH window, the hybrid_profile tool) shows
     * up on the next real action, the way a settings page behaves everywhere
     * else in the app.
     */
    function HybridPage({ formOpen, onFormToggle }) {
      useLocaleTick()
      /** Null until the first read; the host may not have the methods yet. */
      const [data, setData] = useState(null)
      /**
       * The form's draft. `null` means closed, because the panel hands down
       * `formOpen` and the header's button shares that state — so this only
       * holds what the open form is pointed at: a blank draft for "+ 新建",
       * or the row's values for 修改 (its `__original` names the row being
       * edited, which is how the host tells a rename from a new combo).
       */
      const [draft, setDraft] = useState(null)
      const [catalog, setCatalog] = useState({ state: 'idle', groups: [], error: '' })
      const [formError, setFormError] = useState('')
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)
      /** The row whose delete is waiting for the second click. */
      const [confirm, setConfirm] = useState('')
      /**
       * The two flags, kept apart from `data`.
       *
       * `data` is the host's snapshot and is never mutated optimistically: a
       * read still in flight would land on top of an optimistic value and
       * quietly undo it. The flags need to answer a click at once, so they
       * have their own state, synced from each snapshot and rolled back on a
       * refusal — the same contract the sidebar entry switch has.
       */
      const [flags, setFlags] = useState({ injectPrompt: true, exposeTool: true })
      const routesAsked = useRef(false)

      const read = async () => {
        try {
          const snapshot = unwrap(await hybApi().status(), 'status')
          if (snapshot) {
            setData(snapshot)
            setError('')
          }
        } catch (e) {
          // A host whose route table predates this namespace answers 404. The
          // page says so plainly instead of showing an empty list that reads
          // as "you have no combos" — the same lie the usage page refuses.
          const api = hostCtx ? hostCtx.get('remote.hybpanel') : null
          setData(api && typeof api.status === 'function' ? null : null)
          setError(e && e.message ? e.message : T.hybUnavailable)
        }
      }

      /**
       * The route catalog is fetched once, the first time a form opens.
       *
       * It is llm.listModels host-side, so a reader who never opens the form
       * never pays for it, and one who does pays for it once — not once per
       * keystroke, and not once per tab switch.
       */
      const loadRoutes = async () => {
        if (routesAsked.current) return
        routesAsked.current = true
        setCatalog((prev) => ({ ...prev, state: 'loading' }))
        try {
          const res = unwrap(await hybApi().routes(), 'routes')
          setCatalog({
            state: 'ready',
            groups: Array.isArray(res.groups) ? res.groups : [],
            error: res.error || '',
          })
        } catch (e) {
          // Without a catalog the three route fields stay free text, which is
          // what a first-time install of a new provider needs anyway.
          setCatalog({
            state: 'error', groups: [],
            error: e && e.message ? e.message : T.hybRoutesEmpty,
          })
        }
      }

      // One read on entry, then only after a mutation. No timer: see the note
      // on the function above.
      useEffect(() => { void read() }, [])

      // Each snapshot is the truth for the two flags; an optimistic flip is
      // held in `flags` only until the next snapshot overwrites it.
      useEffect(() => {
        if (!data) return undefined
        setFlags({
          injectPrompt: data.injectPrompt !== false,
          exposeTool: data.exposeTool !== false,
        })
      }, [data])

      // The header's "+ 新建" opens the form without naming a row, so the page
      // turns that into a blank draft here and pulls the catalog along. A
      // row's 修改 names one and calls openForm, which lands on the same state.
      useEffect(() => {
        if (!formOpen || draft) return
        setDraft({
          name: '', title: '', description: '', mode: 'plan-then-execute',
          planner: { provider: '', model: '', reasoningEffort: '' },
          executor: { provider: '', model: '', reasoningEffort: '' },
          reviewer: { provider: '', model: '', reasoningEffort: '' },
          instructions: '',
          __original: '',
        })
        setFormError('')
        void loadRoutes()
      }, [formOpen, draft])

      const openForm = (profile) => {
        if (!formOpen) onFormToggle(true)
        setDraft(profile
          ? {
            name: profile.name,
            title: profile.title || '',
            description: profile.description || '',
            mode: profile.mode === 'plan-execute-review' ? 'plan-execute-review' : 'plan-then-execute',
            planner: { provider: '', model: '', reasoningEffort: '' },
            executor: { provider: '', model: '', reasoningEffort: '' },
            reviewer: { provider: '', model: '', reasoningEffort: '' },
            instructions: '',
            __original: profile.name,
          }
          : {
            name: '', title: '', description: '', mode: 'plan-then-execute',
            planner: { provider: '', model: '', reasoningEffort: '' },
            executor: { provider: '', model: '', reasoningEffort: '' },
            reviewer: { provider: '', model: '', reasoningEffort: '' },
            instructions: '',
            __original: '',
          })
        setFormError('')
        setConfirm('')
        void loadRoutes()
      }

      const closeForm = () => {
        if (formOpen) onFormToggle(false)
        setDraft(null)
        setFormError('')
      }

      const patch = (key, value) => setDraft((prev) => ({ ...prev, [key]: value }))
      const patchRoute = (kind, field, value) => setDraft((prev) => ({
        ...prev,
        [kind]: { ...(prev[kind] || {}), [field]: value },
      }))

      const doSave = async () => {
        if (saving) return
        setSaving(true)
        setFormError('')
        try {
          const res = hybResult(await hybApi().save(draft), 'save')
          // The host validates: a duplicate name, a missing planner and a
          // review mode with no reviewer all come back here, thrown by
          // hybResult. They are shown on the form, because that is where the
          // reader can fix them.
          setDraft(null)
          if (formOpen) onFormToggle(false)
          await read()
        } catch (e) {
          setFormError(e && e.message ? e.message : String(e))
        } finally {
          setSaving(false)
        }
      }

      const doRemove = async (name) => {
        if (saving) return
        setSaving(true)
        setError('')
        try {
          const res = hybResult(await hybApi().remove(name), 'remove')
          setConfirm('')
          await read()
        } catch (e) {
          setError(e && e.message ? e.message : String(e))
        } finally {
          setSaving(false)
        }
      }

      const doSetActive = async (name) => {
        if (saving) return
        setSaving(true)
        setError('')
        try {
          const res = hybResult(await hybApi().setActive(name), 'setActive')
          await read()
        } catch (e) {
          setError(e && e.message ? e.message : String(e))
        } finally {
          setSaving(false)
        }
      }

      // Optimistic, like the sidebar switch: the flag answers the click at
      // once, and a host refusal rolls it back rather than leaving a control
      // that says one thing while the host does another.
      const doSetFlags = async (next) => {
        if (saving) return
        const previous = flags
        setFlags(next)
        setError('')
        try {
          // Both flags are positional, by the gateway's index mapping.
          const res = hybResult(await hybApi().setFlags(next.injectPrompt, next.exposeTool), 'setFlags')
          // The host echoes both values, so the switch agrees with what the
          // host actually stored rather than with what was asked for.
          setFlags({
            injectPrompt: res.injectPrompt !== false,
            exposeTool: res.exposeTool !== false,
          })
        } catch (e) {
          setFlags(previous)
          setError(e && e.message ? e.message : String(e))
        } finally {
          setSaving(false)
        }
      }

      // A host that has not reloaded its manifest answers every method with a
      // transport error. The page names that instead of printing an empty
      // list, which would read as "you have no combos yet".
      if (error && !data) {
        return h('div', { className: 'ogr-nvEmpty', title: error }, T.hybUnavailable)
      }

      const status = data || { profiles: [], active: '', injectPrompt: true, exposeTool: true }
      const profiles = Array.isArray(status.profiles) ? status.profiles : []
      const activeName = status.active || ''
      const prefix = status.route && status.route.modelPrefix ? status.route.modelPrefix : 'hybrid/'

      const chainStep = (role, row, key) => h('span', {
        key, className: 'ogr-hybChainVal', 'data-unset': row.set ? '0' : '1',
      }, `${role} ${row.set ? row.text : T.hybUnset}`)

      /**
       * One route as {set,text} from the host's summary.
       *
       * `profileSummary` reports executor and reviewer with an explicit
       * boolean, but planner with a label alone — the host requires it, so
       * there is nothing to ask. That label is `routeLabel`'s unset sentinel
       * when it is empty, so the check compares against that exact string
       * rather than trusting "non-empty" to mean "configured".
       */
      const routeOf = (profile, kind) => {
        const value = profile[kind] || ''
        const set = kind === 'planner'
          ? !!value && value !== HYB_UNSET_LABEL
          : kind === 'executor'
            ? profile.hasExecutor
            : profile.hasReviewer
        return { set, text: value }
      }

      const list = h('div', { className: 'ogr-hybList' },
        profiles.length === 0
          ? h('div', { className: 'ogr-hybEmptyState' },
            h('div', null, T.hybEmpty),
            h('div', { className: 'ogr-hybHint', style: { marginTop: '4px' } }, T.hybEmptyHint))
          : profiles.map((p) => h('div', {
            key: p.name, className: 'ogr-hybRow',
            'data-active': p.name === activeName ? '1' : '0',
            'data-confirm': confirm === p.name ? '1' : '0',
          },
            h('div', { className: 'ogr-hybTop' },
              h('span', { className: 'ogr-hybName' }, p.title || p.name),
              h('span', { className: 'ogr-hybId' }, `${prefix}${p.name}`),
              p.name === activeName
                ? h('span', { className: 'ogr-hybActive' }, T.hybActive)
                : null,
              h('span', { className: 'ogr-hybMode' }, p.mode === 'plan-execute-review' ? T.hybModePlanReview : T.hybModePlan),
              h('span', { className: 'ogr-hybActions' },
                h('button', {
                  type: 'button', className: 'ogr-btn',
                  disabled: saving || p.name === activeName,
                  title: T.hybActive,
                  onClick: () => void doSetActive(p.name),
                }, T.hybSetActive),
                h('button', {
                  type: 'button', className: 'ogr-btn',
                  disabled: saving, onClick: () => openForm(p),
                }, T.hybEdit),
                h('button', {
                  type: 'button', className: 'ogr-btn',
                  disabled: saving, onClick: () => setConfirm(confirm === p.name ? '' : p.name),
                }, T.hybDelete),
              ),
            ),
            // Three routes in one line: planner → executor → reviewer. An
            // unset step keeps its place so a broken chain is visible as a
            // gap rather than as a shorter chain.
            h('div', { className: 'ogr-hybChain' },
              chainStep(T.hybPlanner, routeOf(p, 'planner'), 'pl'),
              h('span', { key: 'a1', className: 'ogr-hybArrow' }, '→'),
              chainStep(T.hybExecutor, routeOf(p, 'executor'), 'exe'),
              h('span', { key: 'a2', className: 'ogr-hybArrow' }, '→'),
              chainStep(T.hybReviewer, routeOf(p, 'reviewer'), 'rev'),
            ),
            confirm === p.name
              ? h('div', { className: 'ogr-hybConfirm' },
                h('span', null, T.hybDeleteAsk(p.name)),
                h('button', {
                  type: 'button', className: 'ogr-btn ogr-btn-primary',
                  disabled: saving, onClick: () => void doRemove(p.name),
                }, T.hybDeleteYes),
                h('button', {
                  type: 'button', className: 'ogr-btn',
                  onClick: () => setConfirm(''),
                }, T.hybDeleteNo))
              : null,
            p.description && confirm !== p.name
              ? h('div', { className: 'ogr-hybHint' }, p.description)
              : null,
          )),
      )

      const routes = catalog || { groups: [], error: '' }
      // The list's own hint names the fallback: when the host hands back no
      // catalog the three route fields stay free text, and the reader should
      // know that is a choice rather than an omission.
      /** The catalog grouped by provider, for the three route fields. */
      const providers = Array.isArray(routes.groups)
        ? routes.groups.filter((g) => g && g.provider).map((g) => ({
          provider: g.provider,
          models: Array.isArray(g.models) ? g.models : [],
        }))
        : []

      const routeField = (kind, label) => {
        const route = draft[kind] || {}
        const picked = providers.filter((g) => g.provider === route.provider)
        // The catalog decides the candidates; without one (or with the
        // provider not yet picked) the field stays free text, which is what
        // a first-time install of a new provider needs anyway.
        const options = picked.length > 0
          ? picked[0].models
          : providers.flatMap((g) => g.models)
        const ids = []
        for (const m of options) {
          const id = m && m.id ? String(m.id) : ''
          if (id && !ids.includes(id)) ids.push(id)
        }
        return h('div', { key: kind, className: 'ogr-hybRouteRow' },
          h('div', { className: 'ogr-hybRouteHead' },
            h('span', { className: 'ogr-hybLabel' }, label),
          ),
          h('div', { className: 'ogr-hybRouteFields' },
            h('input', {
              className: 'ogr-hybInput', list: `hyb-${kind}-providers`,
              'aria-label': `${label} · ${T.hybFieldProvider}`,
              value: route.provider || '', placeholder: T.hybFieldProvider,
              onChange: (e) => patchRoute(kind, 'provider', e.target.value),
            }),
            h('input', {
              className: 'ogr-hybInput', list: `hyb-${kind}-models`,
              'aria-label': `${label} · ${T.hybFieldModel}`,
              value: route.model || '', placeholder: T.hybFieldModel,
              onChange: (e) => patchRoute(kind, 'model', e.target.value),
            }),
            h('input', {
              className: 'ogr-hybInput',
              'aria-label': `${label} · ${T.hybFieldEffort}`,
              value: route.reasoningEffort || '', placeholder: T.hybFieldEffort,
              onChange: (e) => patchRoute(kind, 'reasoningEffort', e.target.value),
            }),
          ),
          h('datalist', { id: `hyb-${kind}-providers` },
            providers.map((g) => h('option', { key: g.provider, value: g.provider }))),
          h('datalist', { id: `hyb-${kind}-models` },
            ids.map((id) => h('option', { key: id, value: id }))),
        )
      }

      // The form is drawn where the reader can see it, not behind a click on the
      // header: the header button opens it, but editing a row below opens it too.
      const form = formOpen && draft
        ? h('div', { className: 'ogr-hybForm' },
        h('div', { className: 'ogr-hybFormGrid' },
          h('div', { className: 'ogr-hybField' },
            h('span', { className: 'ogr-hybLabel' }, T.hybFieldName),
            h('input', {
              className: 'ogr-hybInput', value: draft.name,
              'aria-label': T.hybFieldName, placeholder: T.hybNamePlaceholder,
              onChange: (e) => patch('name', e.target.value),
            }),
          ),
          h('div', { className: 'ogr-hybField' },
            h('span', { className: 'ogr-hybLabel' }, T.hybFieldTitle),
            h('input', {
              className: 'ogr-hybInput', value: draft.title,
              'aria-label': T.hybFieldTitle,
              onChange: (e) => patch('title', e.target.value),
            }),
          ),
          h('div', { className: 'ogr-hybField' },
            h('span', { className: 'ogr-hybLabel' }, T.hybFieldDesc),
            h('input', {
              className: 'ogr-hybInput', value: draft.description,
              'aria-label': T.hybFieldDesc,
              onChange: (e) => patch('description', e.target.value),
            }),
          ),
          h('div', { className: 'ogr-hybField' },
            h('span', { className: 'ogr-hybLabel' }, T.hybFieldMode),
            h('div', { className: 'ogr-hybModes' },
              ['plan-then-execute', 'plan-execute-review'].map((mode) => h('label', {
                key: mode, className: 'ogr-hybModeOpt',
              },
                h('input', {
                  type: 'radio', name: 'hyb-mode', value: mode,
                  checked: draft.mode === mode,
                  onChange: () => patch('mode', mode),
                }),
                mode === 'plan-execute-review' ? T.hybModePlanReview : T.hybModePlan)),
            ),
          ),
        ),
        h('div', { className: 'ogr-hybRoutes' },
          routeField('planner', T.hybFieldPlanner),
          routeField('executor', T.hybFieldExecutor),
          routeField('reviewer', T.hybFieldReviewer),
          h('div', { className: 'ogr-hybHint' }, T.hybModePlanHint),
        ),
        routes.error ? h('p', { className: 'ogr-hybError' }, T.hybRoutesError(routes.error)) : null,
        h('div', { className: 'ogr-hybField' },
          h('span', { className: 'ogr-hybLabel' }, T.hybFieldInstructions),
          h('textarea', {
            className: 'ogr-hybText', rows: 4, value: draft.instructions,
            placeholder: T.hybInstructionsPlaceholder,
            onChange: (e) => patch('instructions', e.target.value),
          }),
        ),
        // The host's verdict goes on the form, not into a toast that
        // disappears: a rejected save is a sentence the reader must act on.
        formError ? h('p', { className: 'ogr-hybError' }, formError) : null,
        h('div', { className: 'ogr-hybSave' },
          h('button', {
            type: 'button', className: 'ogr-btn ogr-btn-primary',
            disabled: saving, onClick: () => void doSave(),
          }, saving ? T.hybSaving : T.hybSave),
          h('button', {
            type: 'button', className: 'ogr-btn', disabled: saving, onClick: closeForm,
          }, T.hybCancel),
        ),
      )
        : null

      // The two flags are their own block below the list: they change how a
      // combo behaves in a conversation, not what the combos are.
      const flagsBlock = h('div', { className: 'ogr-hybRow', style: { marginTop: '10px' } },
        h('div', { className: 'ogr-hybFlags' },
          h('div', { className: 'ogr-hybFlag' },
            h('span', { className: 'ogr-hybLabel' }, T.hybFlagInject),
            h(SwitchControl, {
              value: flags.injectPrompt,
              onChange: () => void doSetFlags({
                injectPrompt: !flags.injectPrompt,
                exposeTool: flags.exposeTool,
              }),
              label: T.hybFlagInject, onText: T.autoOn, offText: T.autoOff,
            }),
          ),
          h('p', { className: 'ogr-hybHint' }, T.hybFlagInjectHint),
          h('div', { className: 'ogr-hybFlag' },
            h('span', { className: 'ogr-hybLabel' }, T.hybFlagTool),
            h(SwitchControl, {
              value: flags.exposeTool,
              onChange: () => void doSetFlags({
                injectPrompt: flags.injectPrompt,
                exposeTool: !flags.exposeTool,
              }),
              label: T.hybFlagTool, onText: T.autoOn, offText: T.autoOff,
            }),
          ),
          h('p', { className: 'ogr-hybHint' }, T.hybFlagToolHint),
          error ? h('p', { className: 'ogr-hybError', title: error }, error) : null,
        ),
      )

      return h('div', null,
        // The list carries its own heading and count: "how many combos do I
        // have" is answered before any of them is read.
        h('div', { className: 'ogr-sec' },
          h('div', { className: 'ogr-secHead' },
            h('span', { className: 'ogr-secLabel' }, T.hybListTitle),
            h('span', { className: 'ogr-count' }, T.hybCount(profiles.length)),
          ),
          catalog && catalog.state === 'loading'
            ? h('div', { className: 'ogr-hybEmptyState' }, T.hybRoutesLoading)
            : null,
          list,
          h('p', { className: 'ogr-hybHint', style: { marginTop: '8px' } }, T.hybChainHint),
        ),
        form,
        flagsBlock,
      )
    }

    /**
     * The usage page.
     *
     * Two routes, one ledger: the host records every call that goes through
     * either route (the `llm/stream` wrapper in index.js), so this page
     * answers "what did I actually spend, and how fast is each model" without
     * spending anything itself — no request on this page ever reaches an
     * upstream. Probes are excluded by construction, so the numbers below are
     * conversation traffic and nothing synthetic.
     */
    function UsagePage() {
      useLocaleTick()
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [tip, setTip] = useState(null)
      /** Which span the bar chart draws: this day's hours, recent days, weeks. */
      const [range, setRange] = useState('day')

      // Only the visible tab polls — it is mounted, and nothing else is. 20s is
      // generous for a page whose numbers move when a reply finishes, not when
      // a second passes.
      useEffect(() => {
        let stopped = false
        let timer = null
        let fails = 0
        const tick = async () => {
          if (stopped) return
          try {
            const snapshot = unwrap(await apiOf().ledger(), 'ledger')
            if (!stopped && snapshot) {
              setData(snapshot)
              setError('')
              fails = 0
            }
          } catch (e) {
            fails += 1
            if (!stopped && e && e.message) setError(e.message)
          }
          if (!stopped) timer = window.setTimeout(tick, pollDelay(20_000, fails))
        }
        void tick()
        return () => { stopped = true; if (timer) window.clearTimeout(timer) }
      }, [])

      // Error first, empty second, and the two never compete: an unreadable
      // ledger is not an empty ledger. Without this order a host that is down
      // while an old (or empty) snapshot is in hand reads as "you have not
      // used anything", which is a different and much quieter lie.
      if (error && (!data || !data.hasData)) {
        // A host that has not reloaded its Remote route table answers this
        // method with a transport 404. Saying so plainly beats printing the
        // raw status line: the manifest is right, the process is stale.
        return h('div', { className: 'ogr-nvEmpty', title: error }, T.usageUnavailable)
      }
      if (!data || !data.hasData) {
        return h('div', { className: 'ogr-nvEmpty' }, T.usageEmpty)
      }

      // Declared before any render tree is built: a handler reference evaluated
      // while the tree is constructed would read these before they exist.
      const showTip = (event, node) => setTip({ x: event.clientX, y: event.clientY, node })
      const hideTip = () => setTip(null)

      const grand = data.grand
      // Route cards are derived from the ledger's own rows, so the page does
      // not guess which routes exist: `hybrid` appears the moment a combo is
      // used, and so does any future one. A route with no row yet still gets
      // a card — "you have one but have not used it" reads differently from
      // "the page does not know that route".
      const ledgerRows = Array.isArray(data.providers) ? data.providers : []
      const byProvider = (id) => ledgerRows.find((p) => p.id === id) || null
      const routeIds = [...ROUTE_IDS]
      for (const row of ledgerRows) {
        if (row && row.id && !routeIds.includes(row.id)) routeIds.push(row.id)
      }

      // Route cards first: "which of my routes is doing the work" is the
      // question this page exists to answer, so it is answered before the
      // numbers that need a second look.
      const routeCards = routeIds.map((id) => {
        const row = byProvider(id)
        const tokens = row ? row.input + row.output : 0
        return h('div', {
          key: id, className: 'ogr-route', 'data-route': id, 'data-empty': row ? '0' : '1',
        },
          h('span', { className: 'ogr-routeName' }, routeName(id)),
          h('span', { className: 'ogr-routeVal' }, row ? fmtCount(row.calls) : T.usageNone),
          h('span', { className: 'ogr-routeSub' },
            row
              ? `${fmtK(tokens)} token${row.tps === null ? '' : ` · ${row.tps} ${T.usageColTps}`}`
              : T.usageEmpty),
          // The hybrid route is the one whose numbers need explaining: without
          // this line a reader sees the same tokens twice and cannot tell.
          id === HYB_ROUTE
            ? h('span', { className: 'ogr-hybHint', style: { marginTop: '2px' } }, T.usageRouteHybridNote)
            : null,
        )
      })

      // No "failed today" card: on a page whose job is "what did I spend", a
      // failure count invites the wrong question. The per-model table still
      // carries it, where a number can be acted on.
      const statCards = [
        {
          label: T.usageStatTokens,
          value: fmtK(grand.input + grand.output),
          sub: `${T.usageStatIn(fmtK(grand.input))}${grand.reasoning > 0 ? ` · ${T.usageStatThink(fmtK(grand.reasoning))}` : ''}`,
        },
        { label: T.usageStatRequests, value: fmtCount(grand.calls), sub: T.usageRange(todayCalls(data), grand.calls) },
        // One rate for the machine, not one route's: the host hands over the
        // combined decode totals so this is weighted across both.
        { label: T.usageStatTps, value: rateLabel(grand.tps), sub: null },
        { label: T.usageStatTtft, value: msLabel(worstTtft(ledgerRows)), sub: null },
      ].map((card) => h('div', { key: card.label, className: 'ogr-statCard' },
        h('span', { className: 'ogr-statLabel' }, card.label),
        h('span', { className: 'ogr-statValue' }, card.value),
        card.sub ? h('span', { className: 'ogr-statSub' }, card.sub) : null,
      ))

      const bars = usageBars(data, range)
      const chart = h('div', { className: 'ogr-sec' },
        h('div', { className: 'ogr-secHead' },
          h('span', { className: 'ogr-secLabel' }, T.usageChartTitle),
          h('span', { className: 'ogr-seg', role: 'group', 'aria-label': T.usageChartTitle },
            [['hour', T.usageChartHour], ['day', T.usageChartDay], ['week', T.usageChartWeek]]
              .map(([id, label]) => h('button', {
                key: id, type: 'button', className: 'ogr-segBtn',
                'data-active': range === id ? '1' : '0',
                'aria-pressed': range === id,
                onClick: () => setRange(id),
              }, label)),
          ),
        ),
        h('div', { className: 'ogr-count' }, bars.rangeLabel),
        h('div', { className: 'ogr-chart', role: 'img', 'aria-label': bars.rangeLabel },
          bars.items.map((item) => h('div', {
            key: item.key, className: 'ogr-chartCol',
            'data-zero': item.total > 0 ? '0' : '1',
            'data-peak': item.peak ? '1' : undefined,
            title: item.title,
            onMouseEnter: item.tip ? (event) => showTip(event, item.tip) : undefined,
            onMouseLeave: item.tip ? hideTip : undefined,
          },
            h('div', { className: 'ogr-chartTrack' },
              h('div', {
                className: 'ogr-chartFill',
                style: { height: item.total > 0 ? `${Math.max(1.5, (item.total / bars.max) * 100)}%` : '0%' },
              })),
            h('div', { className: 'ogr-chartLabel' }, item.label),
          )),
        ),
        h('p', { className: 'ogr-hint', style: { marginTop: '6px' } }, T.usageChartHint),
      )

      const models = (Array.isArray(data.models) ? data.models : []).slice(0, 60)
      const table = models.length === 0
        ? null
        : h('div', { className: 'ogr-uWrap' },
          h('table', { className: 'ogr-uTable' },
            h('thead', null, h('tr', null,
              h('th', null, T.usageColModel),
              h('th', null, T.usageColRoute),
              h('th', { className: 'ogr-num' }, T.usageColCalls),
              h('th', { className: 'ogr-num' }, T.usageColTokens),
              h('th', { className: 'ogr-num' }, T.usageColTtft),
              h('th', { className: 'ogr-num' }, T.usageColTps),
              h('th', { className: 'ogr-num' }, T.usageColFail),
            )),
            h('tbody', null, models.map((row) => h('tr', { key: row.id },
              h('td', null, h('div', { className: 'ogr-uName', title: row.id }, row.model)),
              h('td', null, routeName(row.provider)),
              h('td', { className: 'ogr-num' }, fmtCount(row.calls)),
              h('td', { className: 'ogr-num' }, fmtK(row.input + row.output)),
              h('td', { className: 'ogr-num' }, msLabel(row.avgTtft)),
              h('td', { className: 'ogr-num', title: row.tps === null ? T.usageTpsNone : undefined },
                rateLabel(row.tps)),
              h('td', { className: 'ogr-num' }, row.failed === 0 ? T.usageNone : fmtCount(row.failed)),
            ))),
          ))

      return h('div', null,
        error ? h('p', { className: 'ogr-hint', title: error }, error) : null,
        h('div', { className: 'ogr-sec' },
          h('div', { className: 'ogr-secHead' },
            h('span', { className: 'ogr-secLabel' }, T.usageRouteTitle),
            h('span', { className: 'ogr-count' }, T.usageRange(todayCalls(data), grand.calls)),
          ),
          h('div', { className: 'ogr-routes' }, routeCards),
        ),
        h('div', { className: 'ogr-statGrid' }, statCards),
        chart,
        table === null
          ? null
          : h('div', { className: 'ogr-sec' },
            h('div', { className: 'ogr-secHead' },
              h('span', { className: 'ogr-secLabel' }, T.usageModelTitle),
              h('span', { className: 'ogr-count' }, fmtCount(models.length)),
            ),
            table),
        h('p', { className: 'ogr-hint', style: { marginTop: '12px' } }, T.usageScope),
        tip ? h('div', {
          className: 'ogr-tip', role: 'tooltip', style: tipPointStyle(tip),
        }, tip.node) : null,
      )
    }

    /** Legend-free: the bar chart's scale is its own height. */
    /**
     * Position a hover card next to the pointer, flipping near the viewport
     * edges. A 24-bar chart is ~29px per column, so a card anchored to the bar
     * would cross the whole chart to point at its subject.
     */
    function tipPointStyle(point) {
      const width = 230
      const height = 190
      const viewWidth = typeof window === 'undefined' ? 0 : window.innerWidth
      const viewHeight = typeof window === 'undefined' ? 0 : window.innerHeight
      const left = viewWidth > 0 && point.x + 16 + width > viewWidth ? point.x - 16 - width : point.x + 16
      const top = viewHeight > 0 && point.y + 16 + height > viewHeight ? point.y - 16 - height : point.y + 16
      return { left: Math.max(8, left), top: Math.max(8, top) }
    }

    /** Rows of one hover card: title, then the totals that explain the bar. */
    function tipRows(label, rows) {
      return h('div', null,
        h('div', { className: 'ogr-tipName' }, label),
        h('div', { className: 'ogr-tipSep' }),
        rows.map((row, index) => h('div', { key: index, className: 'ogr-tipRow' },
          h('span', null, row[0]), h('span', null, row[1]))),
      )
    }

    /** `YYYY-MM-DD` → `MM/DD`, for an axis label that must fit one column. */
    const shortDate = (day) => day.slice(5).replace('-', '/')

    /** Local calendar day `back` days before today, as `YYYY-MM-DD`. */
    const dayOffset = (back) => {
      const d = new Date()
      d.setDate(d.getDate() - back)
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const day = String(d.getDate()).padStart(2, '0')
      return `${d.getFullYear()}-${m}-${day}`
    }

    /**
     * The routes this plugin's own ledger watches, in the order a card list
     * reads. Kept beside the constants rather than rebuilt per render: the
     * usage page, the chart tooltips and the per-model table all need the same
     * three names in the same order.
     */
    const ROUTE_IDS = [ROUTE_OG, NV_ROUTE, HYB_ROUTE]

    /**
     * One route id in the reader's language.
     *
     * Module scope on purpose: `usageBars` (the chart's hover cards) reads it
     * too, and a helper the tooltips and the cards must agree on cannot live
     * inside one of them. An id this build does not know keeps its raw name,
     * so a route added by a newer host is visible rather than blank.
     */
    const routeName = (id) => (id === ROUTE_OG ? T.usageRouteOg
      : id === NV_ROUTE ? T.usageRouteNv
        : id === HYB_ROUTE ? T.usageRouteHybrid
          : id)

    /**
     * The bars for one range, as { items, max, rangeLabel }.
     *
     * Height is relative to the busiest bar in the visible span, so a quiet
     * week still shows shape; the exact number lives in the hover card rather
     * than on the axis, where 24 labels would not fit anyway.
     */
    function usageBars(data, range) {
      const splitRows = (total, providers) => {
        const rows = [[T.usageColTokens, fmtK(total)]]
        for (const id of Object.keys(providers || {})) {
          rows.push([
            routeName(id),
            `${fmtK(providers[id].input + providers[id].output)} · ${fmtCount(providers[id].calls)}`,
          ])
        }
        return rows
      }
      const finish = (items, rangeLabel) => {
        const max = items.reduce((peak, item) => Math.max(peak, item.total), 0)
        const peakKey = items.find((item) => item.total === max && max > 0)?.key
        return {
          max: max > 0 ? max : 1,
          rangeLabel,
          items: items.map((item) => ({
            ...item,
            peak: item.key === peakKey,
            // A bar with traffic earns the full label plus its total; a zero
            // bar earns only its date, so the native tooltip never claims a
            // number that was not measured.
            title: item.total > 0 ? `${item.title} · ${fmtK(item.total)} token` : shortDate(item.title || ''),
            tip: item.total > 0 ? tipRows(item.title, splitRows(item.total, item.providers)) : null,
          })),
        }
      }

      /**
       * A fixed number of calendar-aligned buckets ending today.
       *
       * Padding matters: a time axis that silently starts at the first day
       * with traffic makes "I only used it twice last week" look like "I
       * started last week". A bucket with no tokens is a zero bar, which is
       * the truth, not a gap.
       */
      const paddedDays = (count, pick) => {
        const out = []
        for (let back = count - 1; back >= 0; back -= 1) {
          const day = dayOffset(back)
          const hit = pick(day)
          out.push(hit ?? {
            key: day, label: shortDate(day), title: day, total: 0,
            providers: {},
          })
        }
        return out
      }

      if (range === 'hour') {
        const hours = Array.isArray(data.hours) ? data.hours : []
        return finish(hours.map((entry) => ({
          key: `h${entry.hour}`,
          label: entry.hour % 6 === 0 ? String(entry.hour) : '',
          total: entry.total,
          providers: entry.providers,
          title: `${entry.day} ${String(entry.hour).padStart(2, '0')}:00`,
        })), T.usageChartRangeHour(hours[0]?.day ?? data.day))
      }

      if (range === 'week') {
        // Eight whole weeks ending today, aggregated from the day buckets.
        // Each bucket is a rolling 7-day window, so the last bar always covers
        // a full week rather than a partial one that reads as a collapse.
        // Same guard as `hours` below: a malformed ledger payload must blank
        // the chart, not throw while the page is being built.
        const byDay = new Map([...(Array.isArray(data.days) ? data.days : [])]
          .sort((a, b) => a.day.localeCompare(b.day))
          .map((day) => [day.day, day]))
        const weeks = []
        for (let back = 0; back < 8; back += 1) {
          const slice = []
          for (let d = back * 7 + 6; d >= back * 7; d -= 1) slice.push(byDay.get(dayOffset(d)))
          const total = slice.reduce((sum, day) => sum + (day ? day.total : 0), 0)
          const providers = {}
          for (const day of slice) {
            for (const [id, row] of Object.entries(day?.providers ?? {})) {
              const acc = providers[id] ?? { input: 0, output: 0, calls: 0 }
              acc.input += row.input
              acc.output += row.output
              acc.calls += row.calls
              providers[id] = acc
            }
          }
          const last = dayOffset(back * 7)
          const first = dayOffset(back * 7 + 6)
          weeks.push({
            key: `w${first}`, total, providers,
            title: `${first} → ${last}`, label: shortDate(last),
          })
        }
        return finish(weeks.reverse(), T.usageChartRangeWeek)
      }

      const days = [...(Array.isArray(data.days) ? data.days : [])]
        .sort((a, b) => a.day.localeCompare(b.day))
      const byDay = new Map(days.map((day) => [day.day, day]))
      return finish(paddedDays(14, (day) => {
        const hit = byDay.get(day)
        return hit
          ? { key: hit.day, total: hit.total, providers: hit.providers, title: hit.day, label: shortDate(hit.day) }
          : null
      }), T.usageChartRangeDay)
    }

    /** Calls recorded today across both routes. */
    function todayCalls(data) {
      // Defensive like every other field of this payload: `days` is the one
      // array this page reads three times, and a ledger written by another
      // version of the host may not carry it at all.
      const days = Array.isArray(data.days) ? data.days : []
      const today = days.find((d) => d.day === data.day)
      if (!today) return 0
      const providers = today.providers || {}
      return Object.keys(providers).reduce((sum, id) => sum + providers[id].calls, 0)
    }

    /** Worst (slowest) mean first-token time among the routes that have one. */
    function worstTtft(providers) {
      const values = providers.map((p) => p.avgTtft).filter((v) => Number.isFinite(v))
      return values.length === 0 ? null : Math.max(...values)
    }

    const rateLabel = (v) => (Number.isFinite(v) ? v : T.usageNone)
    const msLabel = (v) => (Number.isFinite(v) ? `${v} ms` : T.usageNone)

    /** 1.2k / 12.3k / 4.5M — a card value must stay one line at any size. */
    function fmtK(n) {
      const value = Number(n)
      if (!Number.isFinite(value)) return '0'
      if (value < 1000) return String(Math.round(value))
      if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`
      return `${(value / 1_000_000).toFixed(1)}M`
    }

    /** Group separators for request counts, where the exact number matters. */
    function fmtCount(n) {
      const value = Number(n)
      if (!Number.isFinite(value)) return T.usageNone
      return Math.round(value).toLocaleString(T.locale)
    }


    function Panel() {
      useLocaleTick()
      const [schedule, setSchedule] = useState(DEFAULT_SCHEDULE)
      const [status, setStatus] = useState({
        running: false, progress: null, lastResult: null, schedule: null, session: null,
      })
      const [logs, setLogs] = useState([])
      const [error, setError] = useState('')
      // Set when the status poll has given up on an unreachable host. It is
      // separate from `error` (one user action failed) because the fix is
      // different: the whole panel is blind, and it needs a retry, not a
      // different action.
      const [pollError, setPollError] = useState('')
      // Bumping this re-arms the status poll after a give-up. An explicit
      // number rather than a callback ref keeps the effect's contract simple:
      // dep changed → cleanup (cancels the dead timer) → fresh poll.
      const [pollKick, setPollKick] = useState(0)
      const [intervalEditing, setIntervalEditing] = useState(false)
      const [intervalDraft, setIntervalDraft] = useState(String(DEFAULT_SCHEDULE.intervalMin))
      const [tab, setTab] = useState('log')
      // The NVIDIA page publishes its probe here so the button can live in the
      // card header (the slot the log page's refresh button occupies). The
      // function crosses through a ref — it changes identity every render —
      // while only the boolean crossing into state can trigger a re-render, so
      // no loop is possible.
      const nvAct = useRef(null)
      const [nvBusy, setNvBusy] = useState(false)
      /**
       * Whether the hybrid page's new-combo form is open.
       *
       * Client state, not host state: opening a form spends no request and
       * reaches no host, so it lives here and nowhere else — and it survives a
       * tab switch the way an open form does in every other settings card.
       */
      const [hybForm, setHybForm] = useState(false)

      const logRef = useRef(null)
      const stickToBottomRef = useRef(true)
      const cursorRef = useRef(0)
      const epochRef = useRef(0)
      const runningRef = useRef(false)
      const sigRef = useRef('')
      const localEditUntil = useRef(0)

      // Incremental status poll. While a refresh runs we poll fast; otherwise
      // every 3s (6s when the window is hidden) and skip re-renders when the
      // signature is unchanged. Repeated failures back off and, past
      // POLL_FAIL_LIMIT, stop: a host that is gone must not be called every
      // few seconds until the window is closed, and the panel must say so
      // instead of sitting on "idle" forever.
      useEffect(() => {
        let stopped = false
        let timer = null
        let fails = 0
        const tick = async () => {
          if (stopped) return
          try {
            const api = apiOf()
            const snapshot = unwrap(await api.status(cursorRef.current, epochRef.current), 'status')
            if (!stopped && snapshot) {
              // The host answers again after a give-up: the retry succeeded.
              if (pollError) setPollError('')
              runningRef.current = snapshot.running === true
              const sig = JSON.stringify({
                r: snapshot.running,
                p: snapshot.progress,
                at: snapshot.lastResult && snapshot.lastResult.at,
                ok: snapshot.lastResult && snapshot.lastResult.ok,
                c: snapshot.lastResult && snapshot.lastResult.count,
                e: snapshot.lastResult && snapshot.lastResult.error,
                h: snapshot.session && snapshot.session.hits,
                la: snapshot.session && snapshot.session.lastAt,
                la2: snapshot.session && snapshot.session.lastModel,
                nf: snapshot.schedule && snapshot.schedule.nextFire,
              })
              if (sig !== sigRef.current) {
                sigRef.current = sig
                setStatus(snapshot)
              }

              const incoming = Array.isArray(snapshot.logs) ? snapshot.logs : []
              if (snapshot.logReset) {
                setLogs(incoming.slice(-LOG_MAX))
              } else if (incoming.length > 0) {
                setLogs((prev) => {
                  const lastSeq = prev.length > 0 ? (prev[prev.length - 1].seq || 0) : 0
                  const add = incoming.filter((entry) => (entry.seq || 0) > lastSeq)
                  return add.length > 0 ? [...prev, ...add].slice(-LOG_MAX) : prev
                })
              }
              if (Number.isFinite(snapshot.logSeq)) cursorRef.current = snapshot.logSeq
              if (Number.isFinite(snapshot.logEpoch)) epochRef.current = snapshot.logEpoch

              // Keep the sidebar card's visibility in sync with the saved pref.
              if (snapshot.prefs && typeof snapshot.prefs.sidebar === 'boolean') {
                setSidebarPref(snapshot.prefs.sidebar)
              }

              // Don't let a snapshot requested before a local edit clobber the
              // just-saved control state.
              if (snapshot.schedule && Date.now() >= localEditUntil.current) {
                const next = {
                  enabled: snapshot.schedule.enabled,
                  mode: snapshot.schedule.mode,
                  weekdays: snapshot.schedule.weekdays,
                  time: snapshot.schedule.time,
                  intervalMin: snapshot.schedule.intervalMin,
                }
                setSchedule((prev) => (sameSchedule(prev, next) ? prev : next))
              }
            }
          } catch (e) {
            // A failure is either "the host is not up yet" (keep trying, but
            // slower) or "the host is gone" (stop and say so). The count is
            // what separates the two; anything else reports a permanent
            // outage as an idle panel, which is the worst of both worlds.
            fails += 1
            if (fails >= POLL_FAIL_LIMIT) {
              setPollError(e && e.message ? e.message : T.hostUnavailable)
              return // no further tick: the reader gets a retry button
            }
          }
          if (!stopped) {
            const hidden = typeof document !== 'undefined' && document.hidden
            const base = runningRef.current ? 300 : (hidden ? 6000 : 3000)
            timer = window.setTimeout(tick, pollDelay(base, fails))
          }
        }
        void tick()
        return () => { stopped = true; if (timer) window.clearTimeout(timer) }
      }, [pollKick])

      // Keep the numeric draft in sync while the user is not typing in it.
      useEffect(() => {
        if (!intervalEditing) setIntervalDraft(String(schedule.intervalMin))
      }, [schedule.intervalMin, intervalEditing])

      // Follow new entries only while the reader is already near the bottom;
      // scrolling back through history must not be interrupted by polling.
      useEffect(() => {
        const el = logRef.current
        if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight
      }, [logs.length])

      const api = () => apiOf()

      // Manual retry for a poll that gave up. Re-running the effect is the
      // retry: the old timer is cancelled by its cleanup, and the fresh run
      // starts with its failure count back at zero.
      const retryPoll = () => {
        setPollError('')
        setPollKick((n) => n + 1)
      }

      const doRefresh = async () => {
        if (status.running) return
        setError('')
        try {
          const started = unwrap(await api().refresh(true), 'refresh')
          if (started && started.started) {
            // Poll fast right away; otherwise the button stays enabled until
            // the next idle poll three seconds later.
            runningRef.current = true
            setStatus((prev) => ({ ...prev, running: true }))
          }
        } catch (e) {
          setError(e.message)
        }
      }

      const doAbort = async () => {
        setError('')
        try {
          unwrap(await api().abort(), 'abort')
        } catch (e) {
          setError(e.message)
        }
      }

      const saveSchedule = async (next) => {
        const confirmed = schedule
        setSchedule(next) // optimistic
        localEditUntil.current = Date.now() + 2500
        setError('')
        try {
          const saved = unwrap(await api().setSchedule(next), 'setSchedule')
          if (saved) setSchedule({
            enabled: saved.enabled,
            mode: saved.mode,
            weekdays: saved.weekdays,
            time: saved.time,
            intervalMin: saved.intervalMin,
          })
        } catch (e) {
          setError(e.message)
          // The host never accepted the change, so the optimistic value must
          // not survive it: leaving it up shows a schedule that will never
          // run, exactly the failure the sidebar switch already reverts.
          setSchedule(confirmed)
        }
      }

      const toggleDay = (v) => {
        const set = new Set(schedule.weekdays)
        if (set.has(v)) set.delete(v)
        else set.add(v)
        const days = [...set].sort((a, b) => a - b)
        void saveSchedule({ ...schedule, weekdays: days })
      }

      const commitInterval = () => {
        if (!intervalEditing) return
        setIntervalEditing(false)
        const raw = intervalDraft.trim()
        if (!raw) {
          setIntervalDraft(String(schedule.intervalMin))
          return
        }
        const n = Number(raw)
        if (!Number.isFinite(n)) {
          setIntervalDraft(String(schedule.intervalMin))
          return
        }
        const value = Math.max(5, Math.min(1440, Math.round(n)))
        setIntervalDraft(String(value))
        if (value !== schedule.intervalMin) void saveSchedule({ ...schedule, intervalMin: value })
      }

      const clear = async () => {
        setLogs([])
        try { unwrap(await api().clearLogs(), 'clearLogs') } catch (e) { setError(e.message) }
      }

      const result = status.lastResult
      const progress = status.progress
      const hostSchedule = status.schedule
      const nextFireText = hostSchedule && hostSchedule.enabled
        ? fmtNextFire(hostSchedule.nextFire)
        : ''

      const stateTone = status.running
        ? 'working'
        : result ? (result.ok === false ? 'bad' : 'ok') : 'idle'
      const stateText = status.running
        ? T.statusWorking
        : result ? (result.ok === false ? T.statusFailed : T.statusReady) : T.statusIdle
      const progressPct = status.running && progress && progress.total > 0
        ? Math.max(0, Math.min(100, (progress.done / progress.total) * 100))
        : null
      const session = status.session

      // CodeArts-style segmented tabs; one card, one active panel at a time. The
      // order is the order of use: what just happened, what is alive, how its
      // models are combined, how it is kept alive, what it all cost.
      const tabItems = [
        { id: 'log', label: T.tabLog },
        { id: 'nvidia', label: T.tabNvidia },
        { id: 'hybrid', label: T.tabHybrid },
        { id: 'refresh', label: T.tabRefresh },
        { id: 'usage', label: T.tabUsage },
      ]

      const refreshPage = h('div', null,
        h('div', { className: 'ogr-notice', 'data-tone': error ? 'error' : undefined },
          error
            ? error
            : status.running && progress
              ? (progress.phase === 'probing' ? T.probed(progress.done, progress.total) : T.writing)
              : null,
          progressPct !== null
            ? h('div', { className: 'ogr-progress' },
              h('div', { className: 'ogr-progress-fill', style: { width: `${progressPct}%` } }))
            : null,
        ),
        h('div', { className: 'ogr-entry' },
          h('div', { className: 'ogr-row' },
            h('span', { className: 'ogr-label' }, T.autoRefresh),
            h(SwitchControl, {
              value: schedule.enabled,
              onChange: () => void saveSchedule({ ...schedule, enabled: !schedule.enabled }),
              label: T.autoRefresh, onText: T.autoOn, offText: T.autoOff,
            }),
          ),
          h('div', { className: 'ogr-row' },
            h('span', { className: 'ogr-label' }, T.mode),
            h('select', {
              className: 'ogr-input', 'aria-label': T.mode, value: schedule.mode,
              onChange: (e) => void saveSchedule({ ...schedule, mode: e.target.value }),
            },
              h('option', { value: 'daily' }, T.modeDaily),
              h('option', { value: 'weekly' }, T.modeWeekly),
              h('option', { value: 'interval' }, T.modeInterval),
            ),
          ),
          schedule.mode === 'weekly'
            ? h('div', { className: 'ogr-row' },
              h('span', { className: 'ogr-label' }, T.weekdays),
              h('div', { className: 'ogr-days' },
                T.weekdaysShort.map((d) => h('button', {
                  key: d.v, className: 'ogr-day',
                  'data-on': schedule.weekdays.includes(d.v) ? '1' : '0',
                  'aria-pressed': schedule.weekdays.includes(d.v),
                  'aria-label': d.full, onClick: () => toggleDay(d.v),
                }, d.label)),
              ),
            )
            : null,
          schedule.mode !== 'interval'
            ? h('div', { className: 'ogr-row' },
              h('span', { className: 'ogr-label' }, T.refreshTime),
              h('input', {
                className: 'ogr-input', type: 'time', 'aria-label': T.refreshTime,
                value: schedule.time,
                onChange: (e) => void saveSchedule({ ...schedule, time: e.target.value }),
              }),
            )
            : null,
          h('div', { className: 'ogr-row' },
            h('span', { className: 'ogr-label' }, T.intervalMin),
            h('input', {
              className: 'ogr-input', type: 'number', 'aria-label': T.intervalMin,
              min: 5, max: 1440,
              value: intervalEditing ? intervalDraft : String(schedule.intervalMin),
              onFocus: () => {
                setIntervalEditing(true)
                setIntervalDraft(String(schedule.intervalMin))
              },
              onChange: (e) => setIntervalDraft(e.target.value),
              onBlur: commitInterval,
              onKeyDown: (e) => { if (e.key === 'Enter') e.currentTarget.blur() },
            }),
          ),
        ),
        h('div', { className: 'ogr-next' },
          h(Icon, { name: 'clock', size: 13 }),
          nextFireText ? T.next(nextFireText) : T.scheduleHint,
        ),
      )

      const logPage = h('div', null,
        h('div', { className: 'ogr-loghead' },
          h('span', { className: 'ogr-meta' }, T.logCount(logs.length)),
          h('button', {
            className: 'ogr-btn', disabled: logs.length === 0, onClick: clear,
          }, T.clear),
        ),
        h('div', {
          className: 'ogr-log', ref: logRef, role: 'log', 'aria-live': 'polite',
          onScroll: (e) => {
            const el = e.currentTarget
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 32
          },
        }, logs.length === 0
          ? h('div', { className: 'ogr-empty-state' }, T.logEmptyTitle)
          : logs.map((line, i) => h('div', {
            key: line.seq ?? `${line.at}-${i}`,
            className: 'ogr-line',
            style: { color: LEVEL_COLOR[line.level] || LEVEL_COLOR.info },
          },
            h('span', { className: 'ogr-ts', title: fmtTime(line.at) }, fmtLogTime(line.at)),
            h('span', null, line.message),
          ))),
        result
          ? h('div', { className: 'ogr-summary', 'data-ok': result.ok !== false ? 'true' : 'false' },
            h('div', { className: 'ogr-sumtitle' }, T.lastRefresh),
            result.ok === false
              ? h('div', { className: 'ogr-result-error' }, T.failed(result.error))
              : h('div', null,
                h('div', { className: 'ogr-result-meta' },
                  T.resultMeta(fmtTime(result.at), result.count, result.elapsedMs)),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.added),
                  h('span', null, result.added && result.added.length
                    ? result.added.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'add' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
                h('div', { className: 'ogr-result-row' },
                  h('span', { className: 'ogr-result-label' }, T.removed),
                  h('span', null, result.removed && result.removed.length
                    ? result.removed.map((m) => h('span', { key: m, className: 'ogr-chip', 'data-k': 'rm' }, m))
                    : h('span', { className: 'ogr-result-meta' }, T.none)),
                ),
              ),
          )
          : null,
      )

      // Compact form of the old session page: status, hits and the header on
      // the wire, three lines instead of six. It is context for the schedule
      // above it, not a page of its own.
      const sessionPage = h('div', { className: 'ogr-entry' },
        h('div', { className: 'ogr-row' },
          h('span', { className: 'ogr-label' }, T.statusLabel),
          h('span', {
            className: 'ogr-statusLine', 'data-tone': session && session.hits > 0 ? 'ok' : 'idle',
          },
            h('span', { className: 'ogr-statusDot' }),
            session && session.hits > 0 ? T.sessionRunning : T.sessionIdle,
          ),
          h('span', { className: 'ogr-meta', style: { marginLeft: 'auto' } },
            session && session.hits > 0
              ? T.sessionHits(session.hits, fmtTime(session.lastAt))
              : T.sessionEmpty),
        ),
        session && session.lastProvider
          ? h('div', { className: 'ogr-session-detail' },
            `${session.lastProvider} / ${session.lastModel}`)
          : null,
        // Show what actually goes on the wire. In uuid mode this is a random
        // value minted by the plugin; in session-id mode the host masks it.
        h('div', { className: 'ogr-session-detail ogr-mono' },
          session && session.lastHeader
            ? `${session.headerName}: ${session.lastHeader}`
            : T.headerPending),
      )

      // The header operations belong to the tab they act on. The schedule page
      // starts nothing — its rule fires on its own — so it carries no buttons;
      // the NVIDIA page starts a probe instead of a refresh; and on the usage
      // page there is nothing to start at all.
      const onNvidia = tab === 'nvidia'
      const onUsage = tab === 'usage'
      const onHybrid = tab === 'hybrid'
      const showActions = tab === 'log'

      // While the status poll is blind, the header's job is the outage and
      // the way out of it — not an action that cannot reach the host and would
      // only fail a second time.
      const headActions = pollError
        ? h('div', { className: 'ogr-headActions' },
          h('span', { className: 'ogr-notice', 'data-tone': 'error' }, T.hostUnavailable),
          h('button', {
            className: 'ogr-btn', title: T.retryPoll, onClick: retryPoll,
          }, T.retryPoll))
        : onNvidia
          ? h('div', { className: 'ogr-headActions' },
            // One action for the page, in the slot the log page's refresh
            // button occupies — the same row, the same place on the screen.
            h('button', {
              className: 'ogr-btn ogr-btn-primary',
              disabled: nvBusy,
              title: T.nvProbeHint,
              onClick: () => { const act = nvAct.current; if (act && !act.busy) void act.run() },
            }, h(Icon, { name: 'pulse', size: 14 }), nvBusy ? T.nvProbingShort : T.nvProbeNow))
          : onHybrid
            ? h('div', { className: 'ogr-headActions' },
              // The hybrid page's one action, in the same slot again: creating
              // a combo is what that page is for. It only opens a form — the
              // client owns it, so no request is spent to show it.
              h('button', {
                className: 'ogr-btn ogr-btn-primary',
                title: T.hybNewHint,
                onClick: () => setHybForm((v) => !v),
              }, h(Icon, { name: 'link', size: 14 }), hybForm ? T.hybCollapse : T.hybNew))
          : showActions
            ? h('div', { className: 'ogr-headActions' },
              h('button', {
                className: 'ogr-btn ogr-btn-primary', disabled: status.running,
                title: T.refreshHint, onClick: doRefresh,
              }, h(Icon, { name: 'refresh', size: 14 }), status.running ? T.refreshing : T.refreshNow),
              // Cancel stays mounted (disabled when idle) so the row never
              // changes height when a refresh starts or ends.
              h('button', {
                className: 'ogr-btn', title: T.cancel,
                disabled: !status.running, onClick: doAbort,
              }, T.cancel),
            )
            : null

      return h('div', { className: 'ogr-root' },
        h('style', null, css),
        h('div', { className: 'ogr-card' },
          h('div', { className: 'ogr-head' },
            h('div', { className: 'ogr-headText' },
              h('h2', { className: 'ogr-name' }, T.title),
              h('p', { className: 'ogr-desc' },
                onHybrid ? T.hybSubtitle
                  : onNvidia ? T.nvSubtitle : onUsage ? T.usageSubtitle : T.subtitle),
              h('span', {
                className: 'ogr-statusLine',
                'data-tone': pollError ? 'bad' : ((onNvidia || onUsage || onHybrid) ? 'idle' : stateTone),
              },
                h('span', { className: 'ogr-statusDot' }),
                pollError ? T.hostDown
                  : onHybrid ? T.tabHybrid
                  : onNvidia ? T.tabNvidia : onUsage ? T.tabUsage : stateText),
            ),
            headActions,
          ),
          h('div', { className: 'ogr-body' },
            h('div', { className: 'ogr-tabs', role: 'tablist', 'aria-label': T.tabsLabel },
              tabItems.map((item) => h('button', {
                key: item.id, className: 'ogr-tab', role: 'tab',
                'data-active': tab === item.id ? '1' : '0',
                'aria-selected': tab === item.id,
                onClick: () => setTab(item.id),
              }, item.label)),
            ),
            h('div', { className: 'ogr-tabPanel', role: 'tabpanel' },
              // The three balance windows sit under the log they explain, and
              // the sidebar switch moved to the refresh page with the rest of
              // the display controls.
              tab === 'log' ? h('div', null, logPage, h(QuotaCards)) : null,
              // Mounted only while visible: a hidden tab must not poll, and the
              // host has no way to know which tab the user is on.
              onNvidia ? h(NvTab, { actRef: nvAct, onBusy: setNvBusy }) : null,
              // Mounted only while visible, like the other pages: a hybrid
              // reader sees its combos, and nothing else pays for the read.
              onHybrid ? h(HybridPage, {
                formOpen: hybForm, onFormToggle: setHybForm,
              }) : null,
              tab === 'refresh'
                ? h('div', null, refreshPage, h(SidebarToggle), sessionPage)
                : null,
              onUsage ? h(UsagePage) : null,
            ),
          ),
        ),
      )
    }

    function apply(ctx) {
      hostCtx = ctx
      // Follow the host's language preference; the browser tag was only the
      // initial fallback until this service becomes available.
      let stopLocale = null
      const localeSvc = ctx.locale
      if (localeSvc && typeof localeSvc.getLocale === 'function') {
        const sync = (snapshot) => {
          const snap = snapshot && snapshot.active !== undefined ? snapshot : localeSvc.getLocale()
          const next = String(snap?.active || '').toLowerCase().startsWith('zh') ? ZH : EN
          if (next === T) return
          T = next
          for (const fn of localeSubs) fn()
        }
        sync(localeSvc.getLocale())
        if (typeof localeSvc.subscribe === 'function') stopLocale = localeSvc.subscribe(sync)
        else if (typeof ctx.on === 'function') stopLocale = ctx.on('locale/change', sync)
      }
      ctx.effect(() => () => {
        if (typeof stopLocale === 'function') stopLocale()
        if (hostCtx === ctx) hostCtx = null
      })
      // The page is registered first and unconditionally: a page that renders
      // "宿主服务未挂载" is far better than a page that silently does not exist,
      // and a Remote mount failure must never remove the user's way in.
      const stops = []
      // Register under Settings (the gear dialog), as one section entry
      // alongside Account / General / Models / Agent presets.
      stops.push(ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: PANEL_ID,
        order: 25,
        label: () => T.title,
      }, Panel)))
      // Quota card sits in the sidebar foot stack, above the user/account
      // row. The slot owner passes `wide`, so the card hides in the rail.
      stops.push(ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'og-quota',
        order: 10,
      }, QuotaCard)))
      ctx.effect(() => () => { for (const stop of stops) if (typeof stop === 'function') stop() })

      // Mount both namespaces as ONE contribution (see MOUNT_CONTRIBUTION).
      // A rejection is logged, not thrown: `apply` returning a rejected promise
      // would roll the registrations above back.
      return Promise.resolve(ctx.remote.$mount(MOUNT_CONTRIBUTION))
        .then(() => {
          // Fail loudly in the console if the host and client method lists
          // drift; the alternative is a silent 404 from one of the panel calls.
          const report = (namespace, methods) => {
            try {
              const api = ctx.get(`remote.${namespace}`)
              const missing = methods.filter((m) => !api || typeof api[m] !== 'function')
              if (missing.length > 0) {
                console.warn(`[opencodego-buddy] remote ${namespace} 方法与宿主不一致：${missing.join(', ')}`)
              }
            } catch {
              // Remote not resolvable yet; the panel surfaces it as an error.
            }
          }
          report(NS, REMOTE_CONTRIBUTION.descriptors.map((d) => d.method))
          report(NV_NS, MOUNT_CONTRIBUTION.descriptors
            .filter((d) => d.namespace === NV_NS)
            .map((d) => d.method))
          report(HYB_NS, REMOTE_CONTRIBUTION.hybrid.map((d) => d.method))
        })
        .catch((error) => {
          console.error('[opencodego-buddy] Remote 挂载失败，面板仍会显示但无法调用宿主：', error)
        })
    }

    return { apply, inject: ['remote', 'slots', 'locale'] }
  },
})
