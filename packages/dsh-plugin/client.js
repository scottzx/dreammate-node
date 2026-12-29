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

    // The footer switcher is the only way back from a remote Host, so it must not
    // depend on anything the remote Host provides. `remote` is absent whenever the
    // active Host lacks api-remotes (or its api-gateway failed to load), and
    // `dreammateRowConfig` is absent on any Host without this bundle — either
    // would take the dropdown away exactly when it is needed.
    const inject = ['slots', 'locale'];

    async function apply(ctx) {
      ctx.effect(() => ctx.locale.register(HOST_SWITCHER_NS, { zh, en }));
      if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
        ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dreammate-host-switcher',
          locale: HOST_SWITCHER_NS,
          inject: () => ({ t: ctx.locale.bind(HOST_SWITCHER_NS) }),
        }, HostSwitcherFooter)));
      }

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
