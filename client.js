/**
 * Client half of the opencode-go refresh panel.
 *
 * Registers one Settings section (`settings.section`) with a two-column
 * layout, reachable under Settings > Catalog refresh:
 *
 *   - left: manual refresh (force), auto-refresh switch, interval, daily/weekly,
 *           weekday picker and time;
 *   - right: a rolling log fed by incremental `status(cursor, epoch)` calls,
 *           plus the last refresh's model list with timestamps.
 *
 * All refresh work lives in the host service `ctx.get('remote.ogrefresh')`;
 * this module only renders and drives it. Polling is 300ms while a refresh is
 * running and 3s when idle, so an open settings page is not a background load.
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
    const LOG_MAX = 400
    // Matches the host-side 60s cache; polling faster only repeats same data.
    const QUOTA_POLL_MS = 60_000

    const DEFAULT_SCHEDULE = { enabled: false, mode: 'daily', weekdays: [1], time: '09:00', intervalMin: 60 }

    const ZH = {
      locale: 'zh-CN',
      title: '模型目录刷新',
      tabsLabel: '页面切换',
      tabRefresh: '刷新',
      tabLog: '日志',
      tabQuota: '额度',
      tabSession: '会话',
      subtitle: '保持 OpenCode Go 模型目录新鲜、可用',
      statusReady: '目录已就绪',
      statusIdle: '待命',
      statusWorking: '正在刷新目录',
      statusFailed: '刷新需要处理',
      scheduleTitle: '自动刷新计划',
      scheduleHint: '选择适合你的更新频率',
      activitySubtitle: '每次目录检查都会记录在这里',
      logEmptyTitle: '等待第一次刷新',
      logEmptyHint: '点击「立即刷新」，这里会显示完整的检查过程。',
      sessionSubtitle: '让 OpenCode 请求保持稳定的会话关联',
      sessionEmpty: '尚未产生会话请求',
      quotaSubtitle: '三个时间窗口的剩余额度',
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
      sessionTitle: '会话头注入',
      headerWritten: '已写入请求头',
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
      cardTitle: 'OpenCode',
      logTitle: '实时刷新日志',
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
      nvColNote: '说明',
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
    }

    const EN = {
      locale: 'en-US',
      title: 'Catalog refresh',
      tabsLabel: 'Sections',
      tabRefresh: 'Refresh',
      tabLog: 'Log',
      tabQuota: 'Quota',
      tabSession: 'Session',
      subtitle: 'Keep your OpenCode Go model catalog fresh and usable',
      statusReady: 'Catalog ready',
      statusIdle: 'Idle',
      statusWorking: 'Refreshing catalog',
      statusFailed: 'Refresh needs attention',
      scheduleTitle: 'Refresh schedule',
      scheduleHint: 'Choose a cadence that works for you',
      activitySubtitle: 'Every catalog check is recorded here',
      logEmptyTitle: 'Ready for the first refresh',
      logEmptyHint: 'Choose “Refresh now” to see the full catalog check here.',
      sessionSubtitle: 'Keep OpenCode requests on a stable session',
      sessionEmpty: 'No session requests yet',
      quotaSubtitle: 'Remaining quota across all three windows',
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
      sessionTitle: 'Session header',
      headerWritten: 'Header written',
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
      cardTitle: 'OpenCode',
      logTitle: 'Live refresh log',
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
      nvColNote: 'Detail',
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

    const unwrap = (result, what) => {
      if (result && result.ok === true) return result.value
      if (result && result.error) {
        const e = result.error
        throw new Error(`${what}: ${e.message ?? String(e)}`)
      }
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
.ogr-nvProbe{min-height:34px;padding:6px 18px;font-size:13px;font-weight:600}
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
   is the field the reader scans, so it gets the majority share. */
.ogr-nvTable th:nth-child(1){width:56%}
/* 84px fits the widest verdict badge in either language: Chinese "不可用"
   needs ~65px, English "Offline" needs ~75px (11px text + the badge's 8px
   padding each side + this cell's 8px). A clipped badge is worse than a
   slightly narrower model column. */
