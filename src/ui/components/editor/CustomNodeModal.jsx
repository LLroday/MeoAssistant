import React, { useState } from 'react';
import { Code2, Plus, Trash2, CheckCircle2, AlertTriangle, Loader2 } from 'lucide-react';
import Modal from '../common/Modal.jsx';
import { Select } from '../common/Select.jsx';
import { api } from '../../api.js';

const DEFAULT_CUSTOM_CODE = [
  '// 自定义节点实现（支持 async/await）',
  '// 可用变量：meo.* SDK、inputs.<引脚ID>、props.<参数ID>',
  'meo.log("执行自定义节点");',
  'return { port: "then", outputs: { result: inputs.value ?? null } };',
].join('\n');

const SNIPPETS = [
  { label: 'meo.click', code: 'await meo.click(500, 300);' },
  { label: 'meo.key', code: 'await meo.key("space");' },
  { label: 'meo.holdKey', code: 'await meo.holdKey("shift", 200);' },
  { label: 'meo.checkPixels', code: 'const px = await meo.checkPixels("100,100,#ffffff,25");' },
  { label: 'meo.ocr', code: 'const lines = await meo.ocr("0,0,400,100");' },
  { label: 'meo.runSubflow', code: 'await meo.runSubflow("flow_xxx", {});' },
  { label: 'meo.opt', code: 'const v = meo.opt.my_option;' },
];

