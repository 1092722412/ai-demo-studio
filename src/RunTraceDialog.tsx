import { useEffect, useMemo, useRef, useState } from 'react';
import { Background, Controls, ReactFlow, type Edge, type Node as FlowNode } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { TaskEvent } from './api';
import { useTaskEvents, type StreamStatus } from './useTaskEvents';
import generationRules from '../shared/generation-rules.json';

export type RunTraceView = { projectId: string; taskId: string };
type Span = {
  id: string; parentId?: string; name: string; state: string; tool?: string;
  argumentCount?: number; issueCount?: number; rules?: string[]; errorCode?: string;
  deliverySource?: 'tool' | 'messages' | 'legacy_text'; fragmentCount?: number;
};
type Node = Span & { startedAt?: string; endedAt?: string; children: Node[] };

const names: Record<string, string> = {
  round: 'AI 轮次', system_repair: '系统修复轮次', plan_repair: '方案修复轮次',
  agent_coordinator: '总控决策', agent_inspect: '资料核对', agent_requirements: '需求分析',
  agent_system: '系统开发', agent_plan: '方案编排',
  acp_launch: '准备 ACP 启动', acp_spawn: '启动 ACP 进程', initialize: 'ACP 握手', 'session/new': '新建会话',
  'session/resume': '恢复会话', 'session/load': '加载会话', 'session/prompt': '执行 AI 请求',
  acp_tool: 'ACP 工具通知', project_tool: '项目 MCP 工具', acp_delivery: '验证 Agent 交付', generation_check: '系统生成校验',
  plan_check: '操作方案校验', publish: '构建与发布源码',
};
const statusNames: Record<string, string> = {
  running: '运行中', succeeded: '成功', failed: '失败', cancelled: '已取消', interrupted: '已中断', unreported: '未上报结束状态',
};
const phaseNames: Record<string, string> = {
  queued: '任务排队', running: '任务执行中', waiting_input: '等待人工输入', cancelling: '正在停止',
  build_system: '构建与发布源码', prepare: '准备', record: '录制', render: '渲染',
};
const errorNames: Record<string, string> = {
  TIMEOUT: '执行超时', WORKER_LOST: '执行进程中断', AUTH_REQUIRED: '需要登录或检查凭据',
  TOOL_FAILED: '工具报告失败', OUTPUT_INVALID: '返回结果未通过检查', GENERATION_CHECK_UNAVAILABLE: '校验环境不可用',
};

function readTrace(events: TaskEvent[]) {
  const spans = new Map<string, Node>();
  let terminal: TaskEvent | undefined;
  const progress: string[] = [];
  for (const event of events) {
    const { type, payload, at } = event;
    if (type === 'trace.span') {
      const span = payload as Span;
      const previous = spans.get(span.id);
      spans.set(span.id, { ...span, startedAt: previous?.startedAt ?? (span.state === 'running' ? at : undefined),
        endedAt: span.state === 'running' ? undefined : at, children: [] });
    } else if (type === 'task.started') {
      progress.push('任务已提交');
    } else if (type === 'task.phase') {
      const phase = String(payload.phase);
      if (phaseNames[phase]) progress.push(phaseNames[phase]);
      if (phase === 'build_system') spans.set('publication', {
        id: 'publication', name: 'publish', state: 'running', startedAt: at, children: [],
      });
    } else if (type === 'tool.started') {
      progress.push('开始工具调用');
    } else if (type === 'tool.finished') {
      progress.push(payload.ok === false ? '工具调用失败' : payload.ok === true ? '工具调用完成' : '工具结束状态未上报');
    } else if (type === 'task.succeeded' || type === 'task.failed' || type === 'task.cancelled' || type === 'task.interrupted') {
      terminal = event;
    }
  }
  const terminalState = terminal?.type.slice(5);
  const publication = spans.get('publication');
  if (publication && terminal && terminalState) {
    publication.endedAt = terminal.at;
    publication.state = terminal.payload.sourcePublished ? 'succeeded' : terminalState === 'succeeded' ? 'unreported' : terminalState;
    if (typeof terminal.payload.errorCode === 'string') publication.errorCode = terminal.payload.errorCode;
  }
  const roots: Node[] = [];
  for (const span of spans.values()) {
    if (terminal && span.state === 'running') span.state = 'unreported';
    const parent = span.parentId ? spans.get(span.parentId) : undefined;
    if (parent && parent !== span) parent.children.push(span);
    else roots.push(span);
  }
  return { roots, spans, progress, terminal, terminalState };
}

