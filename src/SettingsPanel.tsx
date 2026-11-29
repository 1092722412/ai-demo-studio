import { useEffect, useState } from 'react';
import { PanelLeft, ShieldCheck, Table2 } from 'lucide-react';
import { api, type Connection, type Project } from './api';
import { PresentationSettings } from './PresentationSettings';
import generationRules from '../shared/generation-rules.json';

const purposeLabels: Record<string, string> = { discuss: '需求讨论', requirements: '整理材料', system: '生成系统', plan: '生成方案' };

export function SettingsPanel({ project, busy, onProjectChange }: {
  project: Project | null; busy: boolean; onProjectChange: (project: Project) => void;
}) {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionError, setConnectionError] = useState('');
  const [probing, setProbing] = useState<string | null>(null);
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
  return <>
    <PresentationSettings />
    <section className="panel generation-rules" aria-labelledby="generation-rules-title">
      <header className="presentation-heading">
        <span className="presentation-icon"><ShieldCheck size={23} aria-hidden="true" /></span>
        <div>
          <h2 id="generation-rules-title">生成校验要求</h2>
          <p>新生成的版本通过以下检查后发布。失败原因见项目对话的「调用过程」。</p>
        </div>
      </header>
      <div className="generation-rule-grid">
        {generationRules.map((rule) => {
          const Icon = rule.id === 'navigation' ? PanelLeft : Table2;
          return <article key={rule.id} className="generation-rule">
            <header className="generation-rule-heading">
              <Icon size={19} aria-hidden="true" />
              <h3>{rule.title}</h3>
            </header>
            <dl>
              <div><dt>使用组件</dt><dd>{rule.component}</dd></div>
              <div><dt>适用范围</dt><dd>{rule.scope}</dd></div>
              <div><dt>通过标准</dt><dd>{rule.check}</dd></div>
              <div><dt>可调样式</dt><dd>{rule.styling}</dd></div>
            </dl>
          </article>;
        })}
      </div>
    </section>
    <section className="panel">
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
  </>;
}
