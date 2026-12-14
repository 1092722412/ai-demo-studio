import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import { Clapperboard, LayoutTemplate, PlugZap, Plus, Terminal } from 'lucide-react';
import { api, ApiError, type AgentType, type Connection, type ConnectionInput, type ConnectionSetup,
  type NewProjectConnection } from './api';
import { PresentationSettings } from './PresentationSettings';
import { DemoUiPresetSettings } from './DemoUiPresetSettings';
import { PiConnectionDialog } from './PiConnectionDialog';
import { AcpConnectionDialog } from './AcpConnectionDialog';

type DetectedAgent = { agent: AgentType; path: string };

const settingTabs = [
  { id: 'style', label: '演示系统风格', description: '选择系统配色与页面布局', icon: LayoutTemplate },
  { id: 'presentation', label: '演示表现', description: '调整录制时的指针、旁白与字幕', icon: Clapperboard },
  { id: 'connection', label: 'AI 连接', description: '管理工作台使用的 AI 连接', icon: PlugZap },
] as const;

export function SettingsPanel({ busy, connections, setConnections, connectionListError,
  newProjectConnection, onNewProjectConnectionChange }: {
  busy: boolean;
  connections: Connection[]; setConnections: Dispatch<SetStateAction<Connection[]>>; connectionListError: string;
  newProjectConnection: NewProjectConnection | null; onNewProjectConnectionChange: (value: NewProjectConnection) => void;
}) {
  const [connectionError, setConnectionError] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [savingDefault, setSavingDefault] = useState(false);
  const [editingPi, setEditingPi] = useState<Connection | 'new' | null>(null);
  const [editingAcp, setEditingAcp] = useState<{ connection?: Connection; preset?: DetectedAgent } | null>(null);
  const [activeTab, setActiveTab] = useState<(typeof settingTabs)[number]['id']>('style');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [agents, setAgents] = useState<AgentType[]>([]);
  const [detected, setDetected] = useState<DetectedAgent[]>([]);
  const [scanAttempt, setScanAttempt] = useState(0);
  const [scan, setScan] = useState<'pending' | 'complete' | 'failed'>('pending');

  useEffect(() => {
    if (activeTab !== 'connection') return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    setScan('pending');
    void Promise.allSettled([api.listAgentTypes(signal), api.discoverAcpAgents(signal)]).then(([catalog, discovery]) => {
      if (controller.signal.aborted) return;
      if (catalog.status === 'fulfilled') setAgents(catalog.value.filter((item) => item.kind === 'acp'));
      if (catalog.status === 'rejected' || discovery.status === 'rejected') {
        setScan('failed');
        return;
      }
      setDetected(discovery.value.flatMap((item) => {
        const agent = catalog.value.find(({ id }) => id === item.agentId);
        return agent?.supported && item.status === 'found' ? [{ agent, path: item.executablePath }] : [];
      }));
      setScan('complete');
    });
    return () => controller.abort();
  }, [activeTab, scanAttempt]);

  const configured = connections.filter(({ kind }) => kind !== 'codex_app_server');
  const available = detected.filter(({ agent, path }) => !configured.some(({ options }) =>
    options?.agentId === agent.id && (!options.executablePath || options.executablePath === path)));
  const locked = busy || !!pending || savingDefault;

  function saved({ connection, newProjectConnection }: ConnectionSetup) {
    const previous = connections.find(({ id }) => id === connection.id);
    const verified = connection.lastProbe?.status === 'ready' && connection.lastProbe.at !== previous?.lastProbe?.at;
    if (!verified && previous?.issue) connection = { ...connection, issue: previous.issue };
    setConnections((items) => items.some(({ id }) => id === connection.id)
      ? items.map((item) => item.id === connection.id ? connection : item) : [...items, connection]);
    onNewProjectConnectionChange(newProjectConnection);
    setEditingAcp(null);
    setEditingPi(null);
    if (verified) setFailures((items) => ({ ...items, [connection.id]: '', [connection.options?.agentId ?? '']: '' }));
    setConnectionError('');
  }

  async function connect(key: string, input: ConnectionInput, previous?: Connection) {
    if (locked) return;
    setPending(key);
    setConnectionError('');
    try {
      saved(await api.configureConnection(input, previous));
    } catch (error) {
      const message = error instanceof Error ? error.message : '连接失败，请稍后重试。';
      setFailures((items) => ({ ...items, [key]: message }));
    } finally { setPending(null); }
  }

  const selectableConnections = connections.filter((item) => item.selectable ?? (item.kind === 'api_key' && item.enabled));
  const selectedId = newProjectConnection?.connectionId ?? '';

  async function changeConnection(id: string) {
    if (!newProjectConnection || locked || id === selectedId) return;
    setSavingDefault(true);
    setConnectionError('');
    try {
      onNewProjectConnectionChange(await api.saveNewProjectConnection(id || null, newProjectConnection.editToken));
    } catch (reason) {
      setConnectionError(reason instanceof Error ? reason.message : '无法切换 AI 连接。');
      if (reason instanceof ApiError && reason.status === 409) {
        try { onNewProjectConnectionChange(await api.readNewProjectConnection()); } catch { /* 保留保存失败的提示。 */ }
      }
    } finally {
      setSavingDefault(false);
    }
  }
  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>) {
    const current = settingTabs.findIndex(({ id }) => id === activeTab);
    const next = event.key === 'ArrowRight' ? (current + 1) % settingTabs.length
      : event.key === 'ArrowLeft' ? (current + settingTabs.length - 1) % settingTabs.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? settingTabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    setActiveTab(settingTabs[next].id);
    tabRefs.current[next]?.focus();
  }
  return <>
    <section className="settings-hub" aria-label="工作台设置">
      <div className="settings-hub-tabs" role="tablist" aria-label="设置分类">
        {settingTabs.map(({ id, label, description, icon: Icon }, index) => <button key={id} type="button" role="tab"
          id={`settings-tab-${id}`} aria-controls={`settings-panel-${id}`} aria-selected={activeTab === id}
          tabIndex={activeTab === id ? 0 : -1} ref={(node) => { tabRefs.current[index] = node; }}
          onClick={() => setActiveTab(id)} onKeyDown={navigateTabs}>
          <Icon size={18} aria-hidden="true" /><span><strong>{label}</strong><small>{description}</small></span>
        </button>)}
      </div>
      <div id="settings-panel-style" role="tabpanel" aria-labelledby="settings-tab-style" hidden={activeTab !== 'style'}>
        <DemoUiPresetSettings />
      </div>
      <div id="settings-panel-presentation" role="tabpanel" aria-labelledby="settings-tab-presentation" hidden={activeTab !== 'presentation'}>
        <PresentationSettings />
      </div>
      <section className="panel settings-connection-panel" id="settings-panel-connection" role="tabpanel"
        aria-labelledby="settings-tab-connection" hidden={activeTab !== 'connection'}>
        <div className="connection-settings">
          {(connectionError || connectionListError) && <p role="alert">{connectionError || connectionListError}</p>}
          <div className="connection-target">
            <label className="connection-project">使用的 AI 连接
              <select value={selectedId} disabled={!newProjectConnection || locked}
                onChange={(event) => void changeConnection(event.currentTarget.value)}>
                <option value="">请选择 AI 连接</option>
                {selectedId && !selectableConnections.some(({ id }) => id === selectedId) &&
                  <option value={selectedId} disabled>所选连接不可用</option>}
                {selectableConnections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <small>所有项目统一使用此连接</small>
          </div>
          <div className="connection-columns">
            <section>
              <h2>已配置的连接</h2>
              {!configured.length && <p className="connection-empty">首次连接成功后，所有项目会自动使用它。</p>}
              <ul className="connection-list" aria-label="已配置的 AI 连接">
                {configured.map((item) => {
                  const pi = item.kind === 'api_key';
                  const legacy = item.kind === 'external';
                  const Icon = pi ? PlugZap : Terminal;
                  const connecting = pending === item.id;
                  const failure = failures[item.id] || item.issue || (item.lastProbe?.status === 'failed' ||
                    item.lastProbe?.status === 'auth_required' ? item.lastProbe.detail : '');
                  const ready = !failure && item.enabled && item.selectable && item.lastProbe?.status === 'ready';
                  const status = connecting ? '连接中…' : legacy ? '请重新添加' : !item.enabled ? '已停用'
                    : failure ? '连接异常' : ready ? '已连接' : pi && item.credentialConfigured ? '已配置' : '待连接';
                  return <li key={item.id} className="connection-item">
                    <div className="connection-row">
                      <span className="connection-icon"><Icon size={19} aria-hidden="true" /></span>
                      <div className="connection-name">
                        <strong title={item.name}>{item.name}</strong>
                        {selectedId === item.id && <span className="connection-default">已选用</span>}
                      </div>
                      <span className="connection-status" role="status" data-status={connecting ? 'neutral'
                        : ready ? 'ready' : failure ? 'attention' : 'neutral'}>{status}</span>
                      {!legacy && <div className="connection-actions">
                        {!ready && item.enabled && !connecting &&
                          <button className="button secondary" type="button" disabled={locked}
                            onClick={() => void connect(item.id, { reconnect: true }, item)}>
                            {failure || item.lastProbe ? '重新连接' : '连接'}
                          </button>}
                        <button className="text-button" type="button" disabled={locked || (!pi && !agents.length)}
                          onClick={() => pi ? setEditingPi(item) : setEditingAcp({ connection: item })}>编辑</button>
                      </div>}
                    </div>
                    {!connecting && item.enabled && failure && <p className="connection-error" role="alert">{failure}</p>}
                    {item.credentialCleanupPending && <p className="connection-error" role="status">
                      当前配置已保存。未使用的凭据尚未清理，工作台下次启动时会重试。
                    </p>}
                  </li>;
                })}
              </ul>
            </section>
            <section>
              <h2>添加连接</h2>
              <ul className="connection-list" aria-label="可添加的 AI 连接">
                {available.map(({ agent, path }) => {
                  const cli = agent.auth?.[0]?.id === 'cli';
                  const connecting = pending === agent.id;
                  const failure = failures[agent.id];
                  return <li key={agent.id} className="connection-item">
                    <div className="connection-row">
                      <span className="connection-icon"><Terminal size={19} aria-hidden="true" /></span>
                      <div className="connection-name">
                        <strong>{agent.name}{agent.id.startsWith('qoder') && ' · ' + agent.edition}</strong>
                        <small>{cli ? '已在本机发现' : '需要 API Key'}</small>
                      </div>
                      <button className="button primary" type="button" disabled={locked} onClick={() => {
                        if (!cli) return setEditingAcp({ preset: { agent, path } });
                        void connect(agent.id, { kind: 'acp', name: agent.name, agentId: agent.id,
                          authMethod: 'cli', enabled: true, executablePath: path });
                      }}>{connecting ? '连接中…' : !cli ? '配置' : failure ? '重新连接' : '一键连接'}</button>
                    </div>
                    {failure && !connecting && <p className="connection-error" role="alert">{failure}</p>}
                  </li>;
                })}
                <li className="connection-item">
                  <div className="connection-row">
                    <span className="connection-icon"><PlugZap size={19} aria-hidden="true" /></span>
                    <div className="connection-name"><strong>模型 API</strong><small>自定义 API 地址，或选择预设服务商</small></div>
                    <button className="button secondary" type="button" disabled={locked}
                      onClick={() => setEditingPi('new')}><Plus size={16} aria-hidden="true" />添加</button>
                  </div>
                </li>
              </ul>
              {scan === 'pending' && <p role="status">正在查找本机 Agent…</p>}
              {scan === 'failed' && <p role="alert">无法获取本机 Agent 列表。
                <button type="button" className="text-button" onClick={() => setScanAttempt((n) => n + 1)}>重试</button></p>}
              <button type="button" className="text-button connection-manual" disabled={locked || !agents.length}
                onClick={() => setEditingAcp({})}>手动添加其他 Agent</button>
            </section>
          </div>
          <small className="connection-hint">连接或重新连接时会调用模型，可能消耗额度。打开设置和修改名称不会调用模型。</small>
        </div>
      </section>
    </section>
    {editingPi && <PiConnectionDialog connection={editingPi === 'new' ? undefined : editingPi} busy={busy}
      onClose={() => setEditingPi(null)} onSaved={saved} />}
    {editingAcp && <AcpConnectionDialog {...editingAcp} agents={agents} onClose={() => setEditingAcp(null)} onSaved={saved} />}
  </>;
}
