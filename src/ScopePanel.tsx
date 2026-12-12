import { useEffect, useState } from 'react';
import { ArrowUpRight, Pencil, Plus, Trash2 } from 'lucide-react';
import { api, type Plan, type PlanDraft, type ProjectScope, type ScopeAnswer, type ScopeRow } from './api';

const fields = [
  ['text', '需求条目', 12000], ['system', '系统功能', 2000], ['demonstration', '演示方式', 4000],
  ['outcome', '预期可见结果', 4000], ['question', '待确认问题', 2000],
] as const;

export const incomplete = (row: ScopeRow) => !row.system.trim() || !row.demonstration.trim() || !row.outcome.trim() || Boolean(row.question.trim());
const answerKey = (row: ScopeRow) => JSON.stringify([row.id, row.question]);

export function stepsForScope(draft: PlanDraft | null | undefined, requirementId: string) {
  const features = Array.isArray(draft?.features) ? draft.features : [];
  const ids = new Set(features.filter((feature) => feature && feature.requirementId === requirementId).map((feature) => feature.id));
  return (Array.isArray(draft?.steps) ? draft.steps : []).flatMap((step, index) =>
    step && ids.has(step.featureId) ? [{ index, checks: Array.isArray(step.checks) && step.checks.length > 0 }] : []);
}

type Props = {
  projectId: string;
  scope: ProjectScope;
  plan: Plan | null;
  busy: boolean;
  analysisStatus?: string;
  hasSource: boolean;
  selectedId: string;
  reveal?: { id: string } | null;
  pendingRequest?: number;
  onSelect: (id: string) => void;
  onPreview: (id: string) => void;
  onDraftChange: (dirty: boolean) => void;
  onSaved: (scope: ProjectScope) => void;
  onAnalyze: () => void;
  onAnswers: (answers: ScopeAnswer[]) => void;
  onRetryAnswers: (taskId: string) => void;
  onGenerate: (token: string) => void;
  onSteps: (id: string) => void;
};

