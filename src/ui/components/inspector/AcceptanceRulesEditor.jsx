import React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { validateAcceptanceRules } from '../../../shared/acceptance.js';
import { uid } from '../../helpers.js';

const types = { variable: '比较变量', artifact: '检查成果', manual: '人工核实' };
const operators = { eq: '等于', ne: '不等于', gt: '大于', gte: '至少', lt: '小于', lte: '至多' };
const defaults = { boolean: true, string: '', number: 0 };

function VariableRule({ rule, variables, patch }) {
  const datatype = rule.value == null ? 'number' : typeof rule.value;
  const changeType = type => patch({ value: defaults[type], op: type === 'number' ? rule.op : 'eq' });
  const listId = 'accept-' + rule.id;
  return (
    <>
      <input className="input" list={listId} aria-label="变量名" placeholder="本次写入的变量名" maxLength={128}
        value={rule.variable ?? ''} onChange={e => {
          const variable = e.target.value;
          const declared = variables.find(v => v.name === variable)?.type;
          const typeChanged = Object.hasOwn(defaults, declared) && datatype !== declared;
          patch({ variable, ...(typeChanged ? { value: defaults[declared], op: 'eq' } : {}) });
        }} />
      <datalist id={listId}>{variables.map(v => <option key={v.name} value={v.name} />)}</datalist>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        <select className="select" aria-label="目标值类型" value={datatype} onChange={e => changeType(e.target.value)}>
          <option value="boolean">布尔</option><option value="number">数字</option><option value="string">文本</option>
        </select>
        <select className="select" aria-label="比较方式" value={rule.op || ''} onChange={e => patch({ op: e.target.value })}>
          {Object.entries(operators).map(([op, label]) => (
            (datatype === 'number' || ['eq', 'ne'].includes(op)) && <option key={op} value={op}>{label}</option>
          ))}
        </select>
      </div>
      {datatype === 'boolean' ? (
        <select className="select" aria-label="目标值" value={String(rule.value)} onChange={e => patch({ value: e.target.value === 'true' })}>
          <option value="true">真 (true)</option><option value="false">假 (false)</option>
        </select>
      ) : (
        <input className="input" aria-label="目标值" placeholder="目标值" type={datatype === 'number' ? 'number' : 'text'} step="any"
          value={rule.value ?? ''} maxLength={500}
          onChange={e => patch({ value: datatype === 'number' ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value })} />
      )}
    </>
  );
}

export default function AcceptanceRulesEditor({ flow, onChange }) {
  const raw = flow.spec?.acceptance_rules;
  const errors = validateAcceptanceRules(raw);
  const rules = Array.isArray(raw) ? raw : [];
  const replace = (index, rule) => onChange(rules.map((prev, i) => i === index ? rule : prev));
  const remove = index => onChange(rules.filter((_, i) => i !== index));
  const makeRule = (type, prev) => ({
    id: prev?.id || uid('goal'), label: prev?.label || '', type,
    ...(type === 'variable' ? { variable: '', op: 'eq', value: true } : {}),
    ...(type === 'artifact' ? { min_count: 1 } : {}),
  });
  return (
    <>
      <div className="muted-sm">实跑成功后逐项核对。变量需在本轮写入，人工项在运行报告中确认。所有项通过才算达成目标。</div>
      {rules.map((r, i) => {
        const patch = change => replace(i, { ...r, ...change });
        return (
          <div key={r?.id || i} style={{ display: 'grid', gap: 6, padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
            <div className="row gap-6">
              <select className="select" aria-label="验收方式" value={r?.type || ''} onChange={e => replace(i, makeRule(e.target.value, r))}>
                {Object.entries(types).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
              </select>
              <button className="icon-btn" title="移除验收项" onClick={() => remove(i)}><Trash2 size={13} /></button>
            </div>
            <input className="input" aria-label="验收目标" placeholder="填写可核实的目标" value={r?.label ?? ''} maxLength={120} onChange={e => patch({ label: e.target.value })} />
            {r?.type === 'variable' && <VariableRule rule={r} variables={flow.variables || []} patch={patch} />}
            {r?.type === 'artifact' && (
              <>
                <input className="input" aria-label="成果类别" placeholder="类别 kind，留空不限" maxLength={80} value={r.kind ?? ''}
                  onChange={e => {
                    const next = { ...r, kind: e.target.value };
                    if (!next.kind) delete next.kind;
                    replace(i, next);
                  }} />
                <label className="row gap-6">至少
                  <input className="input" aria-label="成果最少数量" type="number" min="1" max="1000000"
                    value={r.min_count === null ? '' : r.min_count ?? 1}
                    onChange={e => patch({ min_count: e.target.value === '' ? null : Number(e.target.value) })} />件
                </label>
              </>
            )}
          </div>
        );
      })}
      {errors.length > 0 && <div className="muted-sm" role="alert" style={{ color: 'var(--danger)', overflowWrap: 'anywhere' }}>{errors[0]}</div>}
      <div className="row gap-6" style={{ flexWrap: 'wrap', marginTop: 6 }}>
        {Object.entries(types).map(([type, label]) => (
          <button className="btn tiny" key={type} disabled={rules.length >= 30} onClick={() => onChange([...rules, makeRule(type)])}>
            <Plus size={11} />{label}
          </button>
        ))}
      </div>
    </>
  );
}