function rowLabel(node: Node) {
  return names[node.name] + (node.tool ? ' · ' + node.tool : '');
}

function TraceTree({ nodes, selected, onSelect }: { nodes: Node[]; selected: string; onSelect: (id: string) => void }) {
  return <ul className="trace-tree">{nodes.map((node) => {
    const label = <><span>{rowLabel(node)}</span><small data-state={node.state}>{statusNames[node.state]}</small></>;
    return <li key={node.id} data-selected={selected === node.id}>{node.children.length ? (
      <details open>
        <summary onClick={() => onSelect(node.id)}>{label}</summary>
        <TraceTree nodes={node.children} selected={selected} onSelect={onSelect} />
      </details>
    ) : <button type="button" aria-pressed={selected === node.id} onClick={() => onSelect(node.id)}>{label}</button>}</li>;
  })}</ul>;
}

function TraceGraph({ roots, selected, onSelect }: { roots: Node[]; selected: string; onSelect: (id: string) => void }) {
  const { nodes, edges } = useMemo(() => {
    const nodes: FlowNode[] = [];
    const edges: Edge[] = [];
    function visit(node: Node, depth: number, parentId?: string) {
      nodes.push({
        id: node.id, position: { x: depth * 204, y: nodes.length * 60 },
        data: { label: <button type="button" aria-pressed={node.id === selected} onClick={(event) => {
          event.stopPropagation();
          onSelect(node.id);
        }}>{rowLabel(node)}<small data-state={node.state}>{statusNames[node.state]}</small></button> },
        className: 'trace-graph-node',
        ariaLabel: `${rowLabel(node)}，${statusNames[node.state]}`,
      });
      if (parentId) edges.push({ id: node.id, source: parentId, target: node.id, type: 'smoothstep' });
      for (const child of node.children) visit(child, depth + 1, node.id);
    }
    for (const root of roots) visit(root, 0);
    return { nodes, edges };
  }, [roots, selected, onSelect]);
  return <div className="trace-graph">
    <ReactFlow nodes={nodes} edges={edges} onNodeClick={(_, node) => onSelect(node.id)}
      elementsSelectable={false} nodesFocusable={false} edgesFocusable={false}
      nodesDraggable={false} nodesConnectable={false} deleteKeyCode={null} fitView
      minZoom={0.15} maxZoom={1.5} fitViewOptions={{ maxZoom: 1, padding: 0.1 }}>
      <Background /><Controls showInteractive={false} />
    </ReactFlow>
  </div>;
}

