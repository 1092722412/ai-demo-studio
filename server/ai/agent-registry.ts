import { findAcpExecutable } from './acp-executable.js';
import { AiTaskError, type AiAdapter } from './contracts.js';

type AuthMethod = { id: 'cli' | 'key'; label: string; env?: string };
export type AcpAgent = {
  id: string;
  name: string;
  edition: string;
  command: string;
  args: string[];
  npmEntry?: string;
  platforms: string[];
  auth: AuthMethod[];
  guide: string;
  billing: string;
};
type AcpCheck = Awaited<ReturnType<AiAdapter['probe']>> & { at: string; version: string; status: 'ready' };

const cli = { id: 'cli', label: 'CLI 账号登录' } as const;
const platforms = ['win32', 'darwin', 'linux'];
const agents: AcpAgent[] = [
  { id: 'codex-acp', name: 'Codex（ACP）', edition: 'ACP 桥接', command: 'codex-acp', args: [],
    npmEntry: '@agentclientprotocol/codex-acp', platforms, auth: [cli],
    guide: '在工作台目录运行 npm ci。若尚未登录，运行 npx --no-install codex-acp cli login。',
    billing: '按桥接所使用的 Codex 登录账号计费。' },
  { id: 'qoder', name: 'Qoder CLI', edition: '国际版', command: 'qoder', args: ['--acp'],
    npmEntry: '@qoder-ai/qodercli', platforms, auth: [cli, { id: 'key', label: 'Qoder PAT', env: 'QODER_PERSONAL_ACCESS_TOKEN' }],
    guide: '安装 Qoder CLI 后运行 qoder login。', billing: '按 Qoder CLI 所用账号的 Credits 计费。' },
  { id: 'qoder-cn', name: 'Qoder CLI', edition: '中国版', command: 'qodercn', args: ['--acp'],
    npmEntry: '@qodercn-ai/qoderclicn', platforms, auth: [cli, { id: 'key', label: 'Qoder PAT', env: 'QODER_PERSONAL_ACCESS_TOKEN' }],
    guide: '安装国内版 Qoder CLI 后运行 qodercn login。', billing: '按国内版账号和组织配置计费。' },
  { id: 'workbuddy', name: 'WorkBuddy Code CLI', edition: '本机发行版', command: 'codebuddy', args: ['--acp'],
    npmEntry: '@tencent-ai/codebuddy-code', platforms, auth: [cli],
    guide: '使用官方 CLI 登录。Windows 需要 Git for Windows 中的 Git Bash。', billing: '按 CLI 访问资格和登录账号的套餐扣费。' },
  { id: 'antigravity', name: 'Antigravity CLI', edition: 'Google', command: 'agy', args: ['acp'], platforms, auth: [cli],
    guide: '运行 agy acp --login，选择个人 Google 账号。', billing: '依 Google 账号、可用模型和套餐额度而定。' },
  { id: 'claude', name: 'Claude Code', edition: 'ACP 桥接', command: 'claude-agent-acp', args: [],
    npmEntry: '@agentclientprotocol/claude-agent-acp', platforms, auth: [{ id: 'key', label: 'Claude Console API Key', env: 'ANTHROPIC_API_KEY' }],
    guide: '安装官方 ACP Registry 列出的独立桥接版本，并填写 Claude Console API Key。',
    billing: 'Claude API 按 Console 账户计费。' },
  { id: 'trae-cn', name: 'TraeCode CLI', edition: '中国版企业席位', command: 'traecli', args: ['acp', 'serve'], platforms, auth: [cli],
    guide: '确认组织席位支持 TRAE CLI 2.0 后运行 traecli 登录。', billing: '计入目标组织的 CLI 用量，资格与扣账需验证。' },
];

export function findAcpAgent(id: unknown): AcpAgent | undefined {
  return agents.find((agent) => agent.id === id);
}

export function canUseConnection({ kind, options }: { kind: string; options: unknown }): boolean {
  if (kind === 'api_key') return true;
  if (kind !== 'acp' || !options || typeof options !== 'object' || !('agentId' in options)) return false;
  const agent = findAcpAgent(options.agentId);
  return Boolean(agent?.platforms.includes(process.platform) && readAcpCheck(options));
}

export function readAcpCheck(options: unknown): AcpCheck | undefined {
  if (!options || typeof options !== 'object' || !('acpCheck' in options)) return;
  const check = options.acpCheck as AcpCheck | null;
  if (check?.status === 'ready' && check.available && check.version && check.at &&
      check.checks?.startup && check.checks.structuredOutput && check.checks.tools) return check;
}

export function listAgentTypes() {
  return [
    { id: 'pi', name: 'Pi', kind: 'api_key' },
    ...agents.map(({ id, name, edition, auth, platforms, guide, billing }) => ({
      id, name, edition, kind: 'acp', auth: auth.map(({ id, label }) => ({ id, label })),
      guide, billing, supported: platforms.includes(process.platform),
    })),
  ];
}

export async function discoverAcpAgents() {
  return Promise.all(agents.map(async (agent) => {
    const agentId = agent.id;
    if (!agent.platforms.includes(process.platform)) return { agentId, status: 'unsupported', executablePath: null };
    try {
      const { executablePath } = await findAcpExecutable(agent, { localOnly: true });
      return { agentId, status: 'found', executablePath };
    } catch (error) {
      if (!(error instanceof AiTaskError) || error.code !== 'CONNECTION_UNAVAILABLE') throw error;
      return { agentId, status: 'not_found', executablePath: null };
    }
  }));
}
