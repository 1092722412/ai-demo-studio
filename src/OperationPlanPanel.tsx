import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError, isTaskActive } from './api';
import type { OperationPlan, PlanDraft, Task } from './api';
import { moveOperationRow, operationRows as rows, removeOperationSteps } from './operation-plan-editor';

const text = (value: unknown) => typeof value === 'string' ? value : '';
const message = (reason: unknown) => reason instanceof Error ? reason.message : '无法处理操作方案。';
const anchorLabel = (value: unknown) => value === 'start' ? '开始操作时' : '确认结果后';
const positionLabel = (value: unknown) => value === 'upperSafe' ? '画面上方' : '画面下方';
const idFor = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const actionLabel: Record<string, string> = { click: '点击', replaceAscii: '输入', press: '按键', scroll: '滚动', refresh: '刷新', observe: '查看' };

type Props = {
  projectId: string;
  sourceId: string | null;
  snapshot: OperationPlan | null;
  legacy: PlanDraft | null;
  hidden: boolean;
  busy: boolean;
  rendering: boolean;
  task: Task | null;
  scopeJump: string;
  stepJump: { id: string } | null;
  scopeTitle?: string;
  onReturnScope: () => void;
  onSnapshot: (snapshot: OperationPlan) => void;
  onDirty: (dirty: boolean) => void;
  onEditing: (editing: boolean) => void;
  renderPreparation: (generateScript: ReactNode) => ReactNode;
  startTask: (start: () => Promise<{ taskId: string }>) => Promise<string | undefined>;
};