export function RunTraceDialog({ view, onClose }: { view: RunTraceView; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [status, setStatus] = useState<StreamStatus | 'loading'>('loading');
  const [selected, setSelected] = useState('');
  const [graph, setGraph] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useTaskEvents(view.taskId, (event) => setEvents((current) => [...current, event]), view.projectId, setStatus);
  const { roots, spans, progress, terminal, terminalState } = useMemo(() => readTrace(events), [events]);
  const detail = spans.get(selected) ?? [...spans.values()].find(({ state }) => state === 'failed') ?? roots[0];
  const duration = detail?.endedAt && detail.startedAt
    ? Math.max(0, Date.parse(detail.endedAt) - Date.parse(detail.startedAt)) : undefined;
  const ruleNames = detail?.rules?.map((id) => generationRules.find((rule) => rule.id === id)?.title ?? id);
  const hasTrace = events.some(({ type }) => type === 'trace.span');
  return <dialog ref={dialog} className="ai-input-dialog trace-dialog" aria-labelledby="trace-heading"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header><h2 id="trace-heading">运行轨迹</h2><button type="button" className="button secondary" autoFocus onClick={onClose}>关闭</button></header>
    <div className="ai-input-body">
      {status === 'loading' && <p role="status">正在读取轨迹…</p>}
      {status === 'retrying' && <p role="status">连接中断，正在接续读取…</p>}
      {status === 'unavailable' && <p role="alert">此任务的轨迹不可读取。</p>}
      {terminalState && <p className="trace-result">任务{statusNames[terminalState]}
        {Boolean(terminal?.payload.sourcePublished) && ' · 源码已发布'}</p>}
      {typeof terminal?.payload.errorCode === 'string' && <p>
        {[errorNames[terminal.payload.errorCode], terminal.payload.errorCode].filter(Boolean).join(' · ')}
      </p>}
      {terminal && !hasTrace && <section aria-label="已有任务进度">
        <p>此任务未采集详细轨迹。</p>
        <ol>{progress.map((label, index) => <li key={index}>{label}</li>)}</ol>
      </section>}
      {!terminal && !roots.length && status === 'connected' && <p role="status">等待任务上报轨迹…</p>}
      {roots.length > 0 && <div className="trace-columns">
        <section aria-label={graph ? '执行关系图' : '执行树'}>
          {roots.some(({ children }) => children.length > 0) && <div className="trace-view-buttons">
            <button type="button" className="text-button" aria-pressed={!graph} onClick={() => setGraph(false)}>执行树</button>
            <button type="button" className="text-button" aria-pressed={graph} onClick={() => setGraph(true)}>关系图</button>
          </div>}
          {graph ? <TraceGraph roots={roots} selected={detail?.id ?? ''} onSelect={setSelected} />
            : <TraceTree nodes={roots} selected={detail?.id ?? ''} onSelect={setSelected} />}
        </section>
        {detail && <section className="trace-detail" aria-label="节点详情">
          <h3>{rowLabel(detail)}</h3>
          <dl>
            <dt>状态</dt><dd data-state={detail.state}>{statusNames[detail.state]}</dd>
            <dt>开始时间</dt><dd>{detail.startedAt ? new Date(detail.startedAt).toLocaleTimeString('zh-CN') : '未上报'}</dd>
            <dt>耗时</dt><dd>{duration === undefined ? '未上报' : `${(duration / 1000).toFixed(2)} 秒`}</dd>
            {detail.name.endsWith('_tool') && <><dt>工具名称或类别</dt><dd>{detail.tool ?? '未上报'}</dd></>}
            {detail.argumentCount !== undefined && <><dt>输入参数</dt><dd>{detail.argumentCount} 项</dd></>}
            {detail.deliverySource && <><dt>交付来源</dt><dd>{{ tool: '结构化工具', messages: '按消息编号重组', legacy_text: '兼容文本流' }[detail.deliverySource]}</dd></>}
            {detail.fragmentCount !== undefined && <><dt>文本分片</dt><dd>{detail.fragmentCount} 段</dd></>}
            {detail.issueCount !== undefined && <><dt>校验问题</dt><dd>{detail.issueCount} 项{ruleNames?.length ? ' · ' + ruleNames.join('、') : ''}</dd></>}
            {(detail.state === 'failed' || detail.state === 'interrupted') && <><dt>错误</dt><dd>{detail.errorCode
              ? [errorNames[detail.errorCode], detail.errorCode].filter(Boolean).join(' · ') : '未上报错误码'}</dd></>}
          </dl>
        </section>}
      </div>}
    </div>
  </dialog>;
}
