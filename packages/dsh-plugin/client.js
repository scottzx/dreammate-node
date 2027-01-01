// Browser-side DSH plugin for @1agents/dreammate-node: registers per-row
// configuration panels (`plugins.row.config`) for all three bundled rows:
//   - dreammate-node
//   - yima-tailnet-trust
//   - yima-shared-loopback
// Loaded by DSH via exports["./client"].default (Node consumers still get
// dist/src/client.js via exports["./client"].node / .import).
//
// This file runs as a classic script and DSH re-executes it on every HMR
// reload, so it must not declare anything at the top level: a top-level
// `const`/`let`/`class` stays in the global lexical environment and the second
// execution throws "Identifier ... has already been declared" before the
// factory reaches `window.__ModuleLoader__.load`, which the host reports as
// "loaded without registering". Keep every declaration inside the factory.

window.__ModuleLoader__.load({
  id: '@1agents/dreammate-node',
  dependencies: ['react'],
  factory(require) {
    const React = require('react');
    const { useState, useEffect, useCallback } = React;
    const h = React.createElement;

    const STYLE = `
.dm-cfg { display: flex; flex-direction: column; gap: 16px; max-width: 640px; }
.dm-cfg * { box-sizing: border-box; }
.dm-cfg-group { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22)); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, transparent); }
.dm-cfg-group h4 { margin: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dm-cfg-field { display: flex; flex-direction: column; gap: 6px; }
.dm-cfg-field label { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dm-cfg-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dm-cfg-input, .dm-cfg-select { height: 34px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); border-radius: 8px; background: var(--dsw-alias-bg-base, transparent); color: var(--dsw-alias-label-primary); font-size: 13px; font-family: inherit; width: 100%; }
.dm-cfg-input:disabled, .dm-cfg-select:disabled { opacity: 0.6; cursor: not-allowed; }
.dm-cfg-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.dm-cfg-toggle { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 0; }
.dm-cfg-toggle-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dm-cfg-toggle-title { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dm-cfg-toggle input[type="checkbox"] { width: 16px; height: 16px; cursor: pointer; flex: none; accent-color: var(--dsw-alias-state-business-primary, #3b82f6); }
.dm-cfg-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dm-cfg-btn { height: 32px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary); font-size: 13px; cursor: pointer; }
.dm-cfg-btn-primary { background: var(--dsw-alias-state-business-primary, #2563eb); border-color: transparent; color: #fff; }
.dm-cfg-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.dm-cfg-banner { margin: 0; padding: 10px 12px; border-radius: 8px; font-size: 12px; line-height: 18px; background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.08)); color: var(--dsw-alias-label-secondary); }
.dm-cfg-banner-err { color: var(--dsw-alias-state-error-primary, #dc2626); }
.dm-cfg-banner-ok { color: var(--dsw-alias-state-success-primary, #16a34a); }
`;

    const PACKAGE = '@1agents/dreammate-node';
    const SERVICE = 'dreammateRowConfig';
    const NS = 'dreammate-row-config';
    const HOST_SWITCHER_NS = 'dreammate-host-switcher';

    const codec = (label, parse) => ({
      mode: 'strict',
      typeSymbol: `${PACKAGE}#${label}`,
      create: () => ({ parse }),
    });
    const objectOf = (v) => (!v || typeof v !== 'object' || Array.isArray(v) ? {} : v);
    const resultOf = (v) => {
      if (v && typeof v === 'object' && (v.ok === true || v.ok === false)) return v;
      throw new Error('dreammateRowConfig: invalid result');
    };

    const contribution = {
      package: PACKAGE,
      descriptors: [
        {
          id: `${PACKAGE}#rowConfigRead`,
          service: SERVICE,
          namespace: SERVICE,
          method: 'read',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'input', wire: 'input', source: 'json', codec: codec('ReadInput', objectOf) }],
          result: codec('ReadResult', resultOf),
        },
        {
          id: `${PACKAGE}#rowConfigSave`,
          service: SERVICE,
          namespace: SERVICE,
          method: 'save',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'input', wire: 'input', source: 'json', codec: codec('SaveInput', objectOf) }],
          result: codec('SaveResult', resultOf),
        },
      ],
    };

    const zh = {
      'summary.dreammate-node': 'DreamMate 节点网关与跨设备服务发现连接配置。',
      'summary.yima-tailnet-trust': '信任唯一精确的 Tailscale MagicDNS 域名端口，放行手机/远程访问。',
      'summary.yima-shared-loopback': '桌面共享回环入口与 /api/remote.mux 低带宽远程省流配置。',
      loading: '正在读取当前配置…',
      inactiveHint: '该组件当前未启用。请先返回组件列表打开它的开关，然后再回来编辑并保存配置。',
      unavailableHint: '当前环境不支持在线修改配置，请直接编辑 profile 下的 cordis.patch.yml。',
      save: '保存并热重载',
      saving: '保存中…',
      reload: '重新读取',
      saved: '已保存到 cordis.patch.yml 并完成热重载。',
      'node.mode': '服务模式（serviceMode）',
      'node.modeHint': 'auto 自动复用已有网关或在缺失时托管启动；external 只连外部网关；managed 由插件托管进程。',
      'node.url': '网关地址（serviceUrl）',
      'node.urlHint': '本机或目标 DreamMate 节点 HTTP 地址，默认 http://127.0.0.1:36908。',
      'trust.authority': 'Tailscale 访问地址（authority）',
      'trust.authorityHint': '必须填写精确的小写 *.ts.net 域名与端口，例如 scott-mac.tailfb4720.ts.net:3080（不要带 https://）。',
      'loopback.basic': '回环监听',
      'loopback.host': '回环地址（host）',
      'loopback.port': '端口（port）',
      'loopback.portHint': '供 Tailscale Serve 转发的目标端口（如 3466），仅允许 127.0.0.1 或 ::1。',
      'loopback.slimSection': '远程省流（/api/remote.mux 与历史翻页）',
      'loopback.slimEnabled': '开启远程省流',
      'loopback.slimEnabledHint': '仅对走此端口的远程/手机端生效，Mac 桌面端保持 100% 原样。',
      'loopback.stripArgs': '工具调用仅保留工具名',
      'loopback.stripArgsHint': '清空超长工具调用参数原文，大幅缩小包体。',
      'loopback.omitResults': '忽略工具输出结果与 meta',
      'loopback.omitResultsHint': '保留用户消息块和助理消息块；工具报错时仍保留简短错误摘要。',
      'loopback.maxMessages': '首屏最多消息数',
      'loopback.minMessages': '窗口最少消息数',
      'loopback.minTurns': '首屏最少轮数',
      'loopback.transportSection': 'WebSocket 传输调优',
      'loopback.heartbeat': '心跳间隔（ms）',
      'loopback.heartbeatHint': '默认 15000ms（30 秒超时），防止 3 Mbps 弱网下大帧触发断线重连。',
      'loopback.level': 'Deflate 压缩级别（1–9）',
      'loopback.levelHint': '默认 6，比 DSH 原生 level 1 再省约 25%–40% 流量。',
      'hostSwitcher.label': '当前设备',
      'hostSwitcher.profile': 'Profile',
      'hostSwitcher.menuTitle': '切换设备与环境',
      'hostSwitcher.uiBadge': 'UI',
      'hostSwitcher.switching': '切换中…',
      'hostSwitcher.failed': '切换失败',
      'embed.banner': '正在通过 {target} 操作此会话',
      'embed.switchFull': '切到该环境',
      'embed.close': '关闭',
      'embed.loading': '正在连接目标环境…',
    };

    const en = {
      'summary.dreammate-node': 'DreamMate Node gateway and cross-device service discovery connection settings.',
      'summary.yima-tailnet-trust': 'Trust one exact Tailscale MagicDNS host:port authority for remote access.',
      'summary.yima-shared-loopback': 'Shared desktop loopback entry and low-bandwidth /api/remote.mux slimming.',
      loading: 'Loading configuration…',
      inactiveHint: 'This component is currently disabled. Enable its switch in the component list first, then return here to edit and save.',
      unavailableHint: 'Live configuration editing is unavailable in this environment. Edit cordis.patch.yml directly.',
      save: 'Save & reload',
      saving: 'Saving…',
      reload: 'Reload',
      saved: 'Saved to cordis.patch.yml and hot-reloaded.',
      'node.mode': 'Service mode (serviceMode)',
      'node.modeHint': 'auto reuses an existing gateway or starts one; external connects only; managed spawns a child.',
      'node.url': 'Gateway URL (serviceUrl)',
      'node.urlHint': 'Local or target DreamMate Node HTTP URL (default http://127.0.0.1:36908).',
      'trust.authority': 'Tailscale authority',
      'trust.authorityHint': 'Exact lowercase *.ts.net host:port (e.g. host.tailxxxx.ts.net:3080, without https://).',
      'loopback.basic': 'Loopback listener',
      'loopback.host': 'Loopback host',
      'loopback.port': 'Port',
      'loopback.portHint': 'Loopback port proxied by Tailscale Serve (e.g. 3466); only 127.0.0.1 or ::1 is allowed.',
      'loopback.slimSection': 'Remote slimming (/api/remote.mux & history pages)',
      'loopback.slimEnabled': 'Enable remote slimming',
      'loopback.slimEnabledHint': 'Applies only to remote traffic via this port; local desktop UI stays 100% untouched.',
      'loopback.stripArgs': 'Keep tool name only (strip arguments)',
      'loopback.stripArgsHint': 'Clears bulky tool call arguments while keeping tool names visible.',
      'loopback.omitResults': 'Omit tool result outputs & meta',
      'loopback.omitResultsHint': 'Keeps user and assistant messages intact; preserves short error summaries on failures.',
      'loopback.maxMessages': 'Max initial messages',
      'loopback.minMessages': 'Min window messages',
      'loopback.minTurns': 'Min initial turns',
      'loopback.transportSection': 'WebSocket transport tuning',
      'loopback.heartbeat': 'Heartbeat interval (ms)',
      'loopback.heartbeatHint': 'Default 15000ms (30s timeout) to prevent disconnect loops on slow relay links.',
      'loopback.level': 'Deflate level (1–9)',
      'loopback.levelHint': 'Default 6 for stronger compression than DSH default level 1.',
      'hostSwitcher.label': 'Current device',
      'hostSwitcher.profile': 'Profile',
      'hostSwitcher.menuTitle': 'Switch device & profile',
      'hostSwitcher.uiBadge': 'UI',
      'hostSwitcher.switching': 'Switching…',
      'hostSwitcher.failed': 'Switch failed',
      'embed.banner': 'Operating this session via {target}',
      'embed.switchFull': 'Switch environment',
      'embed.close': 'Close',
      'embed.loading': 'Connecting to target environment…',
    };

    function useRowConfig(api, rowId, toDraft) {
      const [status, setStatus] = useState('loading');
      const [meta, setMeta] = useState({ writable: false, active: false, reason: undefined });
      const [draft, setDraft] = useState(() => toDraft({}));
      const [saving, setSaving] = useState(false);
      const [feedback, setFeedback] = useState(null);

      const load = useCallback(async () => {
        setStatus('loading');
        setFeedback(null);
        try {
          const res = await api.read({ rowId });
          if (!res.ok) {
            setStatus('error');
            setFeedback({ kind: 'error', text: res.error?.message || '读取失败' });
            return;
          }
          setMeta({ writable: res.writable === true, active: res.active === true, reason: res.reason });
          setDraft(toDraft(res.effective || {}));
          setStatus('ready');
        } catch (err) {
          setStatus('error');
          setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
        }
      }, [api, rowId, toDraft]);

      useEffect(() => { void load(); }, [load]);

      const save = useCallback(async (payload) => {
        setSaving(true);
        setFeedback(null);
        try {
          const res = await api.save({ rowId, config: payload });
          if (!res.ok) {
            setFeedback({ kind: 'error', text: res.error?.message || '保存失败' });
            return false;
          }
          setMeta({ writable: res.writable === true, active: res.active === true, reason: res.reason });
          setDraft(toDraft(res.effective || {}));
          setFeedback({ kind: 'ok', text: null });
          return true;
        } catch (err) {
          setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
          return false;
        } finally {
          setSaving(false);
        }
      }, [api, rowId, toDraft]);

      return { status, meta, draft, setDraft, saving, feedback, load, save };
    }

    function FormShell({ t, status, meta, saving, feedback, onSave, onReload, children }) {
      return h('div', { className: 'dm-cfg' },
        h('style', null, STYLE),
        status === 'loading' ? h('p', { className: 'dm-cfg-banner' }, t('loading')) : null,
        status === 'ready' && !meta.writable
          ? h('p', { className: 'dm-cfg-banner' }, meta.reason === 'inactive' ? t('inactiveHint') : t('unavailableHint'))
          : null,
        children,
        feedback?.kind === 'error' ? h('p', { className: 'dm-cfg-banner dm-cfg-banner-err', role: 'alert' }, feedback.text) : null,
        feedback?.kind === 'ok' ? h('p', { className: 'dm-cfg-banner dm-cfg-banner-ok', role: 'status' }, t('saved')) : null,
        h('div', { className: 'dm-cfg-actions' },
          h('button', {
            type: 'button',
            className: 'dm-cfg-btn dm-cfg-btn-primary',
            disabled: saving || status !== 'ready' || !meta.writable,
            onClick: onSave,
          }, saving ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            className: 'dm-cfg-btn',
            disabled: saving,
            onClick: onReload,
          }, t('reload')),
        ),
      );
    }

    const nodeDraftOf = (cfg) => ({
      serviceMode: cfg.serviceMode || 'auto',
      serviceUrl: cfg.serviceUrl || 'http://127.0.0.1:36908',
    });

    function DreamMateNodePanel(props) {
      const { t, view, api } = props;
      if (view === 'summary') return t('summary.dreammate-node');
      const { status, meta, draft, setDraft, saving, feedback, load, save } = useRowConfig(api, 'dreammate-node', nodeDraftOf);
      const disabled = saving || status !== 'ready' || !meta.writable;
      return h(FormShell, {
        t, status, meta, saving, feedback,
        onSave: () => { void save({ serviceMode: draft.serviceMode, serviceUrl: draft.serviceUrl }); },
        onReload: () => { void load(); },
      },
        h('div', { className: 'dm-cfg-group' },
          h('div', { className: 'dm-cfg-field' },
            h('label', null, t('node.mode')),
            h('select', {
              className: 'dm-cfg-select',
              value: draft.serviceMode,
              disabled,
              onChange: (e) => setDraft((d) => ({ ...d, serviceMode: e.target.value })),
            },
              h('option', { value: 'auto' }, 'auto'),
              h('option', { value: 'external' }, 'external'),
              h('option', { value: 'managed' }, 'managed'),
            ),
            h('p', { className: 'dm-cfg-hint' }, t('node.modeHint')),
          ),
          h('div', { className: 'dm-cfg-field' },
            h('label', null, t('node.url')),
            h('input', {
              className: 'dm-cfg-input',
              type: 'text',
              value: draft.serviceUrl,
              disabled,
              onChange: (e) => setDraft((d) => ({ ...d, serviceUrl: e.target.value })),
            }),
            h('p', { className: 'dm-cfg-hint' }, t('node.urlHint')),
          ),
        ),
      );
    }

    const trustDraftOf = (cfg) => ({
      authority: typeof cfg.authority === 'string' ? cfg.authority : '',
    });

    function TailnetTrustPanel(props) {
      const { t, view, api } = props;
      if (view === 'summary') return t('summary.yima-tailnet-trust');
      const { status, meta, draft, setDraft, saving, feedback, load, save } = useRowConfig(api, 'yima-tailnet-trust', trustDraftOf);
      const disabled = saving || status !== 'ready' || !meta.writable;
      return h(FormShell, {
        t, status, meta, saving, feedback,
        onSave: () => { void save({ authority: draft.authority }); },
        onReload: () => { void load(); },
      },
        h('div', { className: 'dm-cfg-group' },
          h('div', { className: 'dm-cfg-field' },
            h('label', null, t('trust.authority')),
            h('input', {
              className: 'dm-cfg-input',
              type: 'text',
              placeholder: 'scott-mac.tailfb4720.ts.net:3080',
              value: draft.authority,
              disabled,
              onChange: (e) => setDraft({ authority: e.target.value }),
            }),
            h('p', { className: 'dm-cfg-hint' }, t('trust.authorityHint')),
          ),
        ),
      );
    }

    const loopbackDraftOf = (cfg) => {
      const slimRaw = cfg.slim;
      const slimEnabled = slimRaw === false ? false : (slimRaw?.enabled !== false);
      const slimObj = slimRaw && typeof slimRaw === 'object' ? slimRaw : {};
      return {
        host: cfg.host || '127.0.0.1',
        port: cfg.port ? String(cfg.port) : '3466',
        slimEnabled,
        maxMessages: String(slimObj.maxMessages ?? 200),
        minMessages: String(slimObj.minMessages ?? 50),
        minTurns: String(slimObj.minTurns ?? 1),
        stripToolArguments: slimObj.stripToolArguments !== false,
        omitToolResults: slimObj.omitToolResults !== false,
        heartbeat: String(cfg.websocketHeartbeatIntervalMs ?? 15000),
        compressionLevel: String(cfg.compressionLevel ?? 6),
      };
    };

    function SharedLoopbackPanel(props) {
      const { t, view, api } = props;
      if (view === 'summary') return t('summary.yima-shared-loopback');
      const { status, meta, draft, setDraft, saving, feedback, load, save } = useRowConfig(api, 'yima-shared-loopback', loopbackDraftOf);
      const disabled = saving || status !== 'ready' || !meta.writable;
      const slimDisabled = disabled || !draft.slimEnabled;

      const handleSave = () => {
        const payload = {
          host: draft.host,
          port: Number(draft.port),
          websocketHeartbeatIntervalMs: Number(draft.heartbeat),
          compressionLevel: Number(draft.compressionLevel),
          slim: draft.slimEnabled
            ? {
              enabled: true,
              maxMessages: Number(draft.maxMessages),
              minMessages: Number(draft.minMessages),
              minTurns: Number(draft.minTurns),
              stripToolArguments: draft.stripToolArguments,
              omitToolResults: draft.omitToolResults,
            }
            : false,
        };
        void save(payload);
      };

      return h(FormShell, {
        t, status, meta, saving, feedback,
        onSave: handleSave,
        onReload: () => { void load(); },
      },
        h('div', { className: 'dm-cfg-group' },
          h('h4', null, t('loopback.basic')),
          h('div', { className: 'dm-cfg-grid' },
            h('div', { className: 'dm-cfg-field' },
              h('label', null, t('loopback.host')),
              h('select', {
                className: 'dm-cfg-select',
                value: draft.host,
                disabled,
                onChange: (e) => setDraft((d) => ({ ...d, host: e.target.value })),
              },
                h('option', { value: '127.0.0.1' }, '127.0.0.1'),
                h('option', { value: '::1' }, '::1'),
              ),
            ),
            h('div', { className: 'dm-cfg-field' },
              h('label', null, t('loopback.port')),
              h('input', {
                className: 'dm-cfg-input',
                type: 'number',
                min: 1,
                max: 65535,
                value: draft.port,
                disabled,
                onChange: (e) => setDraft((d) => ({ ...d, port: e.target.value })),
              }),
            ),
          ),
          h('p', { className: 'dm-cfg-hint' }, t('loopback.portHint')),
        ),
        h('div', { className: 'dm-cfg-group' },
          h('h4', null, t('loopback.slimSection')),
          h('label', { className: 'dm-cfg-toggle' },
            h('span', { className: 'dm-cfg-toggle-text' },
              h('span', { className: 'dm-cfg-toggle-title' }, t('loopback.slimEnabled')),
              h('span', { className: 'dm-cfg-hint' }, t('loopback.slimEnabledHint')),
            ),
            h('input', {
              type: 'checkbox',
              checked: draft.slimEnabled,
              disabled,
              onChange: (e) => setDraft((d) => ({ ...d, slimEnabled: e.target.checked })),
            }),
          ),
          h('label', { className: 'dm-cfg-toggle' },
            h('span', { className: 'dm-cfg-toggle-text' },
              h('span', { className: 'dm-cfg-toggle-title' }, t('loopback.stripArgs')),
              h('span', { className: 'dm-cfg-hint' }, t('loopback.stripArgsHint')),
            ),
            h('input', {
              type: 'checkbox',
              checked: draft.stripToolArguments,
              disabled: slimDisabled,
              onChange: (e) => setDraft((d) => ({ ...d, stripToolArguments: e.target.checked })),
            }),
          ),
          h('label', { className: 'dm-cfg-toggle' },
            h('span', { className: 'dm-cfg-toggle-text' },
              h('span', { className: 'dm-cfg-toggle-title' }, t('loopback.omitResults')),
              h('span', { className: 'dm-cfg-hint' }, t('loopback.omitResultsHint')),
            ),
            h('input', {
              type: 'checkbox',
              checked: draft.omitToolResults,
              disabled: slimDisabled,
              onChange: (e) => setDraft((d) => ({ ...d, omitToolResults: e.target.checked })),
            }),
          ),
          h('div', { className: 'dm-cfg-grid' },
            h('div', { className: 'dm-cfg-field' },
              h('label', null, t('loopback.maxMessages')),
              h('input', {
                className: 'dm-cfg-input',
                type: 'number',
                min: 1,
                max: 500,
                value: draft.maxMessages,
                disabled: slimDisabled,
                onChange: (e) => setDraft((d) => ({ ...d, maxMessages: e.target.value })),
              }),
            ),
            h('div', { className: 'dm-cfg-field' },
              h('label', null, t('loopback.minMessages')),
              h('input', {
                className: 'dm-cfg-input',
                type: 'number',
                min: 1,
                max: 500,
                value: draft.minMessages,
                disabled: slimDisabled,
                onChange: (e) => setDraft((d) => ({ ...d, minMessages: e.target.value })),
              }),
            ),
            h('div', { className: 'dm-cfg-field' },
              h('label', null, t('loopback.minTurns')),
              h('input', {
                className: 'dm-cfg-input',
                type: 'number',
                min: 1,
                max: 50,
                value: draft.minTurns,
                disabled: slimDisabled,
                onChange: (e) => setDraft((d) => ({ ...d, minTurns: e.target.value })),
              }),
            ),
          ),
        ),
        h('div', { className: 'dm-cfg-group' },
          h('h4', null, t('loopback.transportSection')),
          h('div', { className: 'dm-cfg-grid' },
            h('div', { className: 'dm-cfg-field' },
              h('label', null, t('loopback.heartbeat')),
              h('input', {
                className: 'dm-cfg-input',
                type: 'number',
                min: 1000,
                max: 600000,
                value: draft.heartbeat,
                disabled: slimDisabled,
                onChange: (e) => setDraft((d) => ({ ...d, heartbeat: e.target.value })),
              }),
              h('p', { className: 'dm-cfg-hint' }, t('loopback.heartbeatHint')),
            ),
            h('div', { className: 'dm-cfg-field' },
              h('label', null, t('loopback.level')),
              h('input', {
                className: 'dm-cfg-input',
                type: 'number',
                min: 1,
                max: 9,
                value: draft.compressionLevel,
                disabled: slimDisabled,
                onChange: (e) => setDraft((d) => ({ ...d, compressionLevel: e.target.value })),
              }),
              h('p', { className: 'dm-cfg-hint' }, t('loopback.levelHint')),
            ),
          ),
        ),
      );
    }

    const HOST_SWITCHER_STYLE = `
.dm-hs { position: relative; width: 100%; min-width: 0; font-family: inherit; }
.dm-hs * { box-sizing: border-box; }
.dm-hs-trigger { display: flex; align-items: center; gap: 7px; width: 100%; height: 32px; padding: 0 9px; border-radius: var(--dsw-radius-md, 8px); border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer; transition: background var(--ds-transition-duration, 120ms) var(--ds-ease-in-out, ease), border-color var(--ds-transition-duration, 120ms) var(--ds-ease-in-out, ease); text-align: left; }
.dm-hs-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dm-hs-trigger[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-active); border-color: var(--dsw-alias-border-l3); }
.dm-hs-trigger:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.dm-hs-trigger:disabled { opacity: 0.65; cursor: progress; }
.dm-hs-icon { display: inline-flex; flex: none; color: var(--dsw-alias-label-secondary); }
.dm-hs-main { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 auto; }
.dm-hs-device { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.dm-hs-badge { flex: none; padding: 1px 6px; border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; white-space: nowrap; }
.dm-hs-chev { display: inline-flex; flex: none; color: var(--dsw-alias-label-tertiary); transition: transform var(--ds-transition-duration, 120ms) var(--ds-ease-in-out, ease); }
.dm-hs-trigger[aria-expanded="true"] .dm-hs-chev { transform: rotate(180deg); }
.dm-hs-popover { position: absolute; left: 0; right: 0; bottom: calc(100% + 6px); min-width: 224px; max-width: calc(100vw - 24px); max-height: min(60vh, 360px); overflow-y: auto; z-index: 900; padding: 6px; border-radius: var(--dsw-radius-lg, 12px); border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-prominent); display: flex; flex-direction: column; gap: 2px; }
.dm-hs-head { padding: 4px 8px 6px; font-size: 11px; font-weight: 500; color: var(--dsw-alias-label-tertiary); letter-spacing: 0.01em; }
.dm-hs-group { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border-radius: var(--dsw-radius-md, 8px); }
.dm-hs-group + .dm-hs-group { border-top: 1px solid var(--dsw-alias-border-l1); border-top-left-radius: 0; border-top-right-radius: 0; }
.dm-hs-group-title { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-secondary); min-width: 0; }
.dm-hs-group-title-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dm-hs-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.dm-hs-chip { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 9px; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; transition: background var(--ds-transition-duration, 120ms) var(--ds-ease-in-out, ease), color var(--ds-transition-duration, 120ms) var(--ds-ease-in-out, ease), border-color var(--ds-transition-duration, 120ms) var(--ds-ease-in-out, ease); }
.dm-hs-chip:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dm-hs-chip-active { background: var(--dsw-alias-interactive-bg-active); border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary); font-weight: 500; }
.dm-hs-chip:focus-visible, .dm-hs-row:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.dm-hs-chip-tag { font-size: 10px; line-height: 14px; padding: 0 4px; border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-tertiary); }
.dm-hs-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; height: 32px; padding: 0 8px; border: 0; border-radius: var(--dsw-radius-md, 8px); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer; text-align: left; transition: background var(--ds-transition-duration, 120ms) var(--ds-ease-in-out, ease); }
.dm-hs-row:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dm-hs-row-active { background: var(--dsw-alias-interactive-bg-active); font-weight: 500; }
.dm-hs-dot { width: 6px; height: 6px; border-radius: 999px; flex: none; background: var(--dsw-alias-state-business-primary); }
.dm-hs-err { margin: 4px 8px 2px; font-size: 11px; color: var(--dsw-alias-state-error-primary); }
`;

    function hostIconSvg() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 2, y: 2.5, width: 12, height: 8.5, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M5.5 13.5h5M8 11v2.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      );
    }

    function chevronSvg() {
      return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M4 6.5l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      );
    }

    function normalizeSwitcherDevices(rawDevices) {
      return (Array.isArray(rawDevices) ? rawDevices : []).map((device) => {
        const profiles = Array.isArray(device.profiles) && device.profiles.length > 0
          ? device.profiles
          : [{ id: 'default', targetKey: device.id, deviceId: device.id, label: device.label, local: device.local === true, mode: 'data' }];
        const defaultProfile = device.defaultProfile || (profiles.find((p) => p.local) || profiles[0]).id;
        return { ...device, defaultProfile, profiles };
      });
    }

    function HostSwitcherFooter(props) {
      const { t } = props;
      const [devices, setDevices] = useState([]);
      const [activeDevice, setActiveDevice] = useState('');
      const [activeTarget, setActiveTarget] = useState('');
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const rootRef = React.useRef(null);

      useEffect(() => {
        let disposed = false;
        fetch('/__dreammate/hosts', { credentials: 'same-origin' })
          .then((response) => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)))
          .then((body) => {
            if (disposed) return;
            const list = normalizeSwitcherDevices(body.devices);
            setDevices(list);
            const resolvedDeviceId = body.activeDeviceId ?? list[0]?.id ?? '';
            const currentDev = list.find((d) => d.id === resolvedDeviceId) || list[0];
            const fallbackTarget = currentDev
              ? (currentDev.profiles.find((p) => p.id === currentDev.defaultProfile) || currentDev.profiles[0])?.targetKey
              : '';
            setActiveDevice(resolvedDeviceId);
            setActiveTarget(body.activeTargetKey ?? fallbackTarget ?? '');
          })
          .catch(() => { if (!disposed) setError(t('hostSwitcher.failed')); });
        return () => { disposed = true; };
      }, [t]);

      useEffect(() => {
        if (!open) return undefined;
        const onPointerDown = (event) => {
          if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('mousedown', onPointerDown);
          document.removeEventListener('keydown', onKeyDown);
        };
      }, [open]);

      const totalTargets = devices.reduce((sum, device) => sum + (device.profiles?.length || 1), 0);
      if (totalTargets < 2) return null;

      const currentDevice = devices.find((device) => device.id === activeDevice) || devices[0];
      const currentProfiles = currentDevice?.profiles || [];
      const currentProfile = currentProfiles.find((p) => p.targetKey === activeTarget) || currentProfiles[0];
      const showProfileBadge = currentProfiles.length > 1 && currentProfile;

      const activate = (nextKey) => {
        if (!nextKey || nextKey === activeTarget) {
          setOpen(false);
          return;
        }
        setBusy(true);
        setError('');
        setOpen(false);
        fetch(`/__dreammate/hosts/${encodeURIComponent(nextKey)}/activate`, {
          method: 'POST',
          credentials: 'same-origin',
        }).then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          window.location.reload();
        }).catch(() => {
          setBusy(false);
          setError(t('hostSwitcher.failed'));
        });
      };

      return h('div', { className: 'dm-hs', ref: rootRef },
        h('style', null, HOST_SWITCHER_STYLE),
        open ? h('div', { className: 'dm-hs-popover', role: 'menu', 'aria-label': t('hostSwitcher.menuTitle') },
          h('div', { className: 'dm-hs-head' }, t('hostSwitcher.menuTitle')),
          devices.map((device) => {
            const profiles = device.profiles || [];
            if (profiles.length <= 1) {
              const target = profiles[0];
              const isActive = target && target.targetKey === activeTarget;
              return h('button', {
                key: device.id,
                type: 'button',
                role: 'menuitemradio',
                'aria-checked': isActive ? 'true' : 'false',
                className: `dm-hs-row${isActive ? ' dm-hs-row-active' : ''}`,
                disabled: busy,
                onClick: () => { if (target) activate(target.targetKey); },
              },
                h('span', { className: 'dm-hs-group-title' },
                  h('span', { className: 'dm-hs-icon' }, hostIconSvg()),
                  h('span', { className: 'dm-hs-group-title-text' }, device.label),
                ),
                isActive ? h('span', { className: 'dm-hs-dot', 'aria-hidden': 'true' }) : null,
              );
            }
            return h('div', { key: device.id, className: 'dm-hs-group' },
              h('div', { className: 'dm-hs-group-title' },
                h('span', { className: 'dm-hs-icon' }, hostIconSvg()),
                h('span', { className: 'dm-hs-group-title-text' }, device.label),
              ),
              h('div', { className: 'dm-hs-chips' },
                profiles.map((profile) => {
                  const isActive = profile.targetKey === activeTarget;
                  return h('button', {
                    key: profile.targetKey,
                    type: 'button',
                    role: 'menuitemradio',
                    'aria-checked': isActive ? 'true' : 'false',
                    className: `dm-hs-chip${isActive ? ' dm-hs-chip-active' : ''}`,
                    disabled: busy,
                    onClick: () => activate(profile.targetKey),
                  },
                    isActive ? h('span', { className: 'dm-hs-dot', 'aria-hidden': 'true' }) : null,
                    h('span', null, profile.label),
                    profile.mode === 'shell' ? h('span', { className: 'dm-hs-chip-tag' }, t('hostSwitcher.uiBadge')) : null,
                  );
                }),
              ),
            );
          }),
          error ? h('div', { className: 'dm-hs-err', role: 'alert' }, error) : null,
        ) : null,
        h('button', {
          type: 'button',
          className: 'dm-hs-trigger',
          'aria-label': t('hostSwitcher.label'),
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          title: error || `${currentDevice?.label ?? ''}${showProfileBadge ? ` · ${currentProfile.label}` : ''}`,
          disabled: busy,
          onClick: () => setOpen((v) => !v),
        },
          h('span', { className: 'dm-hs-icon' }, hostIconSvg()),
          h('span', { className: 'dm-hs-main' },
            h('span', { className: 'dm-hs-device' }, busy ? t('hostSwitcher.switching') : (currentDevice?.label ?? '')),
            !busy && showProfileBadge ? h('span', { className: 'dm-hs-badge' }, currentProfile.label) : null,
          ),
          h('span', { className: 'dm-hs-chev' }, chevronSvg()),
        ),
      );
    }

    const EMBED_PANEL_KEY = 'dreammate-embedded-session';
    const EMBED_STYLE = `
.dm-embed-root { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0; background: var(--dsw-alias-bg-base, transparent); }
.dm-embed-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; height: 36px; padding: 0 12px; flex: none; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22)); background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06)); font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dm-embed-info { display: flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.dm-embed-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; background: var(--dsw-alias-state-business-primary, #3b82f6); }
.dm-embed-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.dm-embed-btn { height: 24px; padding: 0 8px; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 11px; cursor: pointer; }
.dm-embed-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12)); }
.dm-embed-frame { flex: 1 1 auto; width: 100%; height: 100%; border: 0; background: transparent; }
`;

    function readServiceSafe(ctx, name) {
      if (typeof ctx?.get === 'function') {
        try { return ctx.get(name); } catch { /* ignore strict proxy */ }
      }
      try { return ctx?.[name]; } catch { return undefined; }
    }

    function resolveTargetDisplay(hs, targetKey, fallbackDevice, fallbackProfile) {
      const devices = Array.isArray(hs?.devices) ? hs.devices : [];
      for (const d of devices) {
        const profiles = Array.isArray(d.profiles) ? d.profiles : [];
        for (const p of profiles) {
          if (p.targetKey === targetKey) {
            const dl = fallbackDevice || d.label || d.id;
            const pl = fallbackProfile || p.label || p.id;
            return dl && pl && dl !== pl ? `${dl} · ${pl}` : (pl || dl || targetKey);
          }
        }
      }
      const dl = fallbackDevice || '';
      const pl = fallbackProfile || '';
      return dl && pl && dl !== pl ? `${dl} · ${pl}` : (pl || dl || targetKey);
    }

    function mountEmbeddedSessionController(ctx, t) {
      if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;

      // Inside an embedded target iframe: register the native session opener so the
      // outer host can deep-link or hot-switch sessions without reloading the iframe.
      if (window.__DSH_EMBED_MODE__) {
        const openInsideEmbed = async (sessionId) => {
          if (!sessionId || typeof sessionId !== 'string') return false;
          const sessions = readServiceSafe(ctx, 'sessions');
          const uiWorkspace = readServiceSafe(ctx, 'uiWorkspace');
          if (typeof uiWorkspace?.openSession !== 'function') return false;
          const hasSummary = Boolean(sessions?.list?.getSnapshot?.()?.byId?.[sessionId]);
          if (!hasSummary && typeof sessions?.refresh === 'function') {
            try { await sessions.refresh(); } catch { /* best-effort */ }
          }
          try {
            uiWorkspace.openSession(sessionId);
            return true;
          } catch {
            if (typeof sessions?.refresh === 'function') {
              try { await sessions.refresh(); } catch { /* ignore */ }
            }
            try { uiWorkspace.openSession(sessionId); return true; } catch { return false; }
          }
        };

        const bindOpener = (scopeCtx) => {
          const prev = window.__DSH_EMBED_OPEN_SESSION__;
          window.__DSH_EMBED_OPEN_SESSION__ = (sid) => openInsideEmbed(sid);
          const pending = window.__DSH_EMBED_PENDING_SESSION__;
          if (pending) void openInsideEmbed(pending);
          scopeCtx.effect(() => () => {
            if (window.__DSH_EMBED_OPEN_SESSION__ !== prev) window.__DSH_EMBED_OPEN_SESSION__ = prev;
          });
        };

        if (typeof ctx.inject === 'function') {
          ctx.inject(['uiWorkspace'], bindOpener);
        } else if (readServiceSafe(ctx, 'uiWorkspace')) {
          bindOpener(ctx);
        }
        return;
      }

      // Outer host shell: register a native `main` panel for embedded sessions so the
      // left sidebar remains completely untouched while the right conversation pane
      // loads any target device/profile session on demand.
      const embedState = { current: null, listeners: new Set(), frameWindow: null, dismissedSessionId: '' };
      let injectedUiWorkspace = null;
      let injectedSessions = null;
      const takeoverCooldown = new Map();
      const notifyEmbed = () => {
        for (const fn of embedState.listeners) {
          try { fn(embedState.current); } catch { /* ignore */ }
        }
      };

      const extractSessionId = (raw) => {
        if (typeof raw === 'string') return raw.trim();
        if (raw && typeof raw === 'object') {
          if (typeof raw.sessionId === 'string' && raw.sessionId.trim()) return raw.sessionId.trim();
          if (typeof raw.id === 'string' && raw.id.trim()) return raw.id.trim();
        }
        return '';
      };

      const findFallbackTargetByPreset = (sessionId, explicitPreset) => {
        const hs = ensureHs();
        const sessions = injectedSessions || readServiceSafe(ctx, 'sessions');
        const recordedPreset = explicitPreset
          || sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.projectionValues?.agentPreset
          || '';
        const isSuperagentSession = /^orchestrator-/i.test(sessionId)
          || /^dsh-superagent-/i.test(String(recordedPreset));
        if (!isSuperagentSession) return null;
        const devices = Array.isArray(hs.devices) ? hs.devices : [];
        const localDevice = devices.find((d) => d.local) || devices.find((d) => d.id === hs.localDeviceId);
        const profiles = Array.isArray(localDevice?.profiles) ? localDevice.profiles : [];
        const target = profiles.find((p) => String(p.id || '').toLowerCase() === 'superagent');
        if (!target || !target.targetKey || target.targetKey === hs.activeTargetKey) return null;
        return {
          ok: true,
          sessionId,
          owned: false,
          self: false,
          external: false,
          fallback: 'preset',
          targetKey: target.targetKey,
          deviceId: target.deviceId || localDevice?.id,
          deviceLabel: localDevice?.label || localDevice?.id,
          profileId: target.id,
          label: target.label || target.id,
          mode: target.mode,
        };
      };

      const ensureHs = () => {
        window.__DSH_HOST_SWITCHER__ = window.__DSH_HOST_SWITCHER__ || {};
        return window.__DSH_HOST_SWITCHER__;
      };

      const buildUrl = (targetKey, sessionId) => {
        const hs = ensureHs();
        if (typeof hs.buildEmbedUrl === 'function') return hs.buildEmbedUrl(targetKey, sessionId);
        const base = `/__dreammate/embed/${encodeURIComponent(String(targetKey || ''))}/`;
        return sessionId ? `${base}?__dm_session=${encodeURIComponent(String(sessionId))}` : base;
      };

      const resolveOwner = (sessionId, opts) => {
        const hs = ensureHs();
        if (typeof hs.resolveSessionOwner === 'function') return hs.resolveSessionOwner(sessionId, opts);
        if (!sessionId) return Promise.resolve({ ok: false, owned: false });
        const q = opts?.fresh ? '?fresh=1' : '';
        return fetch(`/__dreammate/sessions/${encodeURIComponent(String(sessionId))}/owner${q}`, { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : { ok: false, owned: false }))
          .catch(() => ({ ok: false, owned: false }));
      };

      const DEFAULT_EMBED_IDLE_TTL_MS = 10 * 60 * 1000;
      const MAX_KEEPALIVE_FRAMES = 3;
      const iframePool = new Map();
      let activeSlotEl = null;

      const getEmbedIdleTtlMs = () => {
        const hs = ensureHs();
        const raw = Number(hs.embedIdleTtlMs);
        if (Number.isFinite(raw) && raw >= 1000) return raw;
        return DEFAULT_EMBED_IDLE_TTL_MS;
      };

      const ensureKeepAliveLayer = () => {
        let layer = document.getElementById('__dm_embed_keepalive_layer__');
        if (layer) return layer;
        if (!document.getElementById('__dm_client_embed_style__')) {
          const styleEl = document.createElement('style');
          styleEl.id = '__dm_client_embed_style__';
          styleEl.textContent = EMBED_STYLE + `
#__dm_client_embed_host__ { position: fixed; top: 0; right: 0; bottom: 0; left: 0; z-index: 950; display: none; flex-direction: column; background: var(--dsw-alias-bg-base, #fff); }
#__dm_client_embed_host__.dm-open { display: flex; }
#__dm_embed_keepalive_layer__ { position: fixed; z-index: 60; display: none; pointer-events: auto; background: var(--dsw-alias-bg-base, transparent); }
#__dm_embed_keepalive_layer__.dm-overlay-z { z-index: 960; }
#__dm_embed_keepalive_layer__ > iframe.dm-embed-frame { width: 100%; height: 100%; border: 0; display: none; }
#__dm_embed_keepalive_layer__ > iframe.dm-embed-frame.dm-frame-active { display: block; }
.dm-embed-frame-slot { flex: 1 1 auto; width: 100%; height: 100%; min-width: 0; min-height: 0; }
`;
          document.head.appendChild(styleEl);
        }
        layer = document.createElement('div');
        layer.id = '__dm_embed_keepalive_layer__';
        document.body.appendChild(layer);
        return layer;
      };

      const syncKeepAliveLayerBounds = () => {
        const layer = document.getElementById('__dm_embed_keepalive_layer__');
        if (!layer) return;
        if (!embedState.current || !activeSlotEl || !document.body?.contains(activeSlotEl)) {
          layer.style.display = 'none';
          return;
        }
        const rect = activeSlotEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          layer.style.display = 'none';
          return;
        }
        layer.style.left = `${Math.round(rect.left)}px`;
        layer.style.top = `${Math.round(rect.top)}px`;
        layer.style.width = `${Math.round(rect.width)}px`;
        layer.style.height = `${Math.round(rect.height)}px`;
        layer.style.display = 'block';
        const inOverlay = Boolean(activeSlotEl.closest('#__dm_client_embed_host__'));
        layer.classList.toggle('dm-overlay-z', inOverlay);
      };

      const destroyPoolEntry = (targetKey) => {
        const entry = iframePool.get(targetKey);
        if (!entry) return;
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        iframePool.delete(targetKey);
        if (embedState.frameWindow === entry.iframe.contentWindow) {
          embedState.frameWindow = null;
        }
        try { entry.iframe.src = 'about:blank'; } catch { /* ignore */ }
        try { entry.iframe.remove(); } catch { /* ignore */ }
      };

      const scheduleIdleDestroy = (targetKey) => {
        const entry = iframePool.get(targetKey);
        if (!entry) return;
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.hiddenAt = Date.now();
        const ttl = getEmbedIdleTtlMs();
        entry.idleTimer = setTimeout(() => {
          const cur = iframePool.get(targetKey);
          if (!cur) return;
          if (embedState.current && embedState.current.targetKey === targetKey) return;
          destroyPoolEntry(targetKey);
        }, ttl);
      };

      const parkInactiveFrames = (activeTargetKey) => {
        for (const [key, entry] of iframePool.entries()) {
          if (key === activeTargetKey) {
            if (entry.idleTimer) {
              clearTimeout(entry.idleTimer);
              entry.idleTimer = null;
            }
            entry.hiddenAt = 0;
            entry.iframe.classList.add('dm-frame-active');
          } else {
            entry.iframe.classList.remove('dm-frame-active');
            if (!entry.idleTimer) scheduleIdleDestroy(key);
          }
        }
        // Evict oldest parked frames if over keep-alive limit.
        if (iframePool.size > MAX_KEEPALIVE_FRAMES) {
          const parked = [...iframePool.entries()]
            .filter(([key]) => key !== activeTargetKey)
            .sort((a, b) => (a[1].hiddenAt || 0) - (b[1].hiddenAt || 0));
          while (iframePool.size > MAX_KEEPALIVE_FRAMES && parked.length > 0) {
            const [evictKey] = parked.shift();
            destroyPoolEntry(evictKey);
          }
        }
      };

      const acquirePoolFrame = (targetKey, sessionId, title) => {
        if (!document.body) return null;
        const layer = ensureKeepAliveLayer();
        let entry = iframePool.get(targetKey);
        if (entry) {
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = null;
          }
          entry.hiddenAt = 0;
          if (title) entry.iframe.setAttribute('title', title);
          if (sessionId && entry.lastSessionId !== sessionId) {
            entry.lastSessionId = sessionId;
            if (entry.loaded && entry.iframe.contentWindow) {
              try {
                entry.iframe.contentWindow.postMessage({ type: 'dreammate:embed-open-session', sessionId }, window.location.origin);
              } catch { /* ignore */ }
            }
          }
          return entry;
        }
        const iframe = document.createElement('iframe');
        iframe.className = 'dm-embed-frame';
        iframe.setAttribute('data-dm-pool-target', targetKey);
        iframe.setAttribute('title', title || targetKey);
        entry = {
          targetKey,
          iframe,
          loaded: false,
          lastSessionId: sessionId || '',
          idleTimer: null,
          hiddenAt: 0,
        };
        iframe.addEventListener('load', () => {
          entry.loaded = true;
          const active = embedState.current;
          if (active && active.targetKey === targetKey) {
            embedState.frameWindow = iframe.contentWindow;
            const sid = active.sessionId || entry.lastSessionId;
            if (sid && iframe.contentWindow) {
              entry.lastSessionId = sid;
              try {
                iframe.contentWindow.postMessage({ type: 'dreammate:embed-open-session', sessionId: sid }, window.location.origin);
              } catch { /* ignore */ }
            }
          }
        });
        iframe.setAttribute('src', buildUrl(targetKey, sessionId));
        layer.appendChild(iframe);
        iframePool.set(targetKey, entry);
        return entry;
      };

      const ensureOverlayHost = () => {
        let host = document.getElementById('__dm_client_embed_host__');
        if (host) return host;
        ensureKeepAliveLayer();

        host = document.createElement('div');
        host.id = '__dm_client_embed_host__';
        const bar = document.createElement('div');
        bar.className = 'dm-embed-bar';
        const info = document.createElement('div');
        info.className = 'dm-embed-info';
        const dot = document.createElement('span');
        dot.className = 'dm-embed-dot';
        const label = document.createElement('span');
        label.className = 'dm-embed-label';
        info.appendChild(dot);
        info.appendChild(label);
        const actions = document.createElement('div');
        actions.className = 'dm-embed-actions';
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.className = 'dm-embed-btn';
        switchBtn.textContent = t('embed.switchFull');
        switchBtn.addEventListener('click', () => {
          const active = embedState.current;
          if (!active?.targetKey) return;
          fetch(`/__dreammate/hosts/${encodeURIComponent(active.targetKey)}/activate`, {
            method: 'POST',
            credentials: 'same-origin',
          }).then((res) => { if (res.ok) window.location.reload(); }).catch(() => {});
        });
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'dm-embed-btn';
        closeBtn.textContent = t('embed.close');
        closeBtn.addEventListener('click', () => closeEmbeddedSession({ userDismissed: true }));
        actions.appendChild(switchBtn);
        actions.appendChild(closeBtn);
        bar.appendChild(info);
        bar.appendChild(actions);

        const slot = document.createElement('div');
        slot.className = 'dm-embed-frame-slot';
        host.appendChild(bar);
        host.appendChild(slot);
        document.body.appendChild(host);
        return host;
      };

      const syncOverlayBounds = (host) => {
        const sidebar = document.querySelector('[data-slot="sidebar"],aside[class*="sidebar" i],[class*="_sidebar_"]');
        let left = 0;
        if (sidebar) {
          const rect = sidebar.getBoundingClientRect();
          if (rect.width > 0 && rect.left <= 2 && rect.width < window.innerWidth * 0.6) {
            left = Math.round(rect.right);
          }
        }
        host.style.left = `${left}px`;
      };

      const showOverlayFallback = (state) => {
        if (!document.body) return;
        const host = ensureOverlayHost();
        const label = host.querySelector('.dm-embed-label');
        if (label) label.textContent = t('embed.banner').replace('{target}', state.targetLabel || state.targetKey);
        host.classList.add('dm-open');
        host.setAttribute('data-dm-embed-overlay-target', state.targetKey);
        syncOverlayBounds(host);
        activeSlotEl = host.querySelector('.dm-embed-frame-slot');
        const entry = acquirePoolFrame(state.targetKey, state.sessionId, state.targetLabel || state.targetKey);
        parkInactiveFrames(state.targetKey);
        if (entry?.iframe?.contentWindow) embedState.frameWindow = entry.iframe.contentWindow;
        syncKeepAliveLayerBounds();
      };

      const hideOverlayFallback = () => {
        const host = document.getElementById('__dm_client_embed_host__');
        if (!host) return;
        host.classList.remove('dm-open');
        host.removeAttribute('data-dm-embed-overlay-target');
        if (activeSlotEl && host.contains(activeSlotEl)) activeSlotEl = null;
      };

      const openEmbeddedSession = (opts) => {
        if (!opts || !opts.targetKey) return false;
        const targetKey = String(opts.targetKey);
        const sessionId = opts.sessionId ? String(opts.sessionId) : '';
        const hs = ensureHs();
        const targetLabel = resolveTargetDisplay(hs, targetKey, opts.deviceLabel, opts.profileLabel);
        const entry = acquirePoolFrame(targetKey, sessionId, targetLabel);
        const nextState = {
          targetKey,
          sessionId,
          targetLabel,
          url: buildUrl(targetKey, sessionId),
        };
        embedState.current = nextState;
        embedState.frameWindow = entry?.iframe?.contentWindow ?? null;
        parkInactiveFrames(targetKey);
        const layout = readServiceSafe(ctx, 'layout');
        let usedPanel = false;
        if (typeof layout?.selectPanel === 'function') {
          try {
            layout.selectPanel(EMBED_PANEL_KEY);
            usedPanel = true;
          } catch { /* fallback to overlay */ }
        }
        notifyEmbed();
        if (!usedPanel) {
          showOverlayFallback(nextState);
        } else {
          // If the host ignored selectPanel(EMBED_PANEL_KEY) (e.g. non-sidebar key),
          // fall back to the right-pane overlay so the session still opens seamlessly.
          setTimeout(() => {
            if (!embedState.current || embedState.current.targetKey !== nextState.targetKey) return;
            const mounted = document.querySelector(`[data-dm-embed-target="${nextState.targetKey}"]`);
            if (!mounted) showOverlayFallback(embedState.current);
          }, 120);
        }
        return true;
      };

      const closeEmbeddedSession = ({ restoreConversation = true, userDismissed = false } = {}) => {
        const closingSid = embedState.current?.sessionId || '';
        if (userDismissed && closingSid) {
          embedState.dismissedSessionId = closingSid;
        }
        if (!embedState.current) return;
        embedState.current = null;
        embedState.frameWindow = null;
        activeSlotEl = null;
        hideOverlayFallback();
        parkInactiveFrames(null);
        syncKeepAliveLayerBounds();
        notifyEmbed();
        if (restoreConversation) {
          const layout = readServiceSafe(ctx, 'layout');
          try {
            if (typeof layout?.selectPanel === 'function') layout.selectPanel(null);
          } catch { /* ignore */ }
        }
      };

      const tryTakeOverLockedSession = async (rawSessionId, opts = {}) => {
        const sessionId = extractSessionId(rawSessionId);
        if (!sessionId) return { handled: false };
        if (embedState.current && embedState.current.sessionId === sessionId) {
          return { handled: true, targetKey: embedState.current.targetKey };
        }
        if (!opts.force && embedState.dismissedSessionId === sessionId) {
          return { handled: false, dismissed: true };
        }
        const nowMs = Date.now();
        const last = takeoverCooldown.get(sessionId) ?? 0;
        if (!opts.force && nowMs - last < 2000) {
          return { handled: false, debounced: true };
        }
        takeoverCooldown.set(sessionId, nowMs);
        let owner = await resolveOwner(sessionId, opts);
        if (!(owner && owner.ok && owner.owned && !owner.self && !owner.external && owner.targetKey)) {
          const fallbackOwner = findFallbackTargetByPreset(sessionId, opts.preset);
          if (fallbackOwner) owner = fallbackOwner;
        }
        if (owner && owner.ok && !owner.self && !owner.external && owner.targetKey && (owner.owned || owner.fallback)) {
          embedState.dismissedSessionId = '';
          openEmbeddedSession({
            targetKey: owner.targetKey,
            sessionId,
            deviceLabel: owner.deviceLabel,
            profileLabel: owner.label || owner.profileId,
          });
          return { handled: true, targetKey: owner.targetKey, owner };
        }
        return { handled: false, owner };
      };

      function EmbeddedSessionPanel() {
        const [active, setActive] = useState(embedState.current);
        const slotRef = React.useRef(null);

        useEffect(() => {
          const listener = (next) => setActive(next ? { ...next } : null);
          embedState.listeners.add(listener);
          return () => { embedState.listeners.delete(listener); };
        }, []);

        useEffect(() => {
          const slot = slotRef.current;
          if (!active || !slot) {
            if (activeSlotEl === slot) activeSlotEl = null;
            syncKeepAliveLayerBounds();
            return undefined;
          }
          activeSlotEl = slot;
          const entry = acquirePoolFrame(active.targetKey, active.sessionId, active.targetLabel || active.targetKey);
          parkInactiveFrames(active.targetKey);
          if (entry?.iframe?.contentWindow) embedState.frameWindow = entry.iframe.contentWindow;
          syncKeepAliveLayerBounds();
          const onResize = () => syncKeepAliveLayerBounds();
          window.addEventListener('resize', onResize);
          let ro = null;
          if (typeof ResizeObserver === 'function') {
            ro = new ResizeObserver(onResize);
            ro.observe(slot);
          }
          return () => {
            window.removeEventListener('resize', onResize);
            if (ro) ro.disconnect();
            if (activeSlotEl === slot) {
              activeSlotEl = null;
              parkInactiveFrames(null);
              syncKeepAliveLayerBounds();
            }
          };
        }, [active?.targetKey, active?.sessionId, active?.targetLabel]);

        if (!active) return null;

        const switchFull = () => {
          fetch(`/__dreammate/hosts/${encodeURIComponent(active.targetKey)}/activate`, {
            method: 'POST',
            credentials: 'same-origin',
          }).then((res) => {
            if (res.ok) window.location.reload();
          }).catch(() => {});
        };

        return h('div', { className: 'dm-embed-root', 'data-dm-embed-target': active.targetKey },
          h('style', null, EMBED_STYLE),
          h('div', { className: 'dm-embed-bar' },
            h('div', { className: 'dm-embed-info' },
              h('span', { className: 'dm-embed-dot', 'aria-hidden': 'true' }),
              h('span', null, t('embed.banner').replace('{target}', active.targetLabel || active.targetKey)),
            ),
            h('div', { className: 'dm-embed-actions' },
              h('button', { type: 'button', className: 'dm-embed-btn', onClick: switchFull }, t('embed.switchFull')),
              h('button', { type: 'button', className: 'dm-embed-btn', onClick: () => closeEmbeddedSession({ userDismissed: true }) }, t('embed.close')),
            ),
          ),
          h('div', { ref: slotRef, className: 'dm-embed-frame-slot' }),
        );
      }

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: EMBED_PANEL_KEY }, EmbeddedSessionPanel)));
      ctx.effect(() => () => {
        for (const key of [...iframePool.keys()]) destroyPoolEntry(key);
        const layer = document.getElementById('__dm_embed_keepalive_layer__');
        if (layer) layer.remove();
      });

      const hs = ensureHs();
      if (hs.embedIdleTtlMs === undefined) hs.embedIdleTtlMs = DEFAULT_EMBED_IDLE_TTL_MS;
      hs.openEmbeddedSession = openEmbeddedSession;
      hs.closeEmbeddedSession = closeEmbeddedSession;
      hs.getEmbeddedSession = () => (embedState.current ? { ...embedState.current } : null);
      hs.getKeepAliveFrames = () => [...iframePool.values()].map((e) => ({
        targetKey: e.targetKey,
        lastSessionId: e.lastSessionId,
        loaded: e.loaded,
        active: Boolean(embedState.current && embedState.current.targetKey === e.targetKey && activeSlotEl),
        idleMs: e.hiddenAt ? Math.max(0, Date.now() - e.hiddenAt) : 0,
        ttlMs: getEmbedIdleTtlMs(),
      }));
      hs.tryTakeOverLockedSession = tryTakeOverLockedSession;

      const openLocalSessionInOuter = async (sessionId) => {
        if (!sessionId) return false;
        const uiWorkspace = injectedUiWorkspace || readServiceSafe(ctx, 'uiWorkspace');
        const sessions = injectedSessions || readServiceSafe(ctx, 'sessions');
        if (typeof uiWorkspace?.openSession !== 'function') return false;
        const hasSummary = Boolean(sessions?.list?.getSnapshot?.()?.byId?.[sessionId]);
        if (!hasSummary && typeof sessions?.refresh === 'function') {
          try { await sessions.refresh(); } catch { /* best-effort */ }
        }
        try {
          uiWorkspace.openSession(sessionId);
          return true;
        } catch {
          if (typeof sessions?.refresh === 'function') {
            try { await sessions.refresh(); } catch { /* ignore */ }
          }
          try { uiWorkspace.openSession(sessionId); return true; } catch { return false; }
        }
      };

      const handleEmbedChildSessionSelected = async (data) => {
        const sessionId = extractSessionId(data?.sessionId);
        const sourceTargetKey = typeof data?.targetKey === 'string' ? data.targetKey : '';
        if (!sessionId) return;
        const cur = embedState.current;
        if (!cur || (sourceTargetKey && cur.targetKey !== sourceTargetKey)) return;
        if (!data?.urgent && cur.sessionId === sessionId) return;

        const owner = await resolveOwner(sessionId, { fresh: Boolean(data?.urgent) });
        if (!embedState.current || embedState.current.targetKey !== cur.targetKey) return;

        // Case 1: Owned by the outer host itself (e.g. desk -> superagent embed -> subtask locked by desk).
        // Hand off directly back to the outer native host instead of nesting another iframe.
        if (owner && owner.ok && owner.owned && owner.self) {
          const prevTargetKey = cur.targetKey;
          closeEmbeddedSession({ restoreConversation: true, userDismissed: false });
          const parked = iframePool.get(prevTargetKey);
          if (parked) parked.lastSessionId = '';
          await openLocalSessionInOuter(sessionId);
          return;
        }

        // Case 2: Owned by a third local profile -> switch sibling embed at the outer level (flat, never nested).
        if (owner && owner.ok && owner.owned && !owner.self && !owner.external && owner.targetKey && owner.targetKey !== cur.targetKey) {
          openEmbeddedSession({
            targetKey: owner.targetKey,
            sessionId,
            deviceLabel: owner.deviceLabel,
            profileLabel: owner.label || owner.profileId,
          });
          return;
        }

        // Case 3: Still belongs to the current embedded target (or unowned) -> sync state in place.
        cur.sessionId = sessionId;
        const entry = iframePool.get(cur.targetKey);
        if (entry) entry.lastSessionId = sessionId;
      };

      // Cross-frame API: allow same-origin panels (such as A2A workbench) to open any
      // cross-device or cross-profile session inside the right pane without switching host,
      // and allow embedded iframes to hand off local-host sessions back to the outer shell.
      const onMessage = (event) => {
        if (event.origin !== window.location.origin) return;
        const data = event.data;
        if (data && data.type === 'dreammate:open-embedded-session' && typeof data.targetKey === 'string' && data.targetKey) {
          openEmbeddedSession({
            targetKey: data.targetKey,
            sessionId: typeof data.sessionId === 'string' ? data.sessionId : '',
            deviceLabel: typeof data.deviceLabel === 'string' ? data.deviceLabel : undefined,
            profileLabel: typeof data.profileLabel === 'string' ? data.profileLabel : undefined,
          });
          return;
        }
        if (data && data.type === 'dreammate:embed-session-selected' && typeof data.sessionId === 'string' && data.sessionId) {
          void handleEmbedChildSessionSelected(data);
        }
      };
      window.addEventListener('message', onMessage);
      ctx.effect(() => () => window.removeEventListener('message', onMessage));

      // Deep-link support: `?dmTarget=<targetKey>&dmSession=<sessionId>`.
      try {
        const params = new URLSearchParams(window.location.search);
        const dlTarget = params.get('dmTarget');
        const dlSession = params.get('dmSession') || '';
        if (dlTarget) {
          setTimeout(() => openEmbeddedSession({ targetKey: dlTarget, sessionId: dlSession }), 0);
        }
      } catch { /* ignore */ }

      // Watch active session changes in the outer sidebar:
      // 1) Selecting another local session dismisses the embedded panel cleanly.
      // 2) Selecting a session owned by another local profile (or already selected on reload)
      //    auto-embeds that profile in the right pane.
      // DSH 0.3 exposes the active selection store on `uiWorkspace.selection` (`{ sessionId }`);
      // keep `sessions.active` as a fallback for older hosts.
      let lastWatchedSessionId = '';
      const handleSessionSelection = (rawSelection) => {
        const nextId = extractSessionId(rawSelection);
        if (!nextId || nextId === lastWatchedSessionId) return;
        lastWatchedSessionId = nextId;
        if (embedState.dismissedSessionId && embedState.dismissedSessionId !== nextId) {
          embedState.dismissedSessionId = '';
        }
        if (embedState.current && embedState.current.sessionId !== nextId) {
          closeEmbeddedSession({ restoreConversation: false });
        }
        void tryTakeOverLockedSession(nextId);
      };

      const watchSelectionStore = (scopeCtx, store) => {
        if (!store || typeof store.subscribe !== 'function') return;
        const initial = store.getSnapshot?.();
        if (initial) handleSessionSelection(initial);
        const unsub = store.subscribe(() => {
          handleSessionSelection(store.getSnapshot?.());
        });
        scopeCtx.effect(() => () => { try { unsub?.(); } catch { /* ignore */ } });
      };

      const watchWorkspace = (scopeCtx) => {
        const uiWorkspace = readServiceSafe(scopeCtx, 'uiWorkspace');
        injectedUiWorkspace = uiWorkspace || injectedUiWorkspace;
        scopeCtx.effect(() => () => {
          if (injectedUiWorkspace === uiWorkspace) injectedUiWorkspace = null;
        });
        watchSelectionStore(scopeCtx, uiWorkspace?.selection);
      };

      const watchSessions = (scopeCtx) => {
        const sessions = readServiceSafe(scopeCtx, 'sessions');
        injectedSessions = sessions || injectedSessions;
        scopeCtx.effect(() => () => {
          if (injectedSessions === sessions) injectedSessions = null;
        });
        watchSelectionStore(scopeCtx, sessions?.active);
      };

      if (typeof ctx.inject === 'function') {
        ctx.inject(['uiWorkspace'], watchWorkspace);
        ctx.inject(['sessions'], watchSessions);
      } else {
        if (readServiceSafe(ctx, 'uiWorkspace')) watchWorkspace(ctx);
        if (readServiceSafe(ctx, 'sessions')) watchSessions(ctx);
      }

      // Passive error observer for native (non-ACP) session contention or cross-profile
      // preset mismatches (e.g. `resume failed for session "orchestrator-...": RemoteError:
      // Unknown agent preset: dsh-superagent-router`). Tracks `lastMatchedErrSession` so
      // closing the embed overlay does not immediately bounce back onto the same error.
      const lockOrResumeRe = /(?:session\s+"([A-Za-z0-9][A-Za-z0-9._-]{0,127})"\s+is already owned by an active write handle|resume failed for session\s+"([A-Za-z0-9][A-Za-z0-9._-]{0,127})")/i;
      const unknownPresetRe = /Unknown agent preset:\s*([A-Za-z0-9._-]+)/i;
      if (typeof MutationObserver === 'function' && document.body) {
        let lastMatchedErrSession = '';
        let scanTimer = null;
        const scanForOwnerTakeover = () => {
          scanTimer = null;
          if (embedState.current) return;
          const text = document.body?.innerText || '';
          const match = lockOrResumeRe.exec(text);
          const sid = match ? (match[1] || match[2]) : '';
          if (!sid) {
            lastMatchedErrSession = '';
            return;
          }
          if (sid === lastMatchedErrSession) return;
          lastMatchedErrSession = sid;
          const presetMatch = unknownPresetRe.exec(text);
          void tryTakeOverLockedSession(sid, {
            force: true,
            fresh: true,
            ...(presetMatch ? { preset: presetMatch[1] } : {}),
          });
        };
        const observer = new MutationObserver(() => {
          if (!scanTimer) scanTimer = setTimeout(scanForOwnerTakeover, 180);
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        // Run once on mount in case the error is already visible after reload.
        scanTimer = setTimeout(scanForOwnerTakeover, 0);
        ctx.effect(() => () => {
          if (scanTimer) clearTimeout(scanTimer);
          observer.disconnect();
        });
      }
    }

    // The footer switcher is the only way back from a remote Host, so it must not
    // depend on anything the remote Host provides. `remote` is absent whenever the
    // active Host lacks api-remotes (or its api-gateway failed to load), and
    // `dreammateRowConfig` is absent on any Host without this bundle — either
    // would take the dropdown away exactly when it is needed.
    const inject = ['slots', 'locale'];

    async function apply(ctx) {
      ctx.effect(() => ctx.locale.register(HOST_SWITCHER_NS, { zh, en }));
      const t = ctx.locale.bind(HOST_SWITCHER_NS);
      if ((window.location.protocol === 'http:' || window.location.protocol === 'https:') && !window.__DSH_EMBED_MODE__) {
        ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dreammate-host-switcher',
          locale: HOST_SWITCHER_NS,
          inject: () => ({ t }),
        }, HostSwitcherFooter)));
      }
      mountEmbeddedSessionController(ctx, t);

      // Row-config panels do need the remote RPC, which may activate after this
      // bundle. Declaring `remote` on a child plugin lets the loader wait for it
      // instead of reading `ctx.remote` while it is still undefined.
      await ctx.plugin({
        name: `${PACKAGE}/row-config-mount`,
        inject: ['remote'],
        async apply(remoteCtx) {
          let release;
          try {
            release = await remoteCtx.remote.$mount(contribution);
          } catch (error) {
            // The selected Host may be an older/different DSH installation without
            // DreamMate's row-config RPC. Host switching must still work there.
            console.warn('[dreammate] row-config RPC unavailable on active Host', error);
            return;
          }
          remoteCtx.effect(() => release);
          await remoteCtx.plugin({
            name: `${PACKAGE}/row-config-ui`,
            inject: ['slots', 'locale', `remote.${SERVICE}`],
            apply(uiCtx) {
          uiCtx.effect(() => uiCtx.locale.register(NS, { zh, en }));
          const remote = uiCtx.remote[SERVICE];
          const api = {
            read: (input) => remote.read(input),
            save: (input) => remote.save(input),
          };
          const rows = [
            ['dreammate-node', DreamMateNodePanel],
            ['yima-tailnet-trust', TailnetTrustPanel],
            ['yima-shared-loopback', SharedLoopbackPanel],
          ];
          for (const [rowId, Component] of rows) {
            uiCtx.effect(() => uiCtx.slots.inject('plugins.row.config', () => uiCtx.slots.register({
              name: 'plugins.row.config',
              key: `${PACKAGE}#${rowId}`,
              locale: NS,
              inject: () => ({ api }),
            }, Component)));
          }
            },
          });
        },
      });
    }

    return { inject, apply };
  },
});
