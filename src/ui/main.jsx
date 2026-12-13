import React, { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import '@xyflow/react/style.css';
import './styles.css';
import App from './App.jsx';

const CollectorStudio = lazy(() => import('./components/collector/CollectorStudio.jsx'));

const view = new URLSearchParams(window.location.search).get('view');

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {view === 'collector'
      ? <Suspense fallback={null}><CollectorStudio standalone /></Suspense>
      : <App />}
  </React.StrictMode>,
);
