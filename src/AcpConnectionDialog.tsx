import { useEffect, useRef, useState } from 'react';
import { api, type AgentDiscovery, type AgentType, type Connection } from './api';

export function AcpConnectionDialog({ connection, onClose, onSaved }: {
  connection?: Connection; onClose: () => void; onSaved: (value: Connection) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [agents, setAgents] = useState<AgentType[]>([]);
  const [agentId, setAgentId] = useState(connection?.options?.agentId ?? '');
  const [authMethod, setAuthMethod] = useState(connection?.options?.authMethod ?? 'cli');
  const [manual, setManual] = useState(Boolean(connection));
  const [manualPath, setManualPath] = useState<string | null>(connection?.options?.executablePath ?? null);
  const [scanAttempt, setScanAttempt] = useState(0);
  const [scan, setScan] = useState<'pending' | 'complete' | 'failed'>('pending');
  const [results, setResults] = useState<AgentDiscovery[]>([]);
  const [catalogError, setCatalogError] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const detectedPath = results.find((result) => result.agentId === agentId)?.executablePath ?? '';
  const choices = manual ? agents : agents.filter(({ id }) =>
    results.some(({ agentId: foundId, status }) => foundId === id && status === 'found'));
  const agent = choices.find(({ id }) => id === agentId);
  const executablePath = manual ? manualPath ?? detectedPath : detectedPath;
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    void api.listAgentTypes(signal).then((result) => {
      if (!controller.signal.aborted) setAgents(result.filter(({ kind }) => kind === 'acp'));
    }).catch(() => { if (!controller.signal.aborted) setCatalogError(true); });
    if (!connection) {
      void api.discoverAcpAgents(signal).then((result) => {
        if (controller.signal.aborted) return;
        setResults(result);
        setScan('complete');
      }).catch(() => { if (!controller.signal.aborted) setScan('failed'); });
    }
    return () => controller.abort();
  }, [connection, scanAttempt]);

  function rescan() {
    setCatalogError(false);
    setScan('pending');
    setScanAttempt((attempt) => attempt + 1);
  }

  return <dialog ref={dialog} className="pi-connection-dialog" aria-labelledby="acp-dialog-title"
    onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!agent || saving) return;
      const fields = new FormData(event.currentTarget);
      const apiKey = String(fields.get('apiKey') ?? '').trim();
      if (authMethod === 'key' && !connection && !apiKey) {
        setError('请填写凭据。');
        return;
      }
      setSaving(true);
      setError('');
      void api.saveAcpConnection({
        agentId, authMethod, name: String(fields.get('name') ?? '').trim() || agent.name,
        executablePath: executablePath.trim() || null,
        enabled: fields.has('enabled'), ...(authMethod === 'key' && apiKey ? { apiKey } : {}),
      }, connection?.id).then(onSaved).catch((reason: Error) => setError(reason.message)).finally(() => setSaving(false));
    }}>
      <header><h2 id="acp-dialog-title">{connection ? '编辑外部 Agent' : '添加外部 Agent'}</h2></header>
      <div className="pi-dialog-body">
        <fieldset className="pi-form-fields" disabled={saving}>
          {!connection && <>
            <div className="connection-actions">
              <button className="button secondary" type="button" disabled={scan === 'pending' && !catalogError}
                onClick={rescan}>重新检测</button>
              <button className="text-button" type="button" onClick={() => setManual((active) => !active)}>
                {manual ? '使用检测结果' : '手动配置'}
              </button>
            </div>
            {!catalogError && <div role="status">
              {scan === 'pending' && '正在检测本机 Agent…'}
              {scan === 'failed' && (results.some(({ status }) => status === 'found')
                ? '本次检测失败，仍显示上一次检测结果。'
                : '检测失败。可以重新检测，或手动选择 Agent 并查看安装说明。')}
              {scan === 'complete' && agents.length > 0 && (results.some(({ status }) => status === 'found')
                ? '选择检测到的 Agent 即可填入连接配置。'
                : '未找到受支持的 CLI 或 ACP 桥。可在手动配置中查看各 Agent 的安装说明。')}
            </div>}
          </>}
          {catalogError && <div role="alert">
            无法加载 Agent 列表。
            {connection && <button className="text-button" type="button" onClick={rescan}>重新加载</button>}
          </div>}
          <label className="pi-field">Agent
            <select required value={agent?.id ?? ''} disabled={Boolean(connection) || !choices.length} onChange={(event) => {
              const selected = choices.find(({ id }) => id === event.target.value);
              setAgentId(event.target.value);
              setAuthMethod(selected?.auth?.[0]?.id ?? 'cli');
              setManualPath(null);
              setError('');
            }}>
              <option value="">请选择 Agent</option>
              {choices.map((item) => <option key={item.id} value={item.id} disabled={!item.supported}>
                {item.name} · {item.edition}
              </option>)}
            </select>
          </label>
          {agent && <div className="pi-form-fields" key={agent.id}>
            <p>{agent.guide}</p>
            <p>{agent.billing}</p>
            {!connection && <p>保存后运行完整检查，通过后即可用于项目。</p>}
            <label className="pi-field">连接名称<input name="name" defaultValue={connection?.name ?? agent.name} maxLength={512} /></label>
            <label className="pi-field">CLI 路径<input name="executablePath" value={executablePath} readOnly={!manual}
              onChange={(event) => setManualPath(event.target.value)} placeholder="留空时从本机常用位置检测" maxLength={512} /></label>
            <label className="pi-field">认证方式<select value={authMethod} onChange={(event) => setAuthMethod(event.target.value as 'cli' | 'key')}>
              {agent.auth?.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select></label>
            {authMethod === 'key' && <label className="pi-field">{agent.auth?.find(({ id }) => id === 'key')?.label}
              <input name="apiKey" type="password" autoComplete="new-password" maxLength={1200}
                required={!connection}
                placeholder={connection?.credentialConfigured ? '已保存，留空继续使用' : '输入凭据'} />
            </label>}
            <label className="pi-checkbox"><input name="enabled" type="checkbox" defaultChecked={connection?.enabled ?? true} />启用此连接</label>
          </div>}
        </fieldset>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        <button className="text-button" type="button" onClick={onClose} disabled={saving}>取消</button>
        <button className="button primary" type="submit" disabled={!agent || saving}>{saving ? '保存中…' : '保存连接'}</button>
      </footer>
    </form>
  </dialog>;
}
