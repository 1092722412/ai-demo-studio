import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { api, type Connection, type ConnectionSetup, type ModelProvider } from './api';

const customProviders = [
  { id: 'openai-compatible', name: 'OpenAI 兼容', path: '/chat/completions', example: 'https://api.example.com/v1' },
  { id: 'openai-responses-compatible', name: 'OpenAI Responses', path: '/responses', example: 'https://api.example.com/v1' },
  { id: 'anthropic-compatible', name: 'Anthropic Messages', path: '/v1/messages', example: 'https://api.example.com' },
];
const compatibleAddresses = [
  { name: '阿里云百炼（北京）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { name: '硅基流动', url: 'https://api.siliconflow.cn/v1' },
  { name: '智谱开放平台', url: 'https://open.bigmodel.cn/api/paas/v4' },
];
const providerNames: Record<string, string> = {
  google: 'Google Gemini', 'moonshotai-cn': '月之暗面 Kimi（国内）', 'minimax-cn': 'MiniMax（国内）',
  'zai-coding-cn': '智谱 GLM Coding Plan（国内）', xiaomi: '小米 MiMo',
  'qwen-token-plan-individual-cn': '千问 Token Plan（国内个人版）', 'qwen-token-plan-cn': '千问 Token Plan（国内团队版）',
};

export function PiConnectionDialog({ connection, busy, onClose, onSaved }: {
  connection?: Connection; busy: boolean; onClose: () => void; onSaved: (result: ConnectionSetup) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const initialProvider = connection?.provider ?? (connection ? 'api-key' : customProviders[0].id);
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [provider, setProvider] = useState(initialProvider);
  const [modelId, setModelId] = useState(connection?.model ?? '');
  const [address, setAddress] = useState(connection?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const custom = customProviders.find(({ id }) => id === provider);
  const preset = providers.find(({ id }) => id === provider);
  const selectedModel = preset?.models.find(({ id }) => id === modelId.trim());
  const legacyAddress = provider === initialProvider && Boolean(connection?.baseUrl);
  const editable = Boolean(custom || legacyAddress);
  const baseUrl = editable ? address.trim() || null : null;
  let parsed: URL | undefined;
  try { if (baseUrl) parsed = new URL(baseUrl); } catch { /* 提交时提示地址格式。 */ }
  const reuseKey = Boolean(connection?.credentialConfigured && provider === initialProvider &&
    (parsed?.href ?? baseUrl) === connection.baseUrl);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const controller = new AbortController();
    void api.listModelProviders(controller.signal).then(setProviders)
      .catch(() => { if (!controller.signal.aborted) setCatalogFailed(true); });
    return () => { controller.abort(); element?.close(); };
  }, []);

  function changeProvider(id: string) {
    setProvider(id);
    setAddress(id === initialProvider ? connection?.baseUrl ?? '' : '');
    setModelId(id === initialProvider ? connection?.model ?? '' : '');
    setApiKey('');
    setShowKey(false);
    setError('');
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || pending) return;
    const fields = new FormData(event.currentTarget);
    const model = modelId.trim();
    const key = apiKey.trim();
    if (!model || (!key && !reuseKey) || (custom && !baseUrl)) {
      setError('请填写模型 ID、API Key 和所需的 API 地址。');
      return;
    }
    if (baseUrl && (!parsed || !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username || parsed.password || parsed.search || parsed.hash)) {
      setError('请填写以 https:// 或 http:// 开头的基础地址，不要包含凭据、查询参数或锚点。');
      return;
    }
    if (parsed && custom && /\/(chat\/completions|responses|messages|models)\/?$/i.test(parsed.pathname)) {
      setError('请填写基础地址，去掉末尾的请求路径。工作台会自动追加 ' + custom.path + '。');
      return;
    }
    const service = compatibleAddresses.find(({ url }) => url === baseUrl)?.name ?? parsed?.hostname ??
      providerNames[provider] ?? preset?.name ?? provider;
    const name = String(fields.get('name') ?? '').trim() || (selectedModel?.name || `${service} · ${model}`).slice(0, 512);
    setPending(true);
    setError('');
    try {
      onSaved(await api.configureConnection({ kind: 'api_key', provider, model, baseUrl, name,
        ...(key ? { apiKey: key } : {}), enabled: true }, connection));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '连接失败，请重试。');
    } finally {
      setPending(false);
    }
  }

  return <dialog ref={dialog} className="pi-connection-dialog" aria-labelledby="pi-dialog-title"
    onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}>
    <form onSubmit={save}>
      <header>
        <h2 id="pi-dialog-title">{connection ? '编辑模型 API' : '添加模型 API'}</h2>
        <button className="button secondary pi-icon-button" type="button" onClick={onClose} disabled={pending} aria-label="关闭">
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <div className="pi-dialog-body">
        <fieldset className="pi-form-fields" disabled={pending} onChange={() => setError('')}>
          <label className="pi-field">服务商或接口类型
            <select name="provider" value={provider} onChange={(event) => changeProvider(event.target.value)}>
              <optgroup label="自定义接口">
                {customProviders.map((item) => <option key={item.id} value={item.id}>自定义 · {item.name}</option>)}
              </optgroup>
              <optgroup label="预设服务商">
                {!preset && !custom && <option value={provider}>{providerNames[provider] ?? provider}</option>}
                {providers.map((item) => <option key={item.id} value={item.id}>{providerNames[item.id] ?? item.name}</option>)}
              </optgroup>
            </select>
          </label>
          {catalogFailed && <small role="status">暂时无法加载预设服务商，可以继续填写自定义接口。</small>}
          {editable ? <label className="pi-field">API 地址（Base URL）
            <input name="baseUrl" type="url" value={address} placeholder={custom?.example ?? 'https://api.example.com/v1'}
              autoComplete="off" spellCheck={false} maxLength={512} required={Boolean(custom)}
              list={provider === 'openai-compatible' ? 'pi-addresses' : undefined}
              onChange={(event) => { setAddress(event.target.value); setApiKey(''); setShowKey(false); }} />
            <datalist id="pi-addresses">
              {compatibleAddresses.map(({ name, url }) => <option key={url} value={url}>{name}</option>)}
            </datalist>
            {custom && <small>填写基础地址，无需追加 {custom.path}。</small>}
          </label> : preset && <div className="pi-endpoint">API 地址 <code>{selectedModel?.baseUrl ?? preset.baseUrl}</code></div>}
          <div className="pi-field"><label htmlFor="pi-api-key">API Key</label>
            <span className="pi-key-field">
              <input id="pi-api-key" name="apiKey" type={showKey ? 'text' : 'password'} autoComplete="new-password" value={apiKey}
                placeholder={reuseKey ? '已保存，留空继续使用' : '粘贴 API Key'} maxLength={1200} required={!reuseKey}
                onChange={(event) => setApiKey(event.target.value)} />
              <button className="button secondary pi-icon-button" type="button" disabled={!apiKey}
                aria-label={showKey ? '隐藏 API Key' : '显示 API Key'} onClick={() => setShowKey(!showKey)}>
                {showKey ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              </button>
            </span>
            {connection?.credentialConfigured && !reuseKey && <small>服务商或地址已更改，请填写对应的密钥。</small>}
          </div>
          <label className="pi-field">模型 ID
            <input name="model" value={modelId} maxLength={512} required autoComplete="off" spellCheck={false}
              placeholder={preset ? '从列表选择，或直接输入模型 ID' : '输入服务商提供的模型 ID'} list={preset ? 'pi-models' : undefined}
              onChange={(event) => setModelId(event.target.value)} />
            {preset && <datalist id="pi-models">
              {preset.models.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </datalist>}
          </label>
          <label className="pi-field">连接名称（可选）
            <input name="name" defaultValue={connection?.name ?? ''} maxLength={512} placeholder="留空时根据服务和模型自动命名" />
          </label>
        </fieldset>
        {error && <p className="notice" role="alert">{error}</p>}
        <p className="connection-hint">保存时会调用模型验证连接，可能消耗额度。仅改名不会调用模型。</p>
      </div>
      <footer>
        <button className="text-button" type="button" onClick={onClose} disabled={pending}>取消</button>
        <button className="button primary" type="submit" disabled={busy || pending}>
          {pending ? '连接中…' : connection?.enabled ? '保存' : '保存并连接'}
        </button>
      </footer>
    </form>
  </dialog>;
}
