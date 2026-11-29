import { useEffect, useState } from 'react';
import { ArrowUpRight, Pencil, Plus, Trash2 } from 'lucide-react';
import { api, type Plan, type PlanDraft, type ProjectScope, type ScopeRow } from './api';

const fields = [
  ['text', '需求条目', 12000], ['system', '系统功能', 2000], ['demonstration', '演示方式', 4000],
  ['outcome', '预期可见结果', 4000], ['question', '待确认问题', 2000],
] as const;

const incomplete = (row: ScopeRow) => !row.system.trim() || !row.demonstration.trim() || !row.outcome.trim() || Boolean(row.question.trim());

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
  briefChanged: boolean;
  hasSource: boolean;
  selectedId: string;
  onSelect: (id: string) => void;
  onPreview: (id: string) => void;
  onDraftChange: (dirty: boolean) => void;
  onSaved: (scope: ProjectScope) => void;
  onAnalyze: () => void;
  onGenerate: (token: string) => void;
  onSteps: (id: string) => void;
};

export function ScopePanel({ projectId, scope, plan, busy, briefChanged, hasSource, selectedId, onSelect, onPreview, onDraftChange, onSaved, onAnalyze, onGenerate, onSteps }: Props) {
  const [changes, setChanges] = useState<{ items: ScopeRow[]; token: string } | null>(null);
  const [editing, setEditing] = useState<{ index: number; row: ScopeRow } | null>(null);
  const [localSelection, setLocalSelection] = useState<number | null>(null);
  const [answer, setAnswer] = useState('');
  const [filter, setFilter] = useState<'all' | 'pending' | 'excluded'>('all');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const rows = changes?.items ?? scope.items;
  const active = rows.filter((row) => !row.excluded);
  const pending = active.filter(incomplete).length;
  const reviewing = !scope.confirmed || Boolean(changes);
  const sourceMatches = Boolean(scope.publishedToken && scope.publishedToken === scope.editToken && !changes);
  const proposal = plan?.state === 'needs_update' && plan.proposal ? plan.proposal
    : plan?.draft && Object.keys(plan.draft).length ? plan.draft : plan?.proposal;
  const missing = sourceMatches ? active.filter((row) => row.id && !stepsForScope(proposal, row.id).some(({ checks }) => checks)).length : 0;
  const hasDraft = Boolean(changes || editing);
  useEffect(() => onDraftChange(hasDraft), [hasDraft, onDraftChange]);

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
    filter === 'excluded' ? row.excluded : !row.excluded && (filter !== 'pending' || incomplete(row)));
  const selected = visible.find(({ row, index }) => row.id ? row.id === selectedId : index === localSelection) ?? visible[0];
  const item = selected?.row;
  const rowId = item?.id;
  const target = rowId && sourceMatches ? scope.previewTargets[rowId] : '';
  const steps = rowId && sourceMatches ? stepsForScope(proposal, rowId) : [];
  const locked = busy || saving;
  const invalid = rows.some((row) => !row.text.trim());
  const footerNote = editing ? '请先完成当前条目的编辑。'
    : briefChanged ? '确认前，请返回填写需求并重新分析。'
    : !active.length ? '至少保留一条需求。'
    : pending ? `还有 ${pending} 项待确认，处理后可继续。`
    : reviewing ? '需求信息已齐全，可以确认范围。'
    : hasSource && !sourceMatches ? '当前预览来自上一次生成。'
    : missing ? `录制方案有 ${missing} 项待补结果检查。` : '演示范围已确认。';

  function choose(index: number, id?: string) {
    setLocalSelection(index);
    onSelect(id ?? '');
    setAnswer('');
  }

  return <section className="panel scope-table-card" aria-labelledby="scope-heading">
    <div className="scope-heading">
      <div><h2 id="scope-heading">确认演示范围</h2>
        <small>{active.length} 项纳入范围 · {pending} 项待确认</small></div>
      <div className="scope-tools">
        <button type="button" className="button secondary" disabled={locked || Boolean(changes || editing)} onClick={onAnalyze}>重新分析</button>
        <button type="button" className="button secondary" disabled={locked || Boolean(editing) || rows.length >= 200} onClick={() => {
          setFilter('all');
          setEditing({ index: rows.length, row: { text: '', system: '', demonstration: '', outcome: '',
            question: '', origin: 'user', excluded: false, sourceRef: null } });
        }}><Plus size={16} /> 添加需求</button>
      </div>
    </div>
    {error && <p className="notice scope-error" role="alert">{error}</p>}
    <div className="scope-review">
      <div className="scope-list">
        <div className="scope-filters" aria-label="筛选需求">
          <button type="button" className="text-button" disabled={Boolean(editing)} aria-pressed={filter === 'all'} onClick={() => { setFilter('all'); setAnswer(''); }}>全部 {active.length}</button>
          <button type="button" className="text-button" disabled={Boolean(editing)} aria-pressed={filter === 'pending'} onClick={() => { setFilter('pending'); setAnswer(''); }}>待确认 {pending}</button>
          <button type="button" className="text-button" disabled={Boolean(editing)} aria-pressed={filter === 'excluded'} onClick={() => { setFilter('excluded'); setAnswer(''); }}>已排除</button>
        </div>
        <div className="scope-items" aria-label="需求列表">
          {visible.map(({ row, index }) => <button type="button" className="scope-item" key={row.id ?? index}
            disabled={Boolean(editing)} aria-pressed={selected?.index === index} onClick={() => choose(index, row.id)}>
            <strong>{row.text}</strong><small className={incomplete(row) && !row.excluded ? 'scope-pending' : undefined}>
              {row.excluded ? '已排除' : incomplete(row) ? '待确认' : '已齐备'}</small>
          </button>)}
          {!visible.length && <p className="scope-empty">{filter === 'excluded' ? '暂无排除项。'
            : filter === 'pending' ? '暂无待确认项。' : '分析完成后，需求会列在这里。也可以手动添加。'}</p>}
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
          {item.question && !item.excluded && <form className="scope-question" onSubmit={(event) => {
            event.preventDefault();
            if (!answer.trim()) return;
            update(selected.index, { system: answer.trim(), question: '' });
            setAnswer('');
          }}>
            <strong>{item.question}</strong>
            <label>确认后的系统功能<textarea rows={2} maxLength={2000} value={answer} disabled={locked}
              placeholder={item.system || '填写确认后的功能说明'} onChange={(event) => setAnswer(event.target.value)} /></label>
            <button type="submit" className="button secondary" disabled={locked || !answer.trim()}>确认此项</button>
          </form>}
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
                setAnswer('');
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
    </div>
    <footer className="scope-footer workbench-footer">
      <small role="status">{footerNote}</small>
      {changes && <button type="button" className="button secondary" disabled={locked || Boolean(editing) || invalid}
        onClick={() => void save(false)}>保存草稿</button>}
      {reviewing ? <button type="button" className="button primary" disabled={locked || briefChanged || Boolean(editing) || !active.length || pending > 0 || invalid}
        onClick={() => void save(true)}>确认演示范围</button>
      : <button type="button" className="button primary" disabled={locked || briefChanged || Boolean(editing)}
        onClick={() => hasSource && sourceMatches ? onPreview('') : onGenerate(scope.editToken)}>
        {hasSource ? sourceMatches ? '查看系统预览' : '更新演示系统' : '生成演示系统'}</button>}
    </footer>
  </section>;
}
