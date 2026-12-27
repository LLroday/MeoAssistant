import React, { useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Undo2 } from 'lucide-react';
import { clamp } from '../../helpers.js';
import { appendMasks, maskRect, sameSizeTarget } from './bundlePrivacyReview.mjs';
import '../../styles/bundle-privacy.css';

const kinds = { reference: '参考图', asset: '模板', data: '数据图', knowledge: '知识图片' };

function localImage(url) {
  return /^data:image\/(?:png|jpeg|jpg|webp|bmp);base64,/i.test(url) ? url : undefined;
}

function Cover({ rect: [left, top, right, bottom] }) {
  return <span className="bp-cover" style={{
    left: left * 100 + '%', top: top * 100 + '%',
    width: (right - left) * 100 + '%', height: (bottom - top) * 100 + '%',
  }} />;
}

// The bounding box is always the image itself. Scroll position, zoom and
// letterboxing therefore don't affect normalized coordinates.
function point(e) {
  const box = e.currentTarget.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  return {
    x: clamp((e.clientX - box.left) / box.width, 0, 1),
    y: clamp((e.clientY - box.top) / box.height, 0, 1),
  };
}

function ImageEditor({ image, disabled, patch, onApprove, onCopy, targets }) {
  const [native, setNative] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState(null);
  const drag = useRef(null);
  const url = localImage(image.data_url);
  const editable = !disabled && image.can_mask && loaded;
  const change = rects => patch({ rects, approved: false });

  function begin(e) {
    if (!editable || e.button !== 0 || !e.isPrimary || drag.current) return;
    e.preventDefault();
    const start = point(e);
    if (!start) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { start, id: e.pointerId };
  }
  function finish(e) {
    if (drag.current?.id !== e.pointerId) return;
    const rect = maskRect(drag.current.start, point(e), e.currentTarget.getBoundingClientRect());
    cancel(e);
    if (editable && rect) change([...image.rects, rect]);
  }
  function cancel(e) {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setDraft(null);
  }
  return (
    <>
      <div className="bp-tools">
        <span className="bp-file" title={image.label}>{image.label}</span>
        {image.count > 1 && <span className="bundle-chip">共用 {image.count} 处</span>}
        <button type="button" className="btn small" aria-pressed={native} disabled={!loaded || disabled}
          onClick={() => setNative(!native)}>{native ? '适应窗口' : '查看原尺寸'}</button>
      </div>
      <div className={'bp-frame' + (native ? ' bp-native' : '')}>
        {failed || !url ? (
          <span className="text-danger" role="alert">无法预览此图片，请检查文件格式后重新审查。</span>
        ) : (
          <div className={'bp-picture' + (editable ? ' editable' : '')}
            onPointerDown={begin}
            onPointerMove={e => {
              if (drag.current?.id === e.pointerId) setDraft(maskRect(drag.current.start, point(e), e.currentTarget.getBoundingClientRect()));
            }}
            onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={cancel}>
            <img src={url} alt={image.label} draggable={false} decoding="async"
              onLoad={() => setLoaded(true)} onError={() => { setFailed(true); setLoaded(false); }} />
            {image.rects.map((r, i) => <Cover key={i} rect={r} />)}
            {draft && <Cover rect={draft} />}
          </div>
        )}
      </div>
      <div className="bp-note">
        {image.can_mask ? '在图上拖动，框住身份信息并留出余量。导出时实色覆盖，边沿可能扩展到相邻编码块。'
          : '该图仅供检查。若含隐私，请先在源文件中处理后重新检查。'}
      </div>
      <div className="bp-tools">
        {image.can_mask && <>
          <button type="button" className="btn small" disabled={!editable || !image.rects.length}
            onClick={() => change(image.rects.slice(0, -1))}><Undo2 size={13} />撤销</button>
          <button type="button" className="btn small" disabled={!editable || !image.rects.length}
            onClick={() => change([])}>清空</button>
          {targets > 0 && <button type="button" className="btn small" disabled={!editable || !image.rects.length}
            title="只追加到同类型、同尺寸的图片。请核对每张图的布局，改动后的图片需要重新确认。"
            onClick={onCopy}>追加到另 {targets} 张同尺寸图</button>}
        </>}
        <span className="flex-1" />
        <button type="button" className={'btn small' + (image.approved ? '' : ' primary')}
          disabled={!loaded || disabled || Boolean(draft)}
          onClick={image.approved ? () => patch({ approved: false }) : onApprove}>
          {image.approved ? '撤回确认' : <><Check size={14} />确认此图</>}
        </button>
      </div>
    </>
  );
}

export default function BundleImageReview({ review, setReview, disabled }) {
  const { images, issues, summary } = review;
  const [index, setIndex] = useState(0);
  const current = images[index];
  const ready = images.filter(i => i.approved).length;
  const update = next => setReview({ ...review, images: next });
  const patch = changes => update(images.map(i => i === current ? { ...i, ...changes } : i));
  function approve() {
    patch({ approved: true });
    const pending = image => !image.approved && image !== current;
    const next = images.findIndex((i, n) => n > index && pending(i));
    if (next >= 0) setIndex(next);
    else if (images.some(pending)) setIndex(images.findIndex(pending));
  }

  return (
    <div className="bp-content">
      <div className="bundle-info-banner">
        <span>待分享内容含 {summary.flows} 个任务流、{summary.assets} 个模板、{summary.data_files} 个数据文件、
          {summary.ui_graphs} 张界面图谱和 {summary.knowledge} 条知识。请检查账号、头像、通知和图片边角。</span>
      </div>
      {issues.length > 0 && <div className="bundle-warn-box column" role="alert">
        <strong className="row gap-6"><AlertTriangle size={14} />有 {issues.length} 个问题阻止导出，请处理后重新检查</strong>
        <ul className="bp-issues">{issues.map((issue, i) => <li key={i}>
          {issue.location && <b>{issue.location} · </b>}{issue.message || issue.code}
        </li>)}</ul>
      </div>}
      {current ? <>
        <div className="bp-tools">
          <strong aria-live="polite">已确认 {ready} / {images.length} 张去重图片</strong>
          <button type="button" aria-label="上一张" className="btn small" onClick={() => setIndex(index - 1)}
            disabled={disabled || index === 0}><ChevronLeft size={15} /></button>
          <select className="bp-select" aria-label="选择图片" disabled={disabled} value={index}
            onChange={e => setIndex(Number(e.target.value))}>
            {images.map((item, i) => <option key={item.sha256} value={i}>
              {item.approved ? '✓' : '○'} {i + 1}. {kinds[item.kind] || '图片'} · {item.label}
              {item.rects.length ? '（遮挡 ' + item.rects.length + ' 处）' : ''}
            </option>)}
          </select>
          <button type="button" aria-label="下一张" className="btn small" onClick={() => setIndex(index + 1)}
            disabled={disabled || index === images.length - 1}><ChevronRight size={15} /></button>
        </div>
        <ImageEditor key={current.sha256} image={current} patch={patch} disabled={disabled}
          targets={images.filter(i => sameSizeTarget(current, i)).length}
          onCopy={() => update(appendMasks(images, current))} onApprove={approve} />
        {ready === images.length && !issues.length && <span className="bp-note" role="status">
          所有图片均已确认。导出时将复核内容摘要，涉及参考图遮挡时会对比界面识别结果。
        </span>}
      </> : <span className="bp-note">此次导出没有待审查的图片。</span>}
    </div>
  );
}
