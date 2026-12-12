import { randomUUID } from 'node:crypto';
import type { AiAdapter, AiCapabilities, ResolvedConnection } from './ai/contracts.js';
import { canUseConnection, findAcpAgent, readAcpCheck } from './ai/agent-registry.js';
import { createCredentialService, credentialStore, type CredentialStore } from './credentials.js';
import type { ConnectionRecord, StudioRepository } from './store/repository.js';

type ProbeResult = Awaited<ReturnType<AiAdapter['probe']>>;
type Probes = Partial<Record<ConnectionRecord['kind'], Pick<AiAdapter, 'probe'>>>;
const kinds = ['codex_app_server', 'external', 'api_key', 'acp'] as const;
const optionFields = ['maxSteps', 'timeoutMs', 'maxOutputBytes'];

export function createConnectionsService(repository: StudioRepository, probes: Probes = {}, storage: CredentialStore = credentialStore) {
  const credentials = createCredentialService(storage);
  const lastProbes = new Map<string, ProbeResult & { at: string }>();
  function find(id: string) {
    const connection = repository.getConnection(id);
    if (!connection) throw new ConnectionError('VALIDATION_FAILED', 404, '未找到连接。');
    return connection;
  }
  function summary(connection: ConnectionRecord) {
    const { credentialRef, ...fields } = connection;
    return { ...fields, selectable: connection.enabled && canUseConnection(connection),
      credentialConfigured: Boolean(credentialRef), lastProbe: lastProbes.get(connection.id) ??
        (connection.kind === 'acp' ? readAcpCheck(connection.options) : undefined) ?? null };
  }
  function commit(connection: ConnectionRecord, previous: ConnectionRecord | null) {
    return repository.transaction((tx) => {
      if (previous && tx.hasActiveConnectionTask(previous.id)) {
        throw new ConnectionError('RESOURCE_BUSY', 409, '连接正在被任务使用。');
      }
      if (previous && JSON.stringify(tx.getConnection(previous.id)) !== JSON.stringify(previous)) {
        throw new ConnectionError('EDIT_CONFLICT', 409, '连接已有修改，请重新读取。');
      }
      const saved = tx.saveConnection(connection);
      lastProbes.delete(connection.id);
      return summary(saved);
    });
  }
  async function save(id: string | null, body: unknown, clear = false) {
    const previous = id ? find(id) : null;
    if (previous && repository.hasActiveConnectionTask(previous.id)) {
      throw new ConnectionError('RESOURCE_BUSY', 409, '连接正在被任务使用。');
    }
    const input = record(body);
    const accepted = ['name', 'kind', 'provider', 'model', 'baseUrl', 'options', 'enabled', 'apiKey', 'agentId', 'executablePath', 'authMethod'];
    if (Object.keys(input).some((key) => !accepted.includes(key))) invalid();
    const kind = input.kind ?? previous?.kind;
    if (!kinds.includes(kind as ConnectionRecord['kind']) || (previous && kind !== previous.kind)) invalid('kind');
    if (kind === 'codex_app_server' && !previous) invalid('kind');
    if (kind !== 'acp' && ['agentId', 'executablePath', 'authMethod'].some((key) => Object.hasOwn(input, key))) invalid('kind');
    const name = optionalText(input.name, previous?.name ?? null, 'name');
    if (!name) invalid('name');
    const now = new Date().toISOString();
    const next: ConnectionRecord = {
      id: id ?? 'conn-' + randomUUID(),
      name, kind: kind as ConnectionRecord['kind'],
      provider: optionalText(input.provider, previous?.provider ?? null, 'provider'),
      model: optionalText(input.model, previous?.model ?? null, 'model'),
      baseUrl: baseUrl(optionalText(input.baseUrl, previous?.baseUrl ?? null, 'baseUrl')),
      options: input.options === undefined ? previous?.options ?? {} : options(input.options),
      enabled: input.enabled === undefined ? previous?.enabled ?? true : flag(input.enabled),
      credentialRef: previous?.credentialRef ?? null,
      createdAt: previous?.createdAt ?? now, updatedAt: now,
    };
    let storesKey = kind === 'api_key';
    if (kind === 'acp') {
      if (['provider', 'model', 'baseUrl', 'options'].some((key) => Object.hasOwn(input, key))) invalid('kind');
      const old = previous ? resolveConnection(previous) : null;
      const agent = findAcpAgent(input.agentId ?? old?.agentId);
      if (!agent || (old && old.agentId !== agent.id)) invalid('agentId');
      const auth = agent.auth.find(({ id }) => id === (input.authMethod ?? old?.authMethod ?? agent.auth[0].id));
      if (!auth) invalid('authMethod');
      const executablePath = optionalText(input.executablePath, old?.executablePath ?? null, 'executablePath');
      storesKey = auth.id === 'key';
      if (!storesKey && input.apiKey !== undefined) invalid('apiKey');
      if (old?.authMethod === 'key' && !storesKey) clear = true;
      const acpCheck = !clear && input.apiKey === undefined && old?.authMethod === auth.id &&
        (old.executablePath ?? null) === executablePath ? readAcpCheck(previous?.options) : undefined;
      next.options = { agentId: agent.id, authMethod: auth.id, executablePath, ...(acpCheck ? { acpCheck } : {}) };
      next.provider = agent.id;
    }
    if (!clear) checkOfficialModelId(next);
    if (!clear && input.apiKey === undefined) {
      if (previous?.credentialRef && !sameService(previous, next)) {
        throw new ConnectionError('VALIDATION_FAILED', 422, '更改模型服务商或 API 地址后，请填写 API Key。', 'apiKey');
      }
      return commit(next, previous);
    }
    if (!clear && !storesKey) invalid('apiKey');
    const secret = clear ? null : readApiKey(input.apiKey);
    try {
      return await credentials.save(next.id, next.credentialRef, secret,
        (credentialRef) => commit({ ...next, credentialRef }, previous));
    } catch (error) {
      if (error instanceof ConnectionError) throw error;
      throw new ConnectionError('CONNECTION_UNAVAILABLE', 503, '无法保存或清理连接凭据。');
    }
  }
  async function runProbe(connection: ConnectionRecord, suppliedKey?: string, full = false): Promise<ProbeResult> {
    checkOfficialModelId(connection);
    const adapter = probes[connection.kind];
    let result: ProbeResult;
    if (!connection.enabled || !adapter) {
      result = { available: false, capabilities: emptyCapabilities(), detail: connection.enabled ? '该连接类型尚未接入。' : '此连接已停用。' };
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        result = await Promise.race([
          (async () => {
            const resolved = resolveConnection(connection);
            const usesKey = resolved.kind === 'api-key' || (resolved.kind === 'acp' && resolved.authMethod === 'key');
            const credential = usesKey ? suppliedKey ?? await credentials.read(connection.credentialRef) : null;
            if (connection.kind === 'api_key' && !credential) throw new ConnectionError('AUTH_REQUIRED', 401, '请先配置连接凭据。');
            const result = await adapter.probe({ ...resolved, credential }, { full });
            const detail = connection.kind === 'external' || (credential && result.detail.includes(credential))
              ? result.available ? '连接探测通过。' : '连接探测未通过，请检查服务与凭据配置。'
              : result.detail;
            return {
              available: result.available === true,
              capabilities: {
                streamText: result.capabilities.streamText === true, resume: result.capabilities.resume === true,
                cancel: result.capabilities.cancel === true, tools: result.capabilities.tools === true,
                structuredOutput: result.capabilities.structuredOutput === true,
                purposes: result.capabilities.purposes.filter((purpose) => ['discuss', 'requirements', 'system', 'plan', 'handoff'].includes(purpose)),
              },
              detail,
              ...(connection.kind !== 'external' ? { checks: result.checks, model: result.model,
                ...(result.status ? { status: result.status } : {}), ...(result.version ? { version: result.version } : {}) } : {}),
            };
          })(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new ConnectionError('TIMEOUT', 504, '连接探测超时。')), 80_000);
          }),
        ]);
      } catch (error) {
        if (error instanceof ConnectionError) throw error;
        throw new ConnectionError('CONNECTION_UNAVAILABLE', 503, '连接探测失败。');
      } finally {
        clearTimeout(timer);
      }
    }
    return result;
  }
  return {
    list: () => repository.listConnections().map(summary),
    create: (body: unknown) => save(null, body),
    update: (id: string, body: unknown) => save(id, body),
    clearCredential: (id: string) => save(id, {}, true),
    async probeDraft(body: unknown) {
      const input = record(body);
      if (Object.keys(input).some((key) => !['connectionId', 'provider', 'model', 'baseUrl', 'apiKey'].includes(key))) invalid();
      const id = optionalText(input.connectionId, null, 'connectionId');
      const previous = id ? find(id) : null;
      if (previous && previous.kind !== 'api_key') invalid('connectionId');
      const provider = optionalText(input.provider, null, 'provider');
      const model = optionalText(input.model, null, 'model');
      const address = baseUrl(optionalText(input.baseUrl, null, 'baseUrl'));
      if (!provider) invalid('provider');
      if (!model) invalid('model');
      if (provider === 'openai-compatible' && !address) invalid('baseUrl');
      const now = new Date().toISOString();
      const draft: ConnectionRecord = {
        id: id ?? 'probe-' + randomUUID(), name: 'Pi', kind: 'api_key', enabled: true, model, provider, baseUrl: address,
        options: {}, credentialRef: null, createdAt: now, updatedAt: now,
      };
      if (previous && sameService(previous, draft)) draft.credentialRef = previous.credentialRef;
      const secret = input.apiKey === undefined ? undefined : readApiKey(input.apiKey);
      if (!secret && !draft.credentialRef) {
        throw new ConnectionError('AUTH_REQUIRED', 401, '请填写当前模型服务的 API Key。', 'apiKey');
      }
      return runProbe(draft, secret);
    },
    async probe(id: string, body?: unknown) {
      const connection = find(id);
      const input = body == null ? {} : record(body);
      if (Object.keys(input).some((key) => key !== 'full') || (input.full !== undefined && typeof input.full !== 'boolean')) invalid('full');
      const full = input.full === true;
      const result = await runProbe(connection, undefined, full);
      const snapshot = { ...result, at: new Date().toISOString() };
      const current = repository.transaction((tx) => {
        if (JSON.stringify(tx.getConnection(id)) !== JSON.stringify(connection)) return false;
        if (connection.kind === 'acp' && connection.enabled) {
          const options = { ...(connection.options as Record<string, unknown>) };
          const checkedVersion = readAcpCheck(options)?.version;
          if (full || (checkedVersion && snapshot.version && checkedVersion !== snapshot.version)) {
            delete options.acpCheck;
            if (full && readAcpCheck({ acpCheck: snapshot })) options.acpCheck = snapshot;
            tx.saveConnection({ ...connection, options, updatedAt: snapshot.at });
          }
        }
        return true;
      });
      if (current) lastProbes.set(id, snapshot);
      return result;
    },
  };
}

