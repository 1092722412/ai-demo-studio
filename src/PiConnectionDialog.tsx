import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, FlaskConical, X } from 'lucide-react';
import { api, type Connection, type ConnectionProbe } from './api';

const providers = [
  { id: 'deepseek', label: 'DeepSeek 官方' },
  { id: 'openai', label: 'OpenAI 官方' },
  { id: 'openai-compatible', label: '自定义兼容接口' },
];
const officialModels = new Map([
  ['deepseek', [
    { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
    { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
  ]],
  ['openai', [
    { id: 'gpt-5.5', label: 'GPT-5.5' },
    { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini' },
  ]],
]);

export function ConnectionCheck({ result }: { result: ConnectionProbe }) {
  const checks = result.checks;
  return <div className="connection-check-result">
    <p>{result.detail}</p>
    {checks && <ul>
      {([
        ['Agent 启动', checks.startup],
        ['模型回复', checks.structuredOutput],
        ['材料读取', checks.tools],
      ] as const).map(([label, passed], index) => <li key={label}>
        <span>{label}</span><span className={passed ? 'check-passed' : ''}>
          {passed ? '通过' : index > 0 && !checks.startup ? '未执行' : '未通过'}
        </span>
      </li>)}
    </ul>}
  </div>;
}

export function PiConnectionDialog({ connection, busy, onClose, onSaved }: {
  connection?: Connection; busy: boolean; onClose: () => void; onSaved: (connection: Connection) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const initialProvider = connection?.provider ?? (connection ? 'api-key' : 'deepseek');
  const initialModel = connection?.model ?? '';
  const [provider, setProvider] = useState(initialProvider);
  const [modelId, setModelId] = useState(initialModel);
  const [manualModel, setManualModel] = useState(Boolean(initialModel &&
    !officialModels.get(initialProvider)?.some(({ id }) => id === initialModel)));
  const [address, setAddress] = useState(connection?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [advanced, setAdvanced] = useState(Boolean(connection?.baseUrl));
  const [pending, setPending] = useState<'save' | 'check' | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ConnectionProbe | null>(null);
  const custom = provider === 'openai-compatible' || !providers.some(({ id }) => id === provider);
  const addressVisible = custom || advanced;
  const baseUrl = (addressVisible ? address.trim() : '') || null;
  let normalizedAddress = baseUrl;
  try { if (baseUrl) normalizedAddress = new URL(baseUrl).href; } catch { /* 表单负责校验地址。 */ }
  const modelOptions = officialModels.get(provider);
  const selectedModel = !manualModel ? modelOptions?.find(({ id }) => id === modelId) : undefined;
  const reuseKey = Boolean(connection?.credentialConfigured && provider === initialProvider &&
    normalizedAddress === connection.baseUrl);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function resetFeedback() {
    setResult(null);
    setError('');
  }

  async function submit(form: HTMLFormElement, action: 'save' | 'check') {
    if (pending || !form.reportValidity()) return;
    const fields = new FormData(form);
    const model = modelId.trim();
    const key = apiKey.trim();
    if (!model || (!key && !reuseKey) || (custom && !baseUrl)) {
      setError('请选择模型或填写模型 ID，并填写当前服务所需的连接信息。');
      return;
    }
    const input = { provider, model, baseUrl, ...(key ? { apiKey: key } : {}) };
    setPending(action);
    setError('');
    try {
      if (action === 'check') {
        setResult(null);
        setResult(await api.probePiDraft(input, connection?.id));
      } else {
        const defaultName = providers.find(({ id }) => id === provider)?.label ?? 'Pi';
        const name = String(fields.get('name') ?? '').trim() || selectedModel?.label || `${defaultName} · ${model}`.slice(0, 512);
        const saved = await api.savePiConnection({ ...input, name }, connection?.id);
        onSaved(result ? { ...saved, lastProbe: { ...result, at: new Date().toISOString() } } : saved);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请重试。');
    } finally {
      setPending(null);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy) void submit(event.currentTarget, 'save');
  }

  return <dialog ref={dialog} className="pi-connection-dialog" aria-labelledby="pi-dialog-title"
    onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}>
    <form onSubmit={save}>
      <header>
        <h2 id="pi-dialog-title">{connection ? '编辑 Pi 连接' : '添加 Pi 连接'}</h2>
        <button className="button secondary pi-icon-button" type="button" onClick={onClose} disabled={Boolean(pending)} aria-label="关闭">
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <div className="pi-dialog-body">
        <fieldset className="pi-form-fields" disabled={Boolean(pending)}>
          <fieldset className="pi-providers">
            <legend>你的 API Key 来自哪里？</legend>
            <div>
              {[...providers, ...(!providers.some(({ id }) => id === initialProvider)
                ? [{ id: initialProvider, label: '当前服务' }] : [])].map(({ id, label }) => <label key={id}>
                <input type="radio" name="provider" value={id} checked={id === provider} onChange={() => {
                  setProvider(id);
                  const restoredModel = id === initialProvider ? initialModel : '';
                  setModelId(restoredModel);
                  setManualModel(Boolean(restoredModel && !officialModels.get(id)?.some((entry) => entry.id === restoredModel)));
                  setAddress(id === initialProvider ? connection?.baseUrl ?? '' : '');
                  setAdvanced(id === initialProvider && Boolean(connection?.baseUrl));
                  setApiKey('');
                  setShowKey(false);
                  resetFeedback();
                }} />
                <span>{label}</span>
              </label>)}
            </div>
          </fieldset>
          {addressVisible && <label className="pi-field">API 地址
            <input name="baseUrl" type="url" value={address} placeholder="https://api.example.com/v1" maxLength={512} required={custom}
              aria-describedby="pi-address-help" onChange={(event) => { setAddress(event.target.value); resetFeedback(); }} />
            <small id="pi-address-help">填写服务商给出的 Base URL。</small>
          </label>}
          <div className="pi-field"><label htmlFor="pi-api-key">API Key</label>
            <span className="pi-key-field">
              <input id="pi-api-key" name="apiKey" type={showKey ? 'text' : 'password'} autoComplete="new-password" value={apiKey}
                placeholder={reuseKey ? '已保存，留空继续使用' : '粘贴 API Key'} maxLength={1200} required={!reuseKey}
                onChange={(event) => { setApiKey(event.target.value); resetFeedback(); }} />
              <button className="button secondary pi-icon-button" type="button" disabled={!apiKey}
                aria-label={showKey ? '隐藏 API Key' : '显示 API Key'} onClick={() => setShowKey(!showKey)}>
                {showKey ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              </button>
            </span>
          </div>
          {modelOptions && <label className="pi-field">模型
            <select name="modelChoice" value={manualModel ? 'manual' : modelId} required
              aria-describedby={selectedModel ? 'pi-chosen-model-id' : undefined} onChange={(event) => {
                const choice = event.target.value;
                setManualModel(choice === 'manual');
                setModelId(choice === 'manual' ? '' : choice);
                resetFeedback();
              }}>
              <option value="" disabled>请选择模型</option>
              {modelOptions.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              <option value="manual">手动填写模型 ID</option>
            </select>
            {selectedModel && <small id="pi-chosen-model-id">API 模型 ID <code>{selectedModel.id}</code></small>}
          </label>}
          {(!modelOptions || manualModel) && <label className="pi-field">模型 ID
            <input name="model" value={modelId} placeholder="填写服务商提供的模型 ID" required maxLength={512}
              onChange={(event) => { setModelId(event.target.value); resetFeedback(); }} />
          </label>}
          {(!custom || connection) && <details className="pi-advanced">
            <summary>高级设置</summary>
            {connection && <label className="pi-field">连接名称<input name="name" defaultValue={connection.name} maxLength={512} /></label>}
            {!custom && <label className="pi-checkbox"><input type="checkbox" checked={advanced}
              onChange={(event) => { setAdvanced(event.target.checked); resetFeedback(); }} />使用自定义 API 地址</label>}
          </details>}
        </fieldset>
        {error && <p className="notice" role="alert">{error}</p>}
        <div aria-live="polite">
          {pending === 'check' ? <p className="pi-check-progress">正在检查模型回复和材料读取…</p> : result && <ConnectionCheck result={result} />}
        </div>
      </div>
      <footer>
        <button className="button secondary" type="button" disabled={Boolean(pending)} onClick={(event) => {
          if (event.currentTarget.form) void submit(event.currentTarget.form, 'check');
        }}><FlaskConical size={16} aria-hidden="true" />{pending === 'check' ? '检查中…' : '检查连接'}</button>
        <button className="text-button" type="button" onClick={onClose} disabled={Boolean(pending)}>取消</button>
        <button className="button primary" type="submit" disabled={busy || Boolean(pending)}>{pending === 'save' ? '保存中…' : '保存连接'}</button>
      </footer>
    </form>
  </dialog>;
}
