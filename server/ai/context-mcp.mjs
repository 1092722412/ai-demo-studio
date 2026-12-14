import { readFile } from 'node:fs/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callProjectTool, demoSystemTool, operationPlanTool, projectTools, requirementsTool } from './project-tools.mjs';

const [contextFile, projectRoot, systemRoot = projectRoot] = process.argv.slice(2);
const probe = contextFile === '--acp-probe';
const advisory = contextFile === '--acp-read';
const plan = contextFile === '--acp-plan';
const system = contextFile === '--acp-system';
const requirements = ['plain', 'scoped', 'storyboard'].includes(projectRoot) ? requirementsTool(projectRoot) : null;
const acp = probe || advisory || plan || system || contextFile === '--acp';
const server = new Server({ name: 'ai-demo-studio', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: probe ? projectTools.filter(({ name }) => name === 'read_attachment')
    : advisory ? projectTools.filter(({ name }) => ['get_demo_brief', 'read_attachment', 'get_current_source'].includes(name))
    : [...projectTools, ...(plan ? [operationPlanTool] : []), ...(system ? [demoSystemTool] : []),
      ...(acp && requirements ? [requirements] : [])],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    if (acp) {
      const response = await fetch(process.env.STUDIO_MCP_ENDPOINT, {
        method: 'POST', redirect: 'error',
        headers: { authorization: 'Bearer ' + process.env.STUDIO_MCP_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify(params), signal: AbortSignal.timeout(20000),
      });
      if (response.ok) return await response.json();
      throw new Error('项目工具已失效');
    }
    const context = JSON.parse(await readFile(contextFile, 'utf8'));
    return await callProjectTool(context, projectRoot, systemRoot, params);
  } catch {
    return { isError: true, content: [{ type: 'text', text: '读取当前项目上下文失败。' }] };
  }
});

await server.connect(new StdioServerTransport());