export function ScopePanel({ projectId, scope, plan, busy, analysisStatus, hasSource, selectedId, reveal, pendingRequest, onSelect, onPreview, onDraftChange, onSaved, onAnalyze, onAnswers, onRetryAnswers, onGenerate, onSteps }: Props) {
  const [changes, setChanges] = useState<{ items: ScopeRow[]; token: string } | null>(null);
  const [editing, setEditing] = useState<{ index: number; row: ScopeRow } | null>(null);
  const [localSelection, setLocalSelection] = useState<number | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<'all' | 'pending' | 'excluded'>('all');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (pendingRequest) setFilter('pending'); }, [pendingRequest]);
  const rows = changes?.items ?? scope.items;
  const active = rows.filter((row) => !row.excluded);
  const pendingRows = active.filter(incomplete);
  const pending = pendingRows.length;
  const prepared = pendingRows.flatMap((row) => {
    const answer = answers[answerKey(row)]?.trim();
    return row.id && answer ? [{ id: row.id, answer }] : [];
  });
  const suggested = pendingRows.filter((row) => row.id && row.recommendation?.trim() && !answers[answerKey(row)]?.trim());
  const reviewing = !scope.confirmed || Boolean(changes);
  const sourceMatches = Boolean(scope.publishedToken && scope.publishedToken === scope.editToken && !changes);
  const proposal = plan?.state === 'needs_update' && plan.proposal ? plan.proposal
    : plan?.draft && Object.keys(plan.draft).length ? plan.draft : plan?.proposal;
  const missing = sourceMatches ? active.filter((row) => row.id && !stepsForScope(proposal, row.id).some(({ checks }) => checks)).length : 0;
  const hasDraft = Boolean(changes || editing);
  useEffect(() => onDraftChange(hasDraft), [hasDraft, onDraftChange]);
  useEffect(() => { if (reveal) setFilter('all'); }, [reveal]);
  useEffect(() => {
    const pendingKeys = new Set(scope.items.filter((row) => !row.excluded && incomplete(row)).map(answerKey));
    setAnswers((current) => Object.fromEntries(Object.entries(current).filter(([key]) => pendingKeys.has(key))));
  }, [scope.items]);

  function change(items: ScopeRow[]) {
    setChanges({ items, token: changes?.token ?? scope.editToken });
    setError('');
  }

  function update(index: number, values: Partial<ScopeRow>) {
    change(rows.map((row, position) => position === index ? { ...row, ...values } : row));
  }

  async function save(confirm: boolean) {
    setSaving(true);
    setError('');
    try {
      onSaved(await api.saveScope(projectId, rows, confirm, changes?.token ?? scope.editToken));
      setChanges(null);
      setEditing(null);
      if (confirm) setFilter('all');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '需求表保存失败。');
    } finally {
      setSaving(false);
    }
  }

  if (!scope.enabled) return <section className="panel scope-table-card">
    <div className="panel-head"><h2>需求对应表</h2></div>
    <p className="handoff-body">为此项目启用需求确认流程。已有条款可以带入表格。</p>
    <div className="scope-tools"><button type="button" className="button secondary" disabled={busy || saving}
      onClick={() => void save(false)}>启用需求对应表</button></div>
    {error && <p className="notice" role="alert">{error}</p>}
  </section>;

  const visible = rows.map((row, index) => ({ row, index })).filter(({ row }) =>
    filter === 'excluded' ? row.excluded : !row.excluded);
  const selected = visible.find(({ row, index }) => row.id ? row.id === selectedId : index === localSelection) ?? visible[0];
  const item = selected?.row;
  const rowId = item?.id;
  const target = rowId && sourceMatches ? scope.previewTargets[rowId] : '';
  const steps = rowId && sourceMatches ? stepsForScope(proposal, rowId) : [];
  const locked = busy || saving;
  const batchLocked = locked || hasDraft;
  const invalid = rows.some((row) => !row.text.trim());
  const footerNote = editing ? '请先完成当前条目的编辑。'
    : busy ? '项目正在处理，需求表暂时不可编辑。'
    : analysisStatus ||
    (!active.length ? '至少保留一条需求。'
    : pending ? `还有 ${pending} 项待确认，处理后可继续。`
    : reviewing ? '需求信息已齐全，可以确认范围。'
    : hasSource && !sourceMatches ? '当前预览来自上一次生成。'
    : missing ? `录制方案有 ${missing} 项待补结果检查。` : '演示范围已确认。');

  function choose(index: number, id?: string) {
    setLocalSelection(index);
    onSelect(id ?? '');
  }

  return <section className="panel scope-table-card" aria-labelledby="scope-heading">
    <div className="scope-heading">
      <div><h2 id="scope-heading">确认演示范围</h2>
        <small>{active.length} 项纳入范围 · {pending} 项待确认</small></div>
      <div className="scope-tools">
        <button type="button" className="button secondary" disabled={locked || Boolean(changes || editing)} onClick={onAnalyze}>
          {busy ? '正在重新分析…' : '重新分析'}
        </button>
        <button type="button" className="button secondary" disabled={locked || Boolean(editing) || rows.length >= 200} onClick={() => {
          setFilter('all');
          setEditing({ index: rows.length, row: { text: '', system: '', demonstration: '', outcome: '',
            question: '', origin: 'user', excluded: false, sourceRef: null } });
        }}><Plus size={16} /> 添加需求</button>
      </div>
    </div>
    {error && <p className="notice scope-error" role="alert">{error}</p>}
    <div className="scope-filters scope-view-filters" aria-label="筛选需求">
      {([['all', `全部 ${active.length}`], ['pending', `待确认 ${pending}`], ['excluded', '已排除']] as const).map(([value, label]) =>
        <button key={value} type="button" className="text-button" disabled={Boolean(editing)} aria-pressed={filter === value}
          onClick={() => setFilter(value)}>{label}</button>)}
    </div>
    {filter === 'pending' ? <div className="scope-batch">
      {pending > 0 ? <>
        <div className="scope-batch-heading">
          <span>可先填写多项补充，再一起提交给 AI。</span>
          {suggested.length > 0 && <button type="button" className="button secondary" disabled={batchLocked}
            onClick={() => setAnswers((current) => ({ ...current,
              ...Object.fromEntries(suggested.map((row) => [answerKey(row), row.recommendation!])) }))}>采纳未填写项的建议</button>}
        </div>
        {pendingRows.map((row, index) => <section className="scope-question" key={row.id ?? index}>
          <h3>{row.text}</h3>
          {row.question && <strong>{row.question}</strong>}
          {row.recommendation && <p className="scope-recommendation"><b>AI 建议：</b>{row.recommendation}</p>}
          <label>补充信息<textarea rows={2} maxLength={2000} value={answers[answerKey(row)] ?? ''}
            disabled={batchLocked || !row.id} placeholder="填写补充信息，可留待以后处理"
            onChange={(event) => setAnswers((current) => ({ ...current, [answerKey(row)]: event.target.value }))} /></label>
          {row.recommendation && <button type="button" className="button secondary" disabled={batchLocked || !row.id || answers[answerKey(row)] === row.recommendation}
            onClick={() => setAnswers((current) => ({ ...current, [answerKey(row)]: row.recommendation! }))}>采纳建议</button>}
        </section>)}
      </> : <p className="scope-empty">暂无待确认项。</p>}
    </div> : <div className="scope-review">
      <div className="scope-list">
        <div className="scope-items" aria-label="需求列表">
          {visible.map(({ row, index }) => <button type="button" className="scope-item" key={row.id ?? index}
            disabled={Boolean(editing)} aria-pressed={selected?.index === index} onClick={() => choose(index, row.id)}>
            <strong>{row.text}</strong><small className={incomplete(row) && !row.excluded ? 'scope-pending' : undefined}>
              {row.excluded ? '已排除' : incomplete(row) ? '待确认' : '已齐备'}</small>
          </button>)}
          {!visible.length && <p className="scope-empty">{filter === 'excluded' ? '暂无排除项。' : '分析完成后，需求会列在这里。也可以手动添加。'}</p>}
        </div>
      </div>
      <section className="scope-detail" aria-label="当前需求">
        {editing ? <form className="scope-edit-fields" onSubmit={(event) => {
          event.preventDefault();
          if (!editing.row.text.trim()) return;
          if (editing.index === rows.length) change([...rows, editing.row]);
          else update(editing.index, editing.row);
          setFilter('all');
          choose(editing.index, editing.row.id);
          setEditing(null);
        }}>
          <h3>{editing.row.text || '添加需求'}</h3>
          {fields.map(([name, label, maxLength]) => <label key={name}>{label}
            <textarea rows={2} required={name === 'text'} maxLength={maxLength}
              value={editing.row[name]} disabled={locked}
              onChange={(event) => setEditing({ ...editing, row: { ...editing.row, [name]: event.target.value } })} />
          </label>)}
          <div className="form-row scope-edit-actions">
            <button type="button" className="button secondary" onClick={() => setEditing(null)}>取消编辑</button>
            <button type="submit" className="button secondary" disabled={locked || !editing.row.text.trim()}>完成本行编辑</button>
          </div>
        </form> : item && selected ? <>
          <h3>{item.text}</h3>
          <dl>
            <dt>需求来源</dt><dd>{item.sourceRef ? <details className="scope-source"><summary>{item.sourceRef.locator}</summary><p>{item.sourceRef.quote}</p></details>
              : item.origin === 'user' ? '用户补充' : '项目描述或对话'}</dd>
            {fields.slice(1, 4).map(([name, label]) => <div key={name}><dt>{label}</dt><dd>{item[name] || '待补充'}</dd></div>)}
          </dl>
          {!item.excluded && incomplete(item) && <div className="scope-question">
            {item.question && <strong>{item.question}</strong>}
            {item.recommendation && <p className="scope-recommendation"><b>AI 建议：</b>{item.recommendation}</p>}
            <button type="button" className="button secondary" onClick={() => setFilter('pending')}>集中处理待确认项</button>
          </div>}
          <div className="scope-detail-actions">
            {item.excluded ? <>
              <button type="button" className="text-button" disabled={locked}
                onClick={() => update(selected.index, { excluded: false })}>恢复到范围</button>
              {item.origin === 'user' && <button type="button" className="text-button" disabled={locked}
                onClick={() => change(rows.filter((_, index) => index !== selected.index))}>删除条目</button>}
            </> : <>
              <button type="button" className="text-button" disabled={locked}
                onClick={() => setEditing({ index: selected.index, row: item })}><Pencil size={15} /> 编辑条目</button>
              <button type="button" className="text-button" disabled={locked} onClick={() => {
                update(selected.index, { excluded: true });
              }}><Trash2 size={15} /> 排除此项</button>
            </>}
            {target && rowId && <button type="button" className="text-button" onClick={() => onPreview(rowId)}>查看页面 <ArrowUpRight size={14} /></button>}
            {rowId && steps.length > 0 && <button type="button" className="text-button" onClick={() => onSteps(rowId)}>查看录制步骤</button>}
          </div>
          {hasSource && sourceMatches && !item.excluded && <div className="scope-detail-actions">
            {!target && <span className="scope-chip warning">待补页面关联</span>}
            {!steps.some(({ checks }) => checks) && <span className="scope-chip warning">待补结果检查</span>}
          </div>}
        </> : <p className="scope-empty">选择一条需求查看详情。</p>}
      </section>
    </div>}
    <footer className="scope-footer workbench-footer">
      <small role="status">{filter === 'pending' && pending && !busy
        ? hasDraft ? '请先保存需求草稿。' : `已填写 ${prepared.length} / ${pending} 项，空白项保留待确认。`
        : footerNote}</small>
      {changes && <button type="button" className="button secondary" disabled={locked || Boolean(editing) || invalid}
        onClick={() => void save(false)}>保存草稿</button>}
      {scope.retryScopeTaskId && <button type="button" className="button secondary" disabled={batchLocked}
        onClick={() => scope.retryScopeTaskId && onRetryAnswers(scope.retryScopeTaskId)}>重试本批补充</button>}
      {filter === 'pending' && pending > 0 ? <button type="button" className="button primary" disabled={batchLocked || !prepared.length}
        onClick={() => onAnswers(prepared)}>{busy ? '正在整理…' : prepared.length ? `提交 ${prepared.length} 项补充` : '提交补充'}</button>
      : reviewing ? <button type="button" className="button primary" disabled={locked || Boolean(editing) || !active.length || pending > 0 || invalid}
        onClick={() => void save(true)}>确认演示范围</button>
      : <button type="button" className="button primary" disabled={locked || Boolean(editing)}
        onClick={() => hasSource && sourceMatches ? onPreview('') : onGenerate(scope.editToken)}>
        {hasSource ? sourceMatches ? '查看系统预览' : '更新演示系统' : '生成演示系统'}</button>}
    </footer>
  </section>;
}
