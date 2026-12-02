import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, isTaskActive } from './api';
import type { AiInputRecord, AiRequestDetails } from './api';

export type AiInputView = { projectId: string; taskId: string };

const purposes = { discuss: '项目对话', requirements: '需求分析', system: '生成演示系统', plan: '核对或拟定演示方案' };
const textSources = { user: '来自项目对话输入框，说明你这轮要问什么或做什么。',
  project: '来自新项目的需求说明与材料选项，用于发起首轮需求分析。',
  action: '由工作台根据你选择的操作生成，可能包含你填写的补充内容。' };
const roundReasons = { initial: '', 'system-repair': ' · 系统自动修复', 'plan-repair': ' · 方案自动修正', 'skill-reload': ' · 重新加载技能' };
const tools: Record<string, { title: string; why: string }> = {
  get_demo_brief: { title: '项目资料和最近对话', why: '让 Codex 了解当前项目描述、需求、对话和本轮可用的材料。' },
  load_bid_demo_system_skill: { title: '演示系统技能', why: '提供工作台生成、检查和交付演示系统时使用的规范。' },
  read_attachment: { title: '附件原文', why: '提供选定附件的原文片段和出处，供分析和引用。' },
  get_current_source: { title: '当前源码', why: '了解现有页面和功能，便于核对方案或修改系统。' },
};

function Section({ title, explanation, children, open = false }: { title: string; explanation: string; children: ReactNode; open?: boolean }) {
  return <details className="ai-input-section" open={open || undefined}>
    <summary>{title}</summary><p>{explanation}</p>{children}
  </details>;
}

function json(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function RequestDetails({ data }: { data: AiRequestDetails }) {
  const messageSuffix = `本轮用户消息：\n${data.userMessage}`;
  const rules = data.prompt.endsWith(messageSuffix) ? data.prompt.slice(0, -messageSuffix.length).trimEnd() : null;
  return <>
    <p className="ai-input-meta">{purposes[data.purpose]} · {data.model || 'Codex 默认模型'}</p>
    <Section title="本轮消息" explanation={textSources[data.textSource ?? 'action']} open><pre>{data.userMessage}</pre></Section>
    {rules && <Section title="工作台规则与任务说明" explanation="工作台自动附加这些规则，限定操作范围，说明需要读取的资料和本轮交付要求。"><pre>{rules}</pre></Section>}
    <Section title="完整提示词" explanation="工作台组合任务规则、工具调用要求和本轮消息，提交给 Codex。"><pre>{data.prompt}</pre></Section>
    <Section title="回复格式" explanation="工作台提供结构定义，用于识别和校验 Codex 的回复。"><pre>{json(data.outputSchema)}</pre></Section>
  </>;
}

export function AiInputDialog({ view, onClose }: { view: AiInputView; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [actual, setActual] = useState<AiInputRecord | null>(null);
  const [history, setHistory] = useState<{ taskId: string; turnKey: string } | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const activeTaskId = history?.taskId ?? view.taskId;

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    void api.getAiInput(view.projectId, activeTaskId).then((value) => { if (alive) setActual(value); })
      .catch((reason) => { if (alive) setError(reason.message); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [view.projectId, activeTaskId, revision]);

  const turns = history ? actual?.turns.filter((turn) => turn.turnKey === history.turnKey) : actual?.turns;
  return <dialog ref={dialog} className="ai-input-dialog" aria-labelledby="ai-input-heading" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header><h2 id="ai-input-heading">{history ? '技能原读取记录' : '查看实际 AI 输入'}</h2>
      <button type="button" className="button secondary" autoFocus onClick={onClose}>关闭</button></header>
    <div className="ai-input-body">
      <p>记录涵盖工作台提交给 Codex 的请求和项目工具返回的内容。Codex 内部指令由 Codex 自行管理。</p>
      {history && <button type="button" className="text-button" onClick={() => {
        if (activeTaskId !== view.taskId) setActual(null);
        setHistory(null);
      }}>返回本轮</button>}
      {loading && <p role="status">正在读取…</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      {!loading && !error && actual && !turns?.length && <p>{isTaskActive(actual.state) ? '任务正在准备，暂未记录 Codex 请求。' : '此任务没有可查看的 AI 输入记录。'}</p>}
      {turns?.map((turn, index) => <section key={turn.turnKey} className="ai-input-turn">
        <h3>{history ? '原始读取轮次' : `第 ${index + 1} 轮`}{roundReasons[turn.reason]}</h3>
        {!turn.acknowledged && <p>已尝试提交，尚无 Codex 启动确认。</p>}
        <RequestDetails data={turn} />
        {turn.reusedFrom && <p>发送时允许复用本会话先前读取的技能。 <button type="button" className="text-button" onClick={() => {
          if (activeTaskId !== turn.reusedFrom?.taskId) setActual(null);
          setHistory(turn.reusedFrom);
        }}>查看原读取记录</button></p>}
        {turn.tools.map((tool, i) => <Section key={`${tool.callId}-${i}`} title={`${tools[tool.name]?.title ?? tool.name} · ${tool.ok ? '已读取' : '读取失败'}`}
          explanation={tools[tool.name]?.why ?? '工作台项目工具。'}>
          {Object.keys(tool.args).length > 0 && <pre aria-label="读取参数">{json(tool.args)}</pre>}
          <pre>{tool.text || '此调用没有返回文本。'}</pre>
        </Section>)}
      </section>)}
    </div>
    <footer><button type="button" className="button secondary" disabled={loading} onClick={() => setRevision((value) => value + 1)}>刷新记录</button></footer>
  </dialog>;
}