function checkOfficialModelId(connection: ConnectionRecord): void {
  if (connection.kind !== 'api_key' || connection.provider !== 'deepseek' ||
      connection.model?.toLowerCase() !== 'deepseek-v4.1-flash-1017') return;
  if (connection.baseUrl && new URL(connection.baseUrl).origin !== 'https://api.deepseek.com') return;
  throw new ConnectionError('VALIDATION_FAILED', 422,
    'DeepSeek 官方 API 的模型 ID 是 deepseek-flash。请用它调用 DeepSeek-V4.1-Flash-1017。', 'model');
}

function sameService(left: ConnectionRecord, right: ConnectionRecord): boolean {
  return resolveConnection(left).provider === resolveConnection(right).provider && left.baseUrl === right.baseUrl;
}

function readApiKey(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1200 || /[\r\n\0]/.test(value)) invalid('apiKey');
  return value;
}

export function resolveConnection(connection: ConnectionRecord): ResolvedConnection {
  const kind = connection.kind === 'codex_app_server' ? 'codex' : connection.kind === 'api_key' ? 'api-key' : connection.kind;
  const result: ResolvedConnection = { id: connection.id, kind, provider: connection.provider ?? kind, model: connection.model ?? '', baseUrl: connection.baseUrl };
  if (kind === 'acp' && connection.options && typeof connection.options === 'object') {
    const fields = connection.options as Record<string, unknown>;
    for (const name of ['agentId', 'authMethod', 'executablePath'] as const) {
      if (typeof fields[name] === 'string') result[name] = fields[name];
    }
    result.checkedVersion = readAcpCheck(fields)?.version;
  }
  return result;
}

class ConnectionError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string, readonly field?: string) { super(message); }
}

function emptyCapabilities(): AiCapabilities {
  return { streamText: false, resume: false, cancel: false, tools: false, structuredOutput: false, purposes: [] };
}

function invalid(field?: string): never {
  throw new ConnectionError('VALIDATION_FAILED', 422, '连接配置字段无效。', field);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function optionalText(value: unknown, previous: string | null, field: string): string | null {
  if (value === undefined) return previous;
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 512) invalid(field);
  return value.trim();
}

function baseUrl(value: string | null): string | null {
  if (value === null) return null;
  let url: URL;
  try { url = new URL(value); } catch { return invalid('baseUrl'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) invalid('baseUrl');
  return url.href;
}

function options(value: unknown) {
  const fields = Object.entries(record(value));
  for (const [key, setting] of fields) {
    if (!optionFields.includes(key) || typeof setting !== 'number' || !Number.isSafeInteger(setting) || setting <= 0) invalid('options');
  }
  return Object.fromEntries(fields);
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid('enabled');
  return value;
}