export function OperationPlanPanel({ projectId, sourceId, snapshot, legacy, hidden, busy, rendering, task, scopeJump, stepJump,
  scopeTitle, onReturnScope, onSnapshot, onDirty, onEditing, renderPreparation, startTask }: Props) {
  const [edited, setEdited] = useState<PlanDraft | null>(null);
  const [editing, setEditing] = useState('');
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [requirement, setRequirement] = useState(scopeJump);
  const [feedbackId, setFeedbackId] = useState('');
  const [feedback, setFeedback] = useState('');
  const [saveState, setSaveState] = useState('');
  const [failure, setFailure] = useState('');
  const [conflict, setConflict] = useState(false);
  const [storedScriptTask, setStoredScriptTask] = useState<Task | null>(null);
  const [storedPlanTask, setStoredPlanTask] = useState<Task | null>(null);
  const submitted = useRef<{ body: PlanDraft; token: string; sourceId: string } | null>(null);
  const saving = useRef<Promise<boolean> | null>(null);
  const lastStepJump = useRef<typeof stepJump>(null);
  const flushRef = useRef<() => Promise<boolean>>(async () => true);
  const draft = snapshot?.draft;
  const current = Boolean(sourceId && sourceId === draft?.sourceId);
  const body = edited ?? draft?.body ?? legacy;
  const features = rows(body?.features);
  const steps = rows(body?.steps);
  const visible = features.filter((feature) => !requirement || feature.requirementId === requirement);
  const scriptTask = task?.kind === 'script' ? task : storedScriptTask?.taskId === snapshot?.scriptTaskId ? storedScriptTask : null;
  const planTask = task?.taskId === snapshot?.taskId ? task : storedPlanTask?.taskId === snapshot?.taskId ? storedPlanTask : null;
  const rehearsalError = scriptTask?.phase !== 'rehearsal_consent' ? scriptTask?.error : null;
  const editable = current && !hidden && (!busy || rendering);
  const savePaused = rendering || (task?.kind === 'record' && isTaskActive(task.state));
  const generating = isTaskActive(planTask?.state);

  useEffect(() => { setRequirement(scopeJump); }, [scopeJump]);
  const editingPlan = Boolean(editing || feedbackId);
  useEffect(() => { onEditing(editingPlan); }, [onEditing, editingPlan]);
  useEffect(() => {
    if (!stepJump || hidden || lastStepJump.current === stepJump) return;
    const step = document.getElementById('operation-step-' + stepJump.id);
    if (!step && requirement) {
      setRequirement('');
      return;
    }
    if (!step) return;
    lastStepJump.current = stepJump;
    const feature = step.closest('details');
    if (feature) feature.open = true;
    step.focus({ preventScroll: true });
    step.scrollIntoView({ block: 'nearest' });
  }, [stepJump, hidden, requirement]);
  useEffect(() => {
    if (!snapshot?.scriptTaskId || snapshot.scriptTaskId === task?.taskId || hidden) return;
    let alive = true;
    void api.getTask(snapshot.scriptTaskId).then((value) => {
      if (alive && value.projectId === projectId) setStoredScriptTask(value);
    }).catch(() => {});
    return () => { alive = false; };
  }, [snapshot?.scriptTaskId, task?.taskId, projectId, hidden]);
  useEffect(() => {
    if (!snapshot?.taskId || snapshot.taskId === task?.taskId || hidden) return;
    let alive = true;
    void api.getTask(snapshot.taskId).then((value) => {
      if (alive && value.projectId === projectId) setStoredPlanTask(value);
    }).catch(() => {});
    return () => { alive = false; };
  }, [snapshot?.taskId, task?.taskId, projectId, hidden]);

  function flush(): Promise<boolean> {
    if (saving.current) return saving.current;
    const change = submitted.current;
    if (!change) return Promise.resolve(true);
    if (change.sourceId !== sourceId || conflict || savePaused) return Promise.resolve(false);
    setFailure('');
    setSaveState('正在保存…');
    saving.current = api.saveOperationPlan(projectId, change.token, change.body).then((saved) => {
      if (!saved.draft || saved.draft.sourceId !== change.sourceId) throw new Error('保存期间系统版本已变更。');
      onSnapshot(saved);
      const latest = submitted.current;
      if (latest === change) {
        submitted.current = null;
        setEdited(null);
        setSaveState('已保存');
        onDirty(false);
      } else if (latest) submitted.current = { ...latest, token: saved.draft.editToken };
      return true;
    }).catch((reason) => {
      setFailure(message(reason));
      setSaveState('有未保存的修改');
      // 其他窗口可能刚启动录制或渲染。任务占用不改变编辑基线，仍可用原令牌重试。
      setConflict(reason instanceof ApiError && reason.status === 409 && reason.code !== 'RESOURCE_BUSY');
      return false;
    }).finally(() => { saving.current = null; });
    return saving.current;
  }

  async function flushChanges() {
    while (submitted.current) if (!await flush()) return false;
    return true;
  }
  flushRef.current = flushChanges;
  useEffect(() => () => { void flushRef.current(); }, []);

  useEffect(() => {
    if (!edited || conflict || savePaused) return;
    const timeout = window.setTimeout(() => { void flushRef.current(); }, 300);
    return () => window.clearTimeout(timeout);
  }, [edited, conflict, savePaused]);

  useEffect(() => {
    if (!edited) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [Boolean(edited)]);

  function update(next: PlanDraft) {
    if (!editable || !draft) return;
    submitted.current = { body: next, token: submitted.current?.token ?? draft.editToken, sourceId: draft.sourceId };
    setEdited(next);
    setSaveState('有未保存的修改');
    if (!conflict) setFailure('');
    onDirty(true);
  }

  async function run(start: (token: string) => Promise<{ taskId: string }>) {
    setFailure('');
    const dirty = submitted.current;
    let token = draft?.editToken;
    if (dirty) {
      // 等待上一笔自动保存后才提交当前版本。
      if (!await flushChanges()) return;
      const saved = await api.getOperationPlan(projectId);
      onSnapshot(saved);
      token = saved.draft?.editToken;
    }
    if (token) await startTask(() => start(token));
  }

  function changeField(group: 'features' | 'steps' | 'narration' | 'layers', id: unknown, fields: PlanDraft) {
    if (body) update({ ...body, [group]: rows(body[group]).map((row) => row.id === id ? { ...row, ...fields } : row) });
  }

  function addFeature() {
    if (!body) return;
    const id = idFor('purpose');
    setOpened((previous) => new Set([...previous, id]));
    setEditing(id);
    update({ ...body, features: [...features, { id, title: '', outcome: '', sourceRef: '', ...(requirement ? { requirementId: requirement } : {}) }] });
  }

  function addStep(featureId: string) {
    if (body) update({ ...body, steps: [...steps, { id: idFor('step'), featureId, title: '', operation: '', expectedResult: '',
      actions: [], checks: [], holdMs: 0, timeoutMs: 5000 }] });
  }

  function addNarration(stepId: unknown) {
    if (body) update({ ...body, narration: [...rows(body.narration), { id: idFor('narration'), stepId, anchor: 'verified', text: '' }] });
  }

  function addLayer(stepId: unknown, type: 'box' | 'card') {
    if (!body) return;
    const layers = rows(body.layers);
    const z = Math.min(99, Number(layers.find((layer) => layer.type === 'desktop')?.z ?? 0) + 1);
    const item = type === 'box' ? { target: text(rows(body.elements)[0]?.id), color: '#14b8a6' } : { text: '', position: 'upperSafe' };
    update({ ...body, layers: [...layers, { id: idFor(type), stepId, type, z, anchor: 'verified', ...item }] });
  }

  function removeRow(group: 'narration' | 'layers', id: unknown) {
    if (body) update({ ...body, [group]: rows(body[group]).filter((row) => row.id !== id) });
  }

  const findFeature = (error: Task['error'] | undefined) => {
    const stepIndex = Number(/^\/steps\/(\d+)(\/|$)/.exec(error?.field ?? '')?.[1]);
    return text(error?.featureId) || text(steps[stepIndex]?.featureId)
      || text(steps.find((step) => step.id === error?.stepId || step.id === error?.field)?.featureId);
  };
  const failingFeature = findFeature(rehearsalError);
  const issueFields = draft?.issues ?? [];
  const visibleIssues = issueFields.filter(({ path }) => !/^\/(source|elements|layers)(\/|$)/.test(path));
  useEffect(() => {
    if (failingFeature) setOpened((previous) => new Set([...previous, failingFeature]));
  }, [failingFeature]);

  const preparation = renderPreparation(current && features.length > 0 && steps.length > 0 &&
    <button type="button" className="button primary" disabled={!editable || busy || Boolean(edited) || conflict}
      onClick={() => void run((token) => api.generateOperationScripts(projectId, token)).catch((reason) => setFailure(message(reason)))}>生成演示脚本</button>);

  return <>{preparation}<section className="panel handoff-section operation-plan" aria-labelledby="operation-plan-heading">
    <div className="handoff-card-heading"><h2 id="operation-plan-heading">操作方案清单</h2>
      {saveState && <small role="status">{savePaused && edited && !conflict
        ? '修改暂存于本页，任务结束后自动保存' : saveState}</small>}
    </div>
    {generating && <p role="status">正在生成或更新操作方案…</p>}
    {planTask?.error && planTask.taskId !== task?.taskId && <p className="notice" role="alert">{planTask.error.message}</p>}
    {!current && !generating && <p>{sourceId ? '请先在系统预览页确认当前系统，再生成操作方案。' : '发布系统后可确认并生成操作方案。'}</p>}
    {!current && Boolean(features.length) && <p><strong>上一版方案</strong></p>}
    {failure && <div className="notice" role="alert">{failure}</div>}
    {conflict && <div className="handoff-actions">
      <button type="button" className="text-button" onClick={() => {
        void api.getOperationPlan(projectId).then((latest) => {
          submitted.current = null; setEdited(null); setConflict(false); setFailure(''); setSaveState('已读取最新草稿');
          onSnapshot(latest); onDirty(false);
        }).catch((reason) => setFailure(message(reason)));
      }}>放弃本地修改，读取最新草稿</button>
    </div>}
    {!savePaused && !conflict && edited && failure && <button type="button" className="text-button" onClick={() => void flushChanges()}>重试保存</button>}
    {requirement && <div className="plan-scope-context">
      <strong>{scopeTitle || '对应需求'}</strong>
      <button type="button" className="text-button" onClick={onReturnScope}>返回需求条目</button>
      <button type="button" className="text-button" onClick={() => setRequirement('')}>显示全部方案</button>
    </div>}
    {(!visible.length && current) && <p>暂无操作方案。</p>}
    {rehearsalError && !failingFeature && <p className="notice" role="alert">{rehearsalError.message}</p>}
    <ol className="operation-purpose-list">{body && visible.map((feature, index) => {
      const featureId = text(feature.id);
      const beingEdited = editable && editing === featureId;
      const featureSteps = steps.filter((step) => step.featureId === featureId);
      const featureFailure = failingFeature === featureId ? rehearsalError : null;
      return <li key={featureId}><details open={opened.has(featureId) || undefined} onToggle={(event) => {
        const open = event.currentTarget.open;
        setOpened((previous) => previous.has(featureId) === open ? previous
          : open ? new Set([...previous, featureId]) : new Set([...previous].filter((id) => id !== featureId)));
      }}>
        <summary><strong>{text(feature.title) || '待填写演示目的'}</strong><span>{featureSteps.length} 步
          {draft?.changedFeatureId === featureId && ' · AI 已更新'}{featureFailure && ' · 自测待处理'}</span></summary>
        <div className="operation-purpose-content">
          {beingEdited ? <>
            <TextField label="演示目的" value={feature.title} change={(title) => changeField('features', featureId, { title })} />
            <TextField label="预期结果" value={feature.outcome} change={(outcome) => changeField('features', featureId, { outcome })} multiline />
            <TextField label="前置条件" value={feature.prerequisite} change={(prerequisite) => changeField('features', featureId, { prerequisite })} multiline />
          </> : <>
            {feature.outcome ? <p><strong>预期结果</strong>　{text(feature.outcome)}</p> : null}
            {feature.prerequisite ? <p><strong>前置条件</strong>　{text(feature.prerequisite)}</p> : null}
          </>}
          {featureFailure && <div className="operation-failure notice" role="alert">
            <p>{featureFailure.message}</p>
            {featureFailure.checks?.length ? <ul>{featureFailure.checks.map((check, checkIndex) => <li key={checkIndex}>
              预期 {JSON.stringify(check.expected)}，实际 {check.actual === null ? '未读到值' : JSON.stringify(check.actual)}
            </li>)}</ul> : null}
          </div>}
          <ol className="operation-step-list">{featureSteps.map((step, stepIndex) => <li key={text(step.id)} id={`operation-step-${text(step.id)}`} tabIndex={-1}>
            <div className="operation-step" data-failed={(featureFailure?.stepId ?? featureFailure?.field) === step.id || undefined}>
              <h3>{text(step.title) || `第 ${stepIndex + 1} 步`}</h3>
              <OperationStep body={body} step={step} editable={beingEdited} change={changeField} remove={removeRow}
                addNarration={addNarration} addLayer={addLayer} />
              {beingEdited && <div className="handoff-actions">
                <MoveActions index={stepIndex} total={featureSteps.length} move={(offset) => update({ ...body,
                  steps: moveOperationRow(steps, step.id, offset, featureId) })} />
                <button type="button" className="text-button" onClick={() => update(removeOperationSteps(body, new Set([step.id])))}>删除步骤</button>
              </div>}
            </div>
          </li>)}</ol>
          {editable && <div className="handoff-actions operation-actions">
            <button type="button" className="text-button" onClick={() => setEditing(beingEdited ? '' : featureId)}>{beingEdited ? '完成编辑' : '编辑方案'}</button>
            {beingEdited && <>
              <button type="button" className="text-button" onClick={() => addStep(featureId)}>添加步骤</button>
              {!requirement && <MoveActions index={index} total={features.length} move={(offset) => update({ ...body,
                features: moveOperationRow(features, featureId, offset) })} />}
              <button type="button" className="text-button" onClick={() => update({ ...removeOperationSteps(body,
                new Set(featureSteps.map((step) => step.id))), features: features.filter((row) => row.id !== featureId) })}>删除方案</button>
            </>}
            <button type="button" className="text-button" onClick={() => { setFeedbackId(feedbackId === featureId ? '' : featureId); setFeedback(''); }}>给 AI 反馈</button>
          </div>}
          {feedbackId === featureId && <form className="operation-feedback" onSubmit={(event) => {
            event.preventDefault();
            const instruction = feedback.trim();
            if (!instruction || !editable || busy) return;
            void run(async (token) => {
              const result = await api.sendOperationPlanFeedback(projectId, token, featureId, instruction);
              onSnapshot(result);
              setFeedbackId(''); setFeedback('');
              if (!result.taskId) throw new Error('未能启动方案修改。');
              return { taskId: result.taskId };
            }).catch((reason) => setFailure(message(reason)));
          }}>
            <TextField label="希望如何修改这项方案" value={feedback} change={setFeedback} multiline />
            <button type="submit" className="text-button" disabled={!editable || busy || !feedback.trim() || conflict}>发送反馈</button>
          </form>}
        </div>
      </details></li>;
    })}</ol>
    {issueFields.length > 0 && <details className="operation-technical">
      <summary>方案检查 · {issueFields.length} 项</summary>
      <ul>{issueFields.map(({ path, code, message: detail }, index) => <li key={`${path}:${code}:${index}`}>
        {detail} <code>{path}</code>
      </li>)}</ul>
    </details>}
    {current && <div className="handoff-actions operation-footer">
      <button type="button" className="text-button" disabled={!editable} onClick={addFeature}>添加方案</button>
      {visibleIssues.length > 0 && <small>仍有待核对项，可补充业务说明后生成脚本。</small>}
    </div>}
  </section></>;
}

function MoveActions({ index, total, move }: { index: number; total: number; move: (offset: -1 | 1) => void }) {
  return <>
    <button type="button" className="text-button" disabled={index === 0} onClick={() => move(-1)}>上移</button>
    <button type="button" className="text-button" disabled={index === total - 1} onClick={() => move(1)}>下移</button>
  </>;
}

function TextField({ label, value, change, multiline }: { label: string; value: unknown; change: (value: string) => void; multiline?: boolean }) {
  return <label>{label}{multiline ? <textarea rows={2} value={text(value)} onChange={(event) => change(event.target.value)} />
    : <input type="text" value={text(value)} onChange={(event) => change(event.target.value)} />}</label>;
}

function Anchor({ value, change }: { value: unknown; change: (value: string) => void }) {
  return <label>出现时机<select value={text(value) || 'verified'} onChange={(event) => change(event.target.value)}>
    <option value="start">开始操作时</option><option value="verified">确认结果后</option>
  </select></label>;
}

function OperationStep({ body, step, editable, change, remove, addNarration, addLayer }: {
  body: PlanDraft; step: PlanDraft; editable: boolean;
  change: (group: 'steps' | 'narration' | 'layers', id: unknown, fields: PlanDraft) => void;
  remove: (group: 'narration' | 'layers', id: unknown) => void;
  addNarration: (stepId: unknown) => void;
  addLayer: (stepId: unknown, type: 'box' | 'card') => void;
}) {
  const actions = rows(step.actions);
  const checks = rows(step.checks);
  const elements = rows(body.elements);
  const notes = rows(body.narration).filter((row) => row.stepId === step.id);
  const layers = rows(body.layers).filter((row) => row.stepId === step.id && (row.type === 'box' || row.type === 'card'));
  const friendlyTarget = (id: unknown) => {
    const element = elements.find((row) => row.id === id);
    return text(element?.label) || (element?.by === 'label' || element?.by === 'text' || element?.by === 'role' ? text(element.value) : '页面目标');
  };
  const operation = text(step.operation) || actions.map((action) => `${actionLabel[text(action.op)] || '操作'}${action.target ? friendlyTarget(action.target) : '页面'}${action.text ? `「${text(action.text)}」` : ''}`).join('，');
  const expectedResult = text(step.expectedResult) || checks.map((check) => check.op === 'visible'
    ? `${friendlyTarget(check.target)}${check.expected ? '应显示' : '应隐藏'}`
    : check.op === 'contains' ? `${friendlyTarget(check.target)}包含「${text(check.expected)}」` : '核对页面结果').join('，');
  return <>
    {editable ? <>
      <TextField label="步骤标题" value={step.title} change={(title) => change('steps', step.id, { title })} />
      <TextField label="操作" value={step.operation ?? operation} change={(operation) => change('steps', step.id, { operation })} multiline />
      <TextField label="结果" value={step.expectedResult ?? expectedResult} change={(expectedResult) => change('steps', step.id, { expectedResult })} multiline />
    </> : <dl>
      <dt>操作</dt><dd>{operation || '待补充具体操作'}</dd>
      <dt>结果</dt><dd>{expectedResult || '待补充预期结果'}</dd>
    </dl>}
    {notes.map((note) => <div className="operation-step-media" key={text(note.id)}>{editable ? <>
      <TextField label="讲解" value={note.text} change={(text) => change('narration', note.id, { text })} multiline />
      <TextField label="字幕" value={note.subtitleText ?? note.text} change={(subtitleText) => change('narration', note.id, { subtitleText })} multiline />
      <Anchor value={note.anchor} change={(anchor) => change('narration', note.id, { anchor })} />
      <button type="button" className="text-button" onClick={() => remove('narration', note.id)}>删除讲解与字幕</button>
    </> : <dl><dt>讲解</dt><dd>{text(note.text)}</dd><dt>字幕</dt><dd>{text(note.subtitleText ?? note.text)}<small>　{anchorLabel(note.anchor)}</small></dd></dl>}</div>)}
    {layers.map((layer) => <div className="operation-step-media" key={text(layer.id)}>{editable ? <>
      {layer.type === 'box' ? <>
        <TextField label="标注位置说明" value={layer.label} change={(label) => change('layers', layer.id, { label })} />
        <label>标注目标<select value={text(layer.target)} onChange={(event) => change('layers', layer.id, { target: event.target.value })}>
          {!elements.some((element) => element.id === layer.target) && <option value={text(layer.target)}>待选择</option>}
          {elements.map((element, index) => <option key={text(element.id)} value={text(element.id)}>{friendlyTarget(element.id)} · {index + 1}</option>)}
        </select></label>
      </> : <>
        <TextField label="说明卡内容" value={layer.text} change={(text) => change('layers', layer.id, { text })} multiline />
        <label>位置<select value={text(layer.position)} onChange={(event) => change('layers', layer.id, { position: event.target.value })}>
          <option value="upperSafe">画面上方</option><option value="lowerSafe">画面下方</option>
        </select></label>
      </>}
      <Anchor value={layer.anchor} change={(anchor) => change('layers', layer.id, { anchor })} />
      <button type="button" className="text-button" onClick={() => remove('layers', layer.id)}>删除标注</button>
    </> : <dl><dt>标注</dt><dd>{layer.type === 'box' ? `框选${text(layer.label) || friendlyTarget(layer.target)}`
      : `${positionLabel(layer.position)}显示说明卡「${text(layer.text)}」`}<small>　{anchorLabel(layer.anchor)}</small></dd></dl>}</div>)}
    {editable && <div className="handoff-actions">
      <button type="button" className="text-button" onClick={() => addNarration(step.id)}>添加讲解与字幕</button>
      <button type="button" className="text-button" disabled={!elements.length} onClick={() => addLayer(step.id, 'box')}>添加标框</button>
      <button type="button" className="text-button" onClick={() => addLayer(step.id, 'card')}>添加说明卡</button>
    </div>}
  </>;
}