.ogr-nvTable th:nth-child(2){width:84px}
.ogr-nvTable th:nth-child(3){width:80px}
.ogr-nvTable th:nth-child(4){width:19%}
/* One line, ellipsis, full id on hover (the cell carries a title). */
.ogr-nvId{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ogr-nvIdTag{margin-left:6px;font-family:inherit;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary);border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 5px;vertical-align:1px}
/* Latency is the reason this table exists, so it gets tabular figures. */
.ogr-nvNum{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ogr-nvTable tr[data-kind='ok'] .ogr-nvNum{font-weight:600}
.ogr-nvTable tr[data-kind='dead'] td{opacity:.62}
.ogr-nvNote{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}
.ogr-nvEmpty{padding:26px 8px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px}
@media(max-width:700px){
  .ogr-nvTable th:nth-child(1){width:48%}
  .ogr-nvTable th:nth-child(3){width:72px}
  .ogr-nvTable th:nth-child(4){width:22%}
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
          if (snapshot) {
            quotaState = snapshot
            for (const notify of quotaSubs) notify(snapshot)
          }
        } catch {
          // Keep the last good snapshot on transient failures.
        } finally {
          quotaInFlight = null
          stopQuota()
          if (quotaSubs.size > 0) {
            quotaTimer = window.setTimeout(() => {
              quotaTimer = null
              void quotaPoll()
            }, QUOTA_POLL_MS)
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
        terminal: [h('rect', { key: 'a', x: 3, y: 4, width: 18, height: 16, rx: 3 }), h('path', { key: 'b', d: 'm7 9 3 3-3 3M13 15h4' })],
        quota: [h('path', { key: 'a', d: 'M12 3v18M17 6.5c0-1.4-2.2-2.5-5-2.5S7 5.1 7 6.5 9.2 9 12 9s5 1.1 5 2.5-2.2 2.5-5 2.5-5 1.1-5 2.5S9.2 19 12 19s5-1.1 5-2.5' })],
      }
      return h('svg', {
        className: 'ogr-icon', width: size, height: size, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, paths[name] || paths.activity)
    }

    function SectionHeading({ icon, title, subtitle }) {
      return h('div', { className: 'ogr-card-heading' },
        h('span', { className: 'ogr-card-symbol' }, h(Icon, { name: icon, size: 16 })),
        h('div', null,
          h('h2', { className: 'ogr-title' }, title),
          subtitle ? h('p', { className: 'ogr-sub' }, subtitle) : null,
        ),
      )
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

    function QuotaBlock() {
      useLocaleTick()
      const data = useQuota(true)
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
      return h('div', null,
        h('div', { className: 'ogr-entry' },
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
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: '10px', marginTop: '10px' } }, windows),
        data && data.error ? h('p', { className: 'ogr-hint', title: data.error }, data.error) : null,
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
     * `active` gates polling: only one tab renders at a time, so a hidden tab
     * must not keep asking the host for a snapshot.
     */
    function NvTab({ active }) {
      const [data, setData] = useState({
        running: false, progress: null, models: [], lastRun: null,
        route: null, routeError: null,
        counts: { total: 0, ok: 0, dead: 0, slow: 0, inConfig: 0 },
      })
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const busyRef = useRef(false)

      // A probe takes tens of seconds, so the table refreshes on a timer while
      // it runs and the page shows progress instead of a frozen list.
      useEffect(() => {
        if (!active) return undefined
        let stopped = false
        let timer = null
        const tick = async () => {
          if (stopped) return
          try {
            const snapshot = unwrap(await nvApi().status(), 'status')
            if (!stopped && snapshot) setData(snapshot)
          } catch (e) {
            if (!stopped && e && e.message) setError(e.message)
          }
          if (!stopped) {
            timer = window.setTimeout(tick, busyRef.current ? 500 : 5000)
          }
        }
        void tick()
        return () => { stopped = true; if (timer) window.clearTimeout(timer) }
      }, [active])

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
        // One action, full width, impossible to miss.
        h('div', { className: 'ogr-nvAction' },
          h('button', {
            className: 'ogr-btn ogr-btn-primary ogr-nvProbe',
            disabled: busyNow,
            title: T.nvProbeHint,
            onClick: () => void doProbe(),
          }, h(Icon, { name: 'pulse', size: 15 }), busyNow ? T.nvProbingShort : T.nvProbeNow),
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

        // The table: model, verdict, latency, and why.
        h('div', { className: 'ogr-nvTablewrap' },
          models.length === 0
            ? h('div', { className: 'ogr-nvEmpty' },
              data.routeError ? T.nvRouteUnavailable : T.nvEmpty)
            : h('table', { className: 'ogr-nvTable' },
              h('thead', null, h('tr', null,
                h('th', null, T.nvColModel),
                h('th', null, T.nvColState),
                h('th', { className: 'ogr-nvNum' }, T.nvColMs),
                h('th', null, T.nvColNote),
              )),
              h('tbody', null, models.map((m) => h('tr', { key: m.id, 'data-kind': m.kind },
                h('td', null, h('div', { className: 'ogr-nvId', title: m.id }, m.id,
                  m.inConfig ? null : h('span', { className: 'ogr-nvIdTag' }, T.nvNotInCatalog))),
                h('td', null, h(NvBadge, { kind: m.kind })),
                h('td', { className: 'ogr-nvNum', title: m.status ? `HTTP ${m.status}` : undefined }, nvMs(m.ms)),
                h('td', null, h('div', { className: 'ogr-nvNote', title: m.note || undefined }, m.note || '—')),
              ))),
            ),
        ),
      )
    }

    function Panel() {
      useLocaleTick()
      const [schedule, setSchedule] = useState(DEFAULT_SCHEDULE)
      const [status, setStatus] = useState({
        running: false, progress: null, lastResult: null, schedule: null, session: null,
      })
      const [logs, setLogs] = useState([])
      const [error, setError] = useState('')
      const [intervalEditing, setIntervalEditing] = useState(false)
      const [intervalDraft, setIntervalDraft] = useState(String(DEFAULT_SCHEDULE.intervalMin))
      const [tab, setTab] = useState('refresh')

      const logRef = useRef(null)
      const stickToBottomRef = useRef(true)
      const cursorRef = useRef(0)
      const epochRef = useRef(0)
      const runningRef = useRef(false)
      const sigRef = useRef('')
      const localEditUntil = useRef(0)

      // Incremental status poll. While a refresh runs we poll fast; otherwise
      // every 3s (6s when the window is hidden) and skip re-renders when the
      // signature is unchanged.
      useEffect(() => {
        let stopped = false
        let timer = null
        const tick = async () => {
          if (stopped) return
          try {
            const api = apiOf()
            const snapshot = unwrap(await api.status(cursorRef.current, epochRef.current), 'status')
            if (!stopped && snapshot) {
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
          } catch {
            // panel not ready yet; keep polling
          }
          if (!stopped) {
            const hidden = typeof document !== 'undefined' && document.hidden
            const delay = runningRef.current ? 300 : (hidden ? 6000 : 3000)
            timer = window.setTimeout(tick, delay)
          }
        }
        void tick()
        return () => { stopped = true; if (timer) window.clearTimeout(timer) }
      }, [])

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
        setSchedule(next)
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

      // CodeArts-style segmented tabs; one card, one active panel at a time.
      const tabItems = [
        { id: 'refresh', label: T.tabRefresh },
        { id: 'log', label: T.tabLog },
        { id: 'quota', label: T.tabQuota },
        { id: 'session', label: T.tabSession },
        { id: 'nvidia', label: T.tabNvidia },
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

      const sessionPage = h('div', { className: 'ogr-entry' },
        h('div', { className: 'ogr-row' },
          h('span', { className: 'ogr-label' }, T.statusLabel),
          h('span', {
            className: 'ogr-statusLine', 'data-tone': session && session.hits > 0 ? 'ok' : 'idle',
          },
            h('span', { className: 'ogr-statusDot' }),
            session && session.hits > 0 ? T.sessionRunning : T.sessionIdle,
          ),
        ),
        h('div', { className: 'ogr-session-detail' },
          session && session.hits > 0
            ? T.sessionHits(session.hits, fmtTime(session.lastAt))
            : T.sessionEmpty,
          session && session.lastProvider
            ? h('div', { className: 'ogr-mono' }, `${session.lastProvider} / ${session.lastModel}`)
            : null,
        ),
        // Show what actually goes on the wire. In uuid mode this is a random
        // value minted by the plugin; in session-id mode the host masks it.
        h('div', { style: { marginTop: '10px' } },
          h('div', { className: 'ogr-label' }, T.headerWritten),
          h('div', { className: 'ogr-mono', style: { marginTop: '4px' } },
            session && session.lastHeader
              ? `${session.headerName}: ${session.lastHeader}`
              : T.headerPending),
        ),
      )

      // The header operations belong to the tab they act on. Showing "refresh
      // opencode-go" while the NVIDIA tab is open would refresh the wrong
      // route, so the actions and the status line follow the active tab.
      const onNvidia = tab === 'nvidia'

      return h('div', { className: 'ogr-root' },
        h('style', null, css),
        h('div', { className: 'ogr-card' },
          h('div', { className: 'ogr-head' },
            h('div', { className: 'ogr-headText' },
              h('h2', { className: 'ogr-name' }, T.title),
              h('p', { className: 'ogr-desc' }, onNvidia ? T.nvSubtitle : T.subtitle),
              h('span', { className: 'ogr-statusLine', 'data-tone': onNvidia ? 'idle' : stateTone },
                h('span', { className: 'ogr-statusDot' }), onNvidia ? T.tabNvidia : stateText),
            ),
            onNvidia ? null : h('div', { className: 'ogr-headActions' },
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
            ),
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
              tab === 'refresh' ? refreshPage : null,
              tab === 'log' ? logPage : null,
              tab === 'quota' ? h(QuotaBlock) : null,
              tab === 'session' ? sessionPage : null,
              // Mounted only while visible: a hidden tab must not poll, and the
              // host has no way to know which tab the user is on.
              onNvidia ? h(NvTab, { active: true }) : null,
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
        })
        .catch((error) => {
          console.error('[opencodego-buddy] Remote 挂载失败，面板仍会显示但无法调用宿主：', error)
        })
    }

    return { apply, inject: ['remote', 'slots', 'locale'] }
  },
})
