import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Clapperboard, LayoutTemplate, PlugZap } from 'lucide-react';
import { api, type Connection, type Project } from './api';
import { PresentationSettings } from './PresentationSettings';
import { DemoUiPresetSettings } from './DemoUiPresetSettings';

const purposeLabels: Record<string, string> = { discuss: '需求讨论', requirements: '整理材料', system: '生成系统', plan: '生成方案' };
const settingTabs = [
  { id: 'style', label: '演示系统风格', description: '选择系统配色与页面布局', icon: LayoutTemplate },
  { id: 'presentation', label: '演示表现', description: '调整录制时的指针、旁白与字幕', icon: Clapperboard },
  { id: 'connection', label: 'AI 连接', description: '管理工作台使用的 AI 连接', icon: PlugZap },
] as const;

export function SettingsPanel({ project, busy, onProjectChange }: {
  project: Project | null; busy: boolean; onProjectChange: (project: Project) => void;
}) {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionError, setConnectionError] = useState('');
  const [probing, setProbing] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<(typeof settingTabs)[number]['id']>('style');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    let alive = true;
    void api.listConnections().then((items) => { if (alive) setConnections(items); })
      .catch((error: Error) => { if (alive) setConnectionError(error.message); });
    return () => { alive = false; };
  }, []);

  async function probe(id: string) {
    setProbing(id);
    setConnectionError('');
    try {
      const result = await api.probeConnection(id);
      setConnections((items) => items.map((item) => item.id === id ? { ...item, lastProbe: { ...result, at: new Date().toISOString() } } : item));
    } catch (error) { setConnectionError(error instanceof Error ? error.message : '连接探测失败。'); }
    finally { setProbing(null); }
  }

  const availableConnections = connections.filter((item) => item.kind === 'codex_app_server' && item.enabled);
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
      <div className="settings-hub-intro"><h2>工作台设置</h2><p>分别管理演示系统外观、录制表现和 AI 连接。</p></div>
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
      <div className="panel-head"><h2>AI 连接</h2></div>
      <div className="handoff-body settings-body">
        {connectionError && <p role="alert">{connectionError}</p>}
        {availableConnections.map((item) => <div key={item.id} className="settings-connection">
          <strong>{item.name}</strong>
          <button className="text-button" type="button" disabled={probing !== null} onClick={() => void probe(item.id)}>
            {probing === item.id ? '正在检查' : '检查连接'}
          </button>
          <p>{item.lastProbe?.detail ?? '尚未检查连接'}</p>
          {item.lastProbe?.capabilities.purposes.length ? <p>适配器能力：{item.lastProbe.capabilities.purposes.map((purpose) => purposeLabels[purpose] ?? purpose).join('、')}</p> : null}
        </div>)}
        {project && <label>项目连接<select value={project.connectionId ?? ''} disabled={busy} onChange={(event) => {
          setConnectionError('');
          void api.patchProject(project.id, { connectionId: event.currentTarget.value || null })
            .then(onProjectChange).catch((error: Error) => setConnectionError(error.message));
        }}>
          <option value="">默认本机 Codex</option>
          {availableConnections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
      </div>
      </section>
    </section>
  </>;
}
