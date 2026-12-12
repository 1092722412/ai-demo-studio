import { useRef, useState, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import { Clapperboard, LayoutTemplate, PlugZap, Plus, Terminal } from 'lucide-react';
import { api, ApiError, type Connection, type NewProjectConnection, type Project } from './api';
import { PresentationSettings } from './PresentationSettings';
import { DemoUiPresetSettings } from './DemoUiPresetSettings';
import { ConnectionCheck, PiConnectionDialog } from './PiConnectionDialog';
import { AcpConnectionDialog } from './AcpConnectionDialog';

const settingTabs = [
  { id: 'style', label: '演示系统风格', description: '选择系统配色与页面布局', icon: LayoutTemplate },
  { id: 'presentation', label: '演示表现', description: '调整录制时的指针、旁白与字幕', icon: Clapperboard },
  { id: 'connection', label: 'AI 连接', description: '管理工作台使用的 AI 连接', icon: PlugZap },
] as const;

export function SettingsPanel({ project, busy, onProjectChange, connections, setConnections, connectionListError,
  newProjectConnection, onNewProjectConnectionChange }: {
  project: Project | null; busy: boolean; onProjectChange: (project: Project) => void;
  connections: Connection[]; setConnections: Dispatch<SetStateAction<Connection[]>>; connectionListError: string;
  newProjectConnection: NewProjectConnection | null; onNewProjectConnectionChange: (value: NewProjectConnection) => void;
}) {
  const [connectionError, setConnectionError] = useState('');
  const [probing, setProbing] = useState<string | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  const [editingPi, setEditingPi] = useState<Connection | 'new' | null>(null);
  const [editingAcp, setEditingAcp] = useState<Connection | 'new' | null>(null);
  const [activeTab, setActiveTab] = useState<(typeof settingTabs)[number]['id']>('style');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  async function probe(id: string, full = false) {
    setProbing(id);
    setConnectionError('');
    try {
      await api.probeConnection(id, full);
      const refreshed = (await api.listConnections()).find((item) => item.id === id);
      if (refreshed) setConnections((items) => items.map((item) => item.id === id ? refreshed : item));
    } catch (error) { setConnectionError(error instanceof Error ? error.message : '连接探测失败。'); }
    finally { setProbing(null); }
  }

  const selectableConnections = connections.filter((item) => item.selectable ?? (item.kind === 'api_key' && item.enabled));
  const defaultId = newProjectConnection?.connectionId ?? '';

  async function changeDefault(id: string) {
    if (!newProjectConnection || savingDefault) return;
    setSavingDefault(true);
    setConnectionError('');
    try {
      onNewProjectConnectionChange(await api.saveNewProjectConnection(id || null, newProjectConnection.editToken));
    } catch (reason) {
      setConnectionError(reason instanceof Error ? reason.message : '无法设置默认连接。');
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
      <div className="panel-head connections-heading">
        <h2>AI 连接</h2>
        <div className="connection-actions">
          <button className="button secondary" type="button" disabled={busy}
            onClick={() => { setConnectionError(''); setEditingPi('new'); }}><Plus size={16} aria-hidden="true" />添加 Pi 连接</button>
          <button className="button primary" type="button" disabled={busy}
            onClick={() => { setConnectionError(''); setEditingAcp('new'); }}><Plus size={16} aria-hidden="true" />添加外部 Agent</button>
        </div>
      </div>
      <div className="handoff-body connection-settings">
        {(connectionError || connectionListError) && <p role="alert">{connectionError || connectionListError}</p>}
        <label className="connection-project">新项目默认使用
          <select value={defaultId}
            disabled={!newProjectConnection || savingDefault} onChange={(event) => void changeDefault(event.currentTarget.value)}>
            <option value="">请选择默认连接</option>
            {defaultId && !selectableConnections.some(({ id }) => id === defaultId) &&
              <option value={defaultId} disabled>当前默认连接不可用</option>}
            {selectableConnections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <ul className="connection-list" aria-label="已配置的 AI 连接">
          {connections.filter(({ kind }) => kind !== 'codex_app_server').map((item) => {
            const pi = item.kind === 'api_key';
            const acp = item.kind === 'acp';
            const legacy = item.kind === 'external';
            const Icon = pi ? PlugZap : Terminal;
            const result = item.lastProbe;
            const checking = probing === item.id;
            const acpStatus = { startup: '启动通过', auth_required: '需登录或配置凭据', ready: '检查通过', failed: '检查失败' };
            const status = legacy ? '待重新配置' : !item.enabled ? '已停用' : checking ? '检查中'
              : result?.status ? acpStatus[result.status] : !result ? '未检查' : !result.available ? '检查失败'
              : result.checks && !result.checks.tools ? '材料读取未通过' : '检查通过';
            return <li key={item.id} className="connection-item">
              <div className="connection-row">
                <span className="connection-icon"><Icon size={19} aria-hidden="true" /></span>
                <div className="connection-name">
                  <strong>{item.name}</strong>
                  <small>{acp ? [result?.version, item.selectable ? '可用于项目' : '待通过完整检查'].filter(Boolean).join(' · ')
                    : result?.model || item.model || (legacy ? '请添加可用的 AI 连接' : '使用连接的模型配置')}</small>
                </div>
                <span className="connection-status" data-status={checking || !result || result.status === 'startup' ? 'neutral' :
                  !result.available || (result.checks && !result.checks.tools) ? 'attention' : 'ready'} role="status">{status}</span>
                <div className="connection-actions">
                  {!legacy && <button className="button secondary" type="button" disabled={probing !== null || !item.enabled}
                    onClick={() => void probe(item.id)}>{acp ? '检查启动' : '检查连接'}</button>}
                  {acp && <button className="button secondary" type="button" disabled={probing !== null || !item.enabled}
                    onClick={() => void probe(item.id, true)}>完整检查（可能消耗额度）</button>}
                  {pi && <button className="text-button" type="button" disabled={busy || probing !== null}
                    onClick={() => { setConnectionError(''); setEditingPi(item); }}>编辑</button>}
                  {acp && <button className="text-button" type="button" disabled={busy || probing !== null}
                    onClick={() => { setConnectionError(''); setEditingAcp(item); }}>编辑</button>}
                </div>
              </div>
              {!checking && result && <details className="connection-details">
                <summary>检查详情</summary>
                {acp ? <>
                  <p>{result.detail}</p>
                  {result.capabilities.purposes.length > 0 && <p>支持的项目流程：{result.capabilities.purposes.map((purpose) =>
                    ({ discuss: '项目对话', requirements: '需求分析', system: '系统生成', plan: '方案核对' }[purpose] ?? purpose)).join('、')}</p>}
                  {result.checks?.startup && <p>ACP 握手已通过。</p>}
                  {result.checks && (result.status === 'ready' || result.status === 'failed') && <p>
                    结构化回复 {result.checks.structuredOutput ? '通过' : '未通过'} · 项目读取 {result.checks.tools ? '通过' : '未通过'}</p>}
                </> : <ConnectionCheck result={result} />}
              </details>}
            </li>;
          })}
        </ul>
        {project && <label className="connection-project">当前项目使用<select value={project.connectionId ?? ''} disabled={busy} onChange={(event) => {
          setConnectionError('');
          void api.patchProject(project.id, { connectionId: event.currentTarget.value || null })
            .then(onProjectChange).catch((error: Error) => setConnectionError(error.message));
        }}>
          <option value="">请选择项目连接</option>
          {project.connectionId && !selectableConnections.some(({ id }) => id === project.connectionId) &&
            <option value={project.connectionId} disabled>当前项目连接不可用</option>}
          {selectableConnections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
      </div>
      </section>
    </section>
    {editingPi && <PiConnectionDialog connection={editingPi === 'new' ? undefined : editingPi} busy={busy}
      onClose={() => setEditingPi(null)} onSaved={(saved) => {
        setConnections((items) => editingPi === 'new' ? [...items, saved] : items.map((item) => item.id === saved.id ? saved : item));
        setEditingPi(null);
      }} />}
    {editingAcp && <AcpConnectionDialog connection={editingAcp === 'new' ? undefined : editingAcp}
      onClose={() => setEditingAcp(null)} onSaved={(saved) => {
        setConnections((items) => editingAcp === 'new' ? [...items, saved] : items.map((item) => item.id === saved.id ? saved : item));
        setEditingAcp(null);
      }} />}
  </>;
}