export default function CustomNodeModal({ nodeDef, onClose, onSaved, toast }) {
  const isEdit = Boolean(nodeDef?.type);
  const [slug, setSlug] = useState((nodeDef?.type || '').replace(/^custom\./, ''));
  const [title, setTitle] = useState(nodeDef?.title || '');
  const [description, setDescription] = useState(nodeDef?.description || '');
  const [color, setColor] = useState(nodeDef?.color || '#ec4899');
  const [execInput, setExecInput] = useState(nodeDef ? nodeDef.execInput !== false : true);
  const [execOutputs, setExecOutputs] = useState(
    nodeDef?.execOutputs?.length ? nodeDef.execOutputs : [{ id: 'then', label: '完成' }, { id: 'failed', label: '失败' }],
  );
  const [dataInputs, setDataInputs] = useState(nodeDef?.dataInputs || []);
  const [dataOutputs, setDataOutputs] = useState(nodeDef?.dataOutputs || [{ id: 'result', label: '结果', type: 'any' }]);
  const [propsList, setPropsList] = useState(nodeDef?.props || []);
  const [code, setCode] = useState(nodeDef?.code || DEFAULT_CUSTOM_CODE);
  const [syntax, setSyntax] = useState(null);
  const [saving, setSaving] = useState(false);

  const checkSyntax = async () => {
    try {
      const res = await api.validateCode(code, 'async');
      setSyntax(res);
      return res.ok;
    } catch (e) {
      setSyntax({ ok: false, error: e.message });
      return false;
    }
  };

  const handleSave = async () => {
    const cleanSlug = slug.trim().toLowerCase().replace(/^custom\./, '');
    if (!cleanSlug || !title.trim()) {
      toast?.('请填写节点标识与显示名称', 'warn');
      return;
    }
    setSaving(true);
    try {
      const saved = await api.saveCustomNode({
        type: `custom.${cleanSlug}`,
        title: title.trim(),
        description: description.trim(),
        icon: 'code-2',
        color,
        execInput,
        execOutputs: execInput ? execOutputs : [],
        dataInputs,
        dataOutputs,
        props: propsList,
        code,
      });
      toast?.(`自定义节点「${saved.node.title}」已保存`, 'success');
      onSaved?.(saved.node);
      onClose();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const el = e.target;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${code.slice(0, start)}  ${code.slice(end)}`;
      setCode(next);
      setTimeout(() => { el.selectionStart = el.selectionEnd = start + 2; }, 0);
    }
  };

  return (
    <Modal
      title={isEdit ? `编辑自定义节点：${nodeDef.title}` : '新建自定义节点（BlueprintCallable）'}
      subtitle="用 JavaScript 封装游戏专属复合逻辑，保存后立即出现在节点库，可供所有蓝图拖拽复用"
      icon={<Code2 size={18} />}
      xl
      onClose={onClose}
      footer={(
        <>
          <div className="foot-left">
            {syntax && (
              syntax.ok
                ? <span className="tag ok"><CheckCircle2 size={11} /> 语法检查通过</span>
                : <span className="text-danger text-sm"><AlertTriangle size={12} /> {syntax.error}</span>
            )}
          </div>
          <button className="btn ghost" onClick={checkSyntax}>检查语法</button>
          <button className="btn ghost" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={saving || !slug.trim() || !title.trim()} onClick={handleSave}>
            {saving && <Loader2 size={13} className="spin" />} 保存自定义节点
          </button>
        </>
      )}
    >
      <div className="custom-node-grid">
        <div className="form-grid">
          <div className="row gap-8">
            <div className="field flex-1">
              <label>显示名称</label>
              <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：连招伤害决策" />
            </div>
            <div className="field flex-1">
              <label>节点标识 (custom.xxx)</label>
              <input
                className="input mono"
                value={slug}
                disabled={isEdit}
                onChange={(e) => setSlug(e.target.value.replace(/[^a-zA-Z0-9_]/g, '').toLowerCase())}
                placeholder="如 calc_combo"
              />
            </div>
          </div>

          <div className="row gap-8">
            <div className="field flex-1">
              <label>说明</label>
              <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="简述节点用途" />
            </div>
            <div className="field" style={{ width: 90 }}>
              <label>颜色</label>
              <input className="input" type="color" value={color} onChange={(e) => setColor(e.target.value)} style={{ height: 32, padding: 2 }} />
            </div>
          </div>

          <label className="switch-inline">
            <input type="checkbox" checked={execInput} onChange={(e) => setExecInput(e.target.checked)} />
            <span>包含执行引脚（取消勾选则作为纯数据计算节点）</span>
          </label>

          {execInput && (
            <div className="pin-editor">
              <div className="row justify-between mb-6">
                <span className="sub-label">执行出口 (execOutputs)</span>
                <button type="button" className="btn tiny" onClick={() => setExecOutputs([...execOutputs, { id: `out_${execOutputs.length + 1}`, label: '分支' }])}>
                  <Plus size={11} /> 添加
                </button>
              </div>
              {execOutputs.map((p, i) => (
                <div key={i} className="row gap-4 mb-6">
                  <input className="input mono flex-1" value={p.id} placeholder="port id" onChange={(e) => setExecOutputs(execOutputs.map((x, idx) => (idx === i ? { ...x, id: e.target.value } : x)))} />
                  <input className="input flex-1" value={p.label} placeholder="显示名" onChange={(e) => setExecOutputs(execOutputs.map((x, idx) => (idx === i ? { ...x, label: e.target.value } : x)))} />
                  <button type="button" className="icon-btn micro danger" onClick={() => setExecOutputs(execOutputs.filter((_, idx) => idx !== i))}><Trash2 size={11} /></button>
                </div>
              ))}
            </div>
          )}

          <div className="pin-editor">
            <div className="row justify-between mb-6">
              <span className="sub-label">数据输入引脚 (inputs.*)</span>
              <button type="button" className="btn tiny" onClick={() => setDataInputs([...dataInputs, { id: `in_${dataInputs.length + 1}`, label: '输入', type: 'any', default: '' }])}>
                <Plus size={11} /> 添加
              </button>
            </div>
            {dataInputs.map((p, i) => (
              <div key={i} className="row gap-4 mb-6">
                <input className="input mono flex-1" value={p.id} placeholder="id" onChange={(e) => setDataInputs(dataInputs.map((x, idx) => (idx === i ? { ...x, id: e.target.value } : x)))} />
                <input className="input flex-1" value={p.label} placeholder="名称" onChange={(e) => setDataInputs(dataInputs.map((x, idx) => (idx === i ? { ...x, label: e.target.value } : x)))} />
                <Select style={{ width: 92 }} value={p.type || 'any'} onChange={(e) => setDataInputs(dataInputs.map((x, idx) => (idx === i ? { ...x, type: e.target.value } : x)))}>
                  <option value="any">any</option>
                  <option value="number">number</option>
                  <option value="string">string</option>
                  <option value="boolean">boolean</option>
                  <option value="json">json</option>
                </Select>
                <button type="button" className="icon-btn micro danger" onClick={() => setDataInputs(dataInputs.filter((_, idx) => idx !== i))}><Trash2 size={11} /></button>
              </div>
            ))}
          </div>

          <div className="pin-editor">
            <div className="row justify-between mb-6">
              <span className="sub-label">数据输出引脚 (outputs.*)</span>
              <button type="button" className="btn tiny" onClick={() => setDataOutputs([...dataOutputs, { id: `res_${dataOutputs.length + 1}`, label: '输出', type: 'any' }])}>
                <Plus size={11} /> 添加
              </button>
            </div>
            {dataOutputs.map((p, i) => (
              <div key={i} className="row gap-4 mb-6">
                <input className="input mono flex-1" value={p.id} placeholder="id" onChange={(e) => setDataOutputs(dataOutputs.map((x, idx) => (idx === i ? { ...x, id: e.target.value } : x)))} />
                <input className="input flex-1" value={p.label} placeholder="名称" onChange={(e) => setDataOutputs(dataOutputs.map((x, idx) => (idx === i ? { ...x, label: e.target.value } : x)))} />
                <Select style={{ width: 92 }} value={p.type || 'any'} onChange={(e) => setDataOutputs(dataOutputs.map((x, idx) => (idx === i ? { ...x, type: e.target.value } : x)))}>
                  <option value="any">any</option>
                  <option value="number">number</option>
                  <option value="string">string</option>
                  <option value="boolean">boolean</option>
                  <option value="json">json</option>
                </Select>
                <button type="button" className="icon-btn micro danger" onClick={() => setDataOutputs(dataOutputs.filter((_, idx) => idx !== i))}><Trash2 size={11} /></button>
              </div>
            ))}
          </div>

          <div className="pin-editor">
            <div className="row justify-between mb-6">
              <span className="sub-label">节点参数 (props.*)</span>
              <button type="button" className="btn tiny" onClick={() => setPropsList([...propsList, { id: `param_${propsList.length + 1}`, label: '参数', type: 'text', default: '' }])}>
                <Plus size={11} /> 添加
              </button>
            </div>
            {propsList.map((p, i) => (
              <div key={i} className="row gap-4 mb-6">
                <input className="input mono flex-1" value={p.id} placeholder="id" onChange={(e) => setPropsList(propsList.map((x, idx) => (idx === i ? { ...x, id: e.target.value } : x)))} />
                <input className="input flex-1" value={p.label} placeholder="名称" onChange={(e) => setPropsList(propsList.map((x, idx) => (idx === i ? { ...x, label: e.target.value } : x)))} />
                <Select style={{ width: 92 }} value={p.type || 'text'} onChange={(e) => setPropsList(propsList.map((x, idx) => (idx === i ? { ...x, type: e.target.value } : x)))}>
                  <option value="text">text</option>
                  <option value="number">number</option>
                  <option value="bool">bool</option>
                  <option value="region">region</option>
                </Select>
                <button type="button" className="icon-btn micro danger" onClick={() => setPropsList(propsList.filter((_, idx) => idx !== i))}><Trash2 size={11} /></button>
              </div>
            ))}
          </div>
        </div>

        <div className="code-col">
          <div className="row justify-between mb-6">
            <span className="sub-label">节点实现代码 (async JavaScript)</span>
            <div className="expr-chips">
              {SNIPPETS.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  className="expr-chip"
                  onClick={() => setCode((c) => `${c}${c.endsWith('\n') ? '' : '\n'}${s.code}\n`)}
                >
                  +{s.label}
                </button>
              ))}
            </div>
          </div>
          <textarea
            className="code-textarea"
            value={code}
            onChange={(e) => { setCode(e.target.value); setSyntax(null); }}
            onKeyDown={handleKeyDown}
            spellCheck={false}
          />
        </div>
      </div>
    </Modal>
  );
}
