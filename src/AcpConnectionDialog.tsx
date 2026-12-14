import { useEffect, useRef, useState } from 'react';
import { api, type AgentType, type Connection, type ConnectionSetup } from './api';

export function AcpConnectionDialog({ connection, agents, preset, onClose, onSaved }: {
  connection?: Connection; agents: AgentType[]; preset?: { agent: AgentType; path: string };
  onClose: () => void; onSaved: (result: ConnectionSetup) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [agentId, setAgentId] = useState(connection?.options?.agentId ?? preset?.agent.id ?? '');
  const [authMethod, setAuthMethod] = useState(connection?.options?.authMethod ?? preset?.agent.auth?.[0]?.id ?? 'cli');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const agent = agents.find(({ id }) => id === agentId);
  const reuseKey = Boolean(connection?.credentialConfigured && connection.options?.authMethod === 'key');
  useEffect(() => { dialog.current?.showModal(); }, []);

  return <dialog ref={dialog} className="pi-connection-dialog" aria-labelledby="acp-dialog-title"
    onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!agent || saving) return;
      const fields = new FormData(event.currentTarget);
      const apiKey = String(fields.get('apiKey') ?? '').trim();
      if (authMethod === 'key' && !reuseKey && !apiKey) {
        setError('请填写凭据。');
        return;
      }
      setSaving(true);
      setError('');
      void api.configureConnection({
        kind: 'acp', agentId, authMethod, name: String(fields.get('name') ?? '').trim() || agent.name,
        executablePath: String(fields.get('executablePath') ?? '').trim() || null,
        enabled: !connection || fields.has('enabled'), ...(authMethod === 'key' && apiKey ? { apiKey } : {}),
      }, connection).then(onSaved).catch((reason: Error) => setError(reason.message)).finally(() => setSaving(false));
    }}>
      <header><h2 id="acp-dialog-title">{connection ? '编辑外部 Agent' : '添加外部 Agent'}</h2></header>
      <div className="pi-dialog-body">
        <fieldset className="pi-form-fields" disabled={saving}>
          {!connection && !preset && <label className="pi-field">Agent
            <select required value={agentId} onChange={(event) => {
              const selected = agents.find(({ id }) => id === event.target.value);
              setAgentId(event.target.value);
              setAuthMethod(selected?.auth?.[0]?.id ?? 'cli');
              setError('');
            }}>
              <option value="">请选择 Agent</option>
              {agents.map((item) => <option key={item.id} value={item.id} disabled={!item.supported}>
                {item.name} · {item.edition}
              </option>)}
            </select>
          </label>}
          {agent && <div className="pi-form-fields" key={agent.id}>
            <details className="pi-advanced">
              <summary>{agent.name} 安装与登录说明</summary>
              <p>{agent.guide}</p>
            </details>
            <label className="pi-field">连接名称<input name="name" defaultValue={connection?.name ?? agent.name} maxLength={512} /></label>
            <label className="pi-field">CLI 路径<input name="executablePath"
              defaultValue={connection?.options?.executablePath ?? preset?.path ?? ''}
              placeholder="留空时从本机常用位置检测" maxLength={512} /></label>
            {(agent.auth?.length ?? 0) > 1 && <label className="pi-field">认证方式
              <select value={authMethod} onChange={(event) => setAuthMethod(event.target.value as 'cli' | 'key')}>
                {agent.auth?.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>}
            {authMethod === 'key' && <label className="pi-field">{agent.auth?.find(({ id }) => id === 'key')?.label}
              <input name="apiKey" type="password" autoComplete="new-password" maxLength={1200}
                required={!reuseKey} placeholder={reuseKey ? '已保存，留空继续使用' : '输入凭据'} />
            </label>}
            {connection && <label className="pi-checkbox"><input name="enabled" type="checkbox"
              defaultChecked={connection.enabled} />启用此连接</label>}
            <small className="connection-hint">连接时会调用模型，可能消耗额度。{agent.billing}</small>
          </div>}
        </fieldset>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        <button className="text-button" type="button" onClick={onClose} disabled={saving}>取消</button>
        <button className="button primary" type="submit" disabled={!agent || saving}>
          {saving ? '连接中…' : error ? '重新连接' : connection ? '保存' : '保存并连接'}
        </button>
      </footer>
    </form>
  </dialog>;
}
