import React, { Component, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import '@xyflow/react/style.css';
import './styles.css';
import App from './App.jsx';

const CollectorStudio = lazy(() => import('./components/collector/CollectorStudio.jsx'));
const UiGraphStudioModal = lazy(() => import('./components/modals/UiGraphStudioModal.jsx'));
const AgentWorkspace = lazy(() => import('./components/ai/AgentWorkspace.jsx'));

class RootErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, info: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    this.setState({ error, info });
    // eslint-disable-next-line no-console
    console.error('[MeoUI ErrorBoundary]', error, info?.componentStack || '');
    const msg = String(error?.message || error || '');
    if (/dynamically imported module|ChunkLoadError|Importing a module script failed/i.test(msg)) {
      try {
        const key = 'meo_chunk_reload_at';
        const last = Number(sessionStorage.getItem(key) || 0);
        if (Date.now() - last > 8000) {
          sessionStorage.setItem(key, String(Date.now()));
          window.location.reload();
        }
      } catch { /* ignore */ }
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    const msg = this.state.error?.message || String(this.state.error || '未知渲染错误');
    const stack = this.state.error?.stack || '';
    const compStack = this.state.info?.componentStack || '';
    return (
      <div style={{
        minHeight: '100vh', padding: 28, background: '#f8fafc', color: '#0f172a',
        fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif', boxSizing: 'border-box',
      }}>
        <div style={{
          maxWidth: 860, margin: '24px auto', background: '#fff', border: '1px solid #fecaca',
          borderRadius: 14, padding: 22, boxShadow: '0 8px 28px rgba(15,23,42,0.08)',
        }}>
          <h2 style={{ margin: '0 0 8px', color: '#dc2626', fontSize: 18 }}>妙妙助手界面渲染异常</h2>
          <div style={{ fontSize: 13, color: '#334155', marginBottom: 14 }}>
            前端组件抛出未捕获异常（已拦截以防止静默白屏）。可点击下方按钮刷新界面，或将以下错误信息提交排查：
          </div>
          <pre style={{
            background: '#0f172a', color: '#f8fafc', padding: 14, borderRadius: 10,
            fontSize: 12, lineHeight: 1.5, overflow: 'auto', maxHeight: 360, whiteSpace: 'pre-wrap',
          }}>
            {`${msg}\n\n${stack}${compStack ? `\n\nComponent Stack:${compStack}` : ''}`}
          </pre>
          <div style={{ marginTop: 14, display: 'flex', gap: 10 }}>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '8px 16px', borderRadius: 8, border: 'none',
                background: '#6d4aff', color: '#fff', cursor: 'pointer', fontSize: 13, fontWeight: 600,
              }}
            >
              重新加载界面
            </button>
          </div>
        </div>
      </div>
    );
  }
}

window.addEventListener('error', (ev) => {
  // eslint-disable-next-line no-console
  console.error('[MeoUI window.error]', ev?.message || ev?.error, ev?.filename, ev?.lineno, ev?.colno, ev?.error?.stack || '');
});
window.addEventListener('unhandledrejection', (ev) => {
  // eslint-disable-next-line no-console
  console.error('[MeoUI unhandledrejection]', ev?.reason?.stack || ev?.reason || ev);
});

const view = new URLSearchParams(window.location.search).get('view');

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <RootErrorBoundary>
      {view === 'collector'
        ? <Suspense fallback={null}><CollectorStudio standalone /></Suspense>
        : view === 'uigraph'
          ? <Suspense fallback={null}><UiGraphStudioModal standalone /></Suspense>
          : view === 'agent'
            ? <Suspense fallback={null}><AgentWorkspace standalone /></Suspense>
            : <App />}
    </RootErrorBoundary>
  </React.StrictMode>,
);
