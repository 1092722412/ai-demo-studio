// 自定义连接沿用 provider 字段区分协议，旧的兼容接口仍走 Chat Completions。
export const compatibleApis = new Map([
  ['openai-compatible', 'openai-completions'],
  ['openai-responses-compatible', 'openai-responses'],
  ['anthropic-compatible', 'anthropic-messages'],
]);

// 仅列出可直接使用 API Key 的服务，排除需要 OAuth、云租户或区域参数的入口。
const providers = [
  'deepseek', 'openai', 'anthropic', 'google', 'moonshotai-cn', 'minimax-cn', 'xiaomi', 'zai-coding-cn',
  'qwen-token-plan-individual-cn', 'qwen-token-plan-cn', 'kimi-coding', 'openrouter',
  'moonshotai', 'minimax', 'zai', 'xai', 'groq', 'mistral', 'nvidia', 'together', 'cerebras',
];

export async function modelProviders() {
  const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all');
  const catalog = new Map(builtinProviders().map((provider) => [provider.id, provider]));
  return providers.flatMap((id) => {
    const provider = catalog.get(id);
    if (!provider) return [];
    const models = provider.getModels().map(({ id, name, baseUrl, api }) => ({ id, name, baseUrl, api }));
    if (!models.length) return [];
    const defaultModel = models.find(({ api }) => api === 'openai-completions') ?? models[0];
    return [{ id, name: provider.name, baseUrl: defaultModel.baseUrl, models }];
  });
}
