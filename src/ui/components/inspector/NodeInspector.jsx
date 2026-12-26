import React, { useState } from 'react';
import { Trash2, Camera, Code2, CheckCircle2, AlertTriangle } from 'lucide-react';
import { api } from '../../api.js';
import { iconFor, isExprValue } from '../../helpers.js';
import ReactorRulesEditor from './ReactorRulesEditor.jsx';
import UiControlPicker from './UiControlPicker.jsx';
import SubflowOptionsEditor from './SubflowOptionsEditor.jsx';
import { Select } from '../common/Select.jsx';

const EXPR_ELIGIBLE = new Set(['text', 'textarea', 'number', 'bool', 'select', 'region', 'key', 'asset']);

export default function NodeInspector({
  node,
  flow,
  edges,
  flows,
  assets,
  providers,
  onUpdateNode,
  onDeleteNode,
  onPickRegion,
}) {
  const [exprOverrides, setExprOverrides] = useState({});
  const [codeCheck, setCodeCheck] = useState({});
  if (!node) {
    return <div className="empty-hint p-16">在画布上点击任意节点，即可在此编辑它的参数与表达式。</div>;
  }

  const meta = node.data?.meta;
  const values = node.data?.values || {};
  const flowOptions = flow?.options || [];
  const flowParams = flow?.params || [];
  const Icon = iconFor(meta?.icon);
  const connectedInputs = new Set(
    (edges || []).filter((e) => e.target === node.id).map((e) => e.targetHandle),
  );

  const setVal = (key, val) => onUpdateNode(node.id, { values: { [key]: val } });

  const renderExprChips = (key, curVal) => {
    if (!flowOptions.length && !flowParams.length) return null;
    const insertRef = (refText) => {
      const cur = String(curVal ?? '');
      const next = cur.startsWith('=') ? `${cur} ${refText}` : `=${refText}`;
      setVal(key, next);
    };
    return (
      <div className="expr-chips">
        {flowOptions.map((o) => (
          <button
            key={`opt_${o.key}`}
            type="button"
            className="expr-chip"
            onClick={() => insertRef(`opt.${o.key}`)}
            title={`插入运行策略 opt.${o.key} (${o.label || o.key})`}
          >
            opt.{o.key}
          </button>
        ))}
        {flowParams.map((p) => (
          <button
            key={`param_${p.key}`}
            type="button"
            className="expr-chip param"
            onClick={() => insertRef(`param.${p.key}`)}
            title={`插入流程参数 param.${p.key} (${p.label || p.key})`}
          >
            param.{p.key}
          </button>
        ))}
      </div>
    );
  };

  const renderField = (item, isInput = false) => {
    const key = item.id;
    const val = values[key] !== undefined ? values[key] : item.default;
    const type = isInput ? (item.type === 'boolean' ? 'bool' : (item.type === 'number' ? 'number' : 'text')) : item.type;
    const canExpr = EXPR_ELIGIBLE.has(type);
    const inExprMode = canExpr && (isExprValue(val) || Boolean(exprOverrides[`${node.id}:${key}`]));

    const toggleExpr = () => {
      const k = `${node.id}:${key}`;
      if (inExprMode) {
        setExprOverrides((p) => ({ ...p, [k]: false }));
        if (isExprValue(val)) setVal(key, item.default ?? '');
      } else {
        setExprOverrides((p) => ({ ...p, [k]: true }));
        if (!isExprValue(val)) setVal(key, val !== '' && val !== null && val !== undefined ? `=${val}` : '=');
      }
    };

    if (isInput && connectedInputs.has(key)) {
      return (
        <div key={key} className="field">
          <label>{item.label}</label>
          <div className="connected-pill">已由数据连线提供值</div>
        </div>
      );
    }

    return (
      <div key={key} className="field">
        <div className="field-head">
          <label title={item.help || item.description || ''}>{item.label}</label>
          {canExpr && (
            <button
              type="button"
              className={`fx-toggle ${inExprMode ? 'active' : ''}`}
              onClick={toggleExpr}
              title={inExprMode ? '切换回普通输入' : '切换为动态表达式 (=opt.xxx)'}
            >
              <Code2 size={10} /> ƒx
            </button>
          )}
        </div>

        {inExprMode ? (
          <>
            <input
              className="input mono expr-input"
              value={val ?? '='}
              placeholder="=opt.pulls_per_round * 2"
              onChange={(e) => setVal(key, e.target.value)}
            />
            {renderExprChips(key, val)}
          </>
        ) : type === 'code' ? (
          <div className="code-prop-wrap">
            <textarea
              className="textarea mono code-prop-editor"
              rows={8}
              spellCheck={false}
              value={val ?? ''}
              onChange={(e) => {
                setVal(key, e.target.value);
                setCodeCheck((p) => ({ ...p, [key]: null }));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Tab') {
                  e.preventDefault();
                  const el = e.target;
                  const s = el.selectionStart;
                  const en = el.selectionEnd;
                  const cur = String(val ?? '');
                  setVal(key, `${cur.slice(0, s)}  ${cur.slice(en)}`);
                  setTimeout(() => { el.selectionStart = el.selectionEnd = s + 2; }, 0);
                }
              }}
            />
            <div className="row justify-between mt-4">
              <button
                type="button"
                className="btn tiny ghost"
                onClick={async () => {
                  const res = await api.validateCode(String(val ?? ''), 'async');
                  setCodeCheck((p) => ({ ...p, [key]: res }));
                }}
              >
                <Code2 size={11} /> 语法检查
              </button>
              {codeCheck[key] && (
                codeCheck[key].ok
                  ? <span className="tag ok"><CheckCircle2 size={10} /> 语法通过</span>
                  : <span className="text-danger text-sm"><AlertTriangle size={11} /> {codeCheck[key].error}</span>
              )}
            </div>
          </div>
        ) : type === 'rules' ? (
          <ReactorRulesEditor
            value={Array.isArray(val) ? val : []}
            onChange={(next) => setVal(key, next)}
            conditionsOnly={node.data.type === 'vision.multi_check'}
            assets={assets}
            onPickRegion={onPickRegion}
          />
        ) : type === 'subflow_options' ? (
          <SubflowOptionsEditor
            flowId={values.flowId || ''}
            value={val || {}}
            onChange={(next) => setVal(key, next)}
          />
        ) : type === 'select' ? (
          <Select value={String(val ?? '')} onChange={(e) => setVal(key, e.target.value)}>
            {(item.options || []).map((o) => (
              <option key={String(o.value)} value={String(o.value)}>{o.label}</option>
            ))}
          </Select>
        ) : type === 'bool' ? (
          <label className="switch-inline">
            <input type="checkbox" checked={Boolean(val)} onChange={(e) => setVal(key, e.target.checked)} />
            <span>{val ? '是' : '否'}</span>
          </label>
        ) : type === 'number' ? (
          <input
            type="number"
            className="input"
            value={val ?? ''}
            min={item.min ?? undefined}
            max={item.max ?? undefined}
            step={item.step ?? 'any'}
            onChange={(e) => setVal(key, e.target.value === '' ? '' : Number(e.target.value))}
          />
        ) : type === 'textarea' || type === 'json' ? (
          <textarea
            className={`textarea ${type === 'json' ? 'mono' : ''}`}
            rows={type === 'json' ? 4 : 3}
            value={typeof val === 'object' ? JSON.stringify(val, null, 2) : (val ?? '')}
            placeholder={item.placeholder || ''}
            onChange={(e) => setVal(key, e.target.value)}
          />
        ) : type === 'region' ? (
          <div className="row gap-4">
            <input
              className="input mono flex-1"
              value={val ?? ''}
              placeholder={item.placeholder || 'x,y,w,h'}
              onChange={(e) => setVal(key, e.target.value)}
            />
            {onPickRegion && (
              <button type="button" className="icon-btn tiny" onClick={() => onPickRegion((r) => setVal(key, r))} title="截图框选区域">
                <Camera size={12} />
              </button>
            )}
          </div>
        ) : type === 'asset' ? (
          <div className="row gap-4">
            <Select className="flex-1" value={val ?? ''} onChange={(e) => setVal(key, e.target.value)}>
              <option value="">选择素材图片…</option>
              {(assets || []).map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
            </Select>
          </div>
        ) : type === 'flow' ? (
          <Select value={val ?? ''} onChange={(e) => setVal(key, e.target.value)}>
            <option value="">选择目标任务流…</option>
            {(flows || []).filter((f) => f.id !== flow?.id).map((f) => (
              <option key={f.id} value={f.id}>{f.name} ({f.project || 'global'})</option>
            ))}
          </Select>
        ) : type === 'provider' ? (
          <Select value={val ?? ''} onChange={(e) => setVal(key, e.target.value)}>
            <option value="">跟随默认 AI 服务商</option>
            {(providers || []).map((p) => (
              <option key={p.id} value={p.id}>{p.name} ({p.model})</option>
            ))}
          </Select>
        ) : (
          <input
            type="text"
            className="input"
            value={val ?? ''}
            placeholder={item.placeholder || ''}
            onChange={(e) => setVal(key, e.target.value)}
          />
        )}

        {item.help && <div className="field-help">{item.help}</div>}
      </div>
    );
  };

  return (
    <div className="insp-scroll">
      <div className="node-insp-head">
        <span className="node-insp-icon" style={{ background: meta?.color || '#7c5cff' }}>
          <Icon size={15} />
        </span>
        <div className="flex-1 min-w-0">
          <div className="node-insp-type">{meta?.title || node.data.type}</div>
          <div className="muted-sm mono">{node.data.type} · {node.id}</div>
        </div>
        {node.data.type !== 'control.start' && (
          <button className="icon-btn tiny danger" onClick={onDeleteNode} title="删除节点">
            <Trash2 size={14} />
          </button>
        )}
      </div>

      {meta?.description && <p className="insp-desc">{meta.description}</p>}

      <div className="insp-section">
        <div className="field">
          <label>节点标题</label>
          <input
            className="input"
            value={node.data.title || ''}
            placeholder={meta?.title || ''}
            onChange={(e) => onUpdateNode(node.id, { title: e.target.value })}
          />
        </div>
      </div>

      {(meta?.dataInputs || []).length > 0 && (
        <div className="insp-section">
          <div className="insp-sec-title">数据输入</div>
          {meta.dataInputs.map((pin) => renderField(pin, true))}
        </div>
      )}

      {meta?.type === 'vision.ui_control' && (
        <UiControlPicker key={node.id + ':' + flow?.target?.window_title} title={flow?.target?.window_title}
          onSelect={values => onUpdateNode(node.id, { values })} />
      )}

      {(meta?.props || []).length > 0 && (
        <div className="insp-section">
          <div className="insp-sec-title">节点参数</div>
          {meta.props.map((pr) => renderField(pr, false))}
        </div>
      )}
    </div>
  );
}
