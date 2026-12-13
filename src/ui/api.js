const jsonHeaders = { 'Content-Type': 'application/json' };

function getAuthToken() {
  try {
    return String(window?.meoDesktop?.getApiToken?.() || '').trim();
  } catch {
    return '';
  }
}

function authHeaders(extra = {}) {
  const tok = getAuthToken();
  return tok ? { ...extra, 'X-Meo-Token': tok } : { ...extra };
}

function appendAuthQuery(urlPath) {
  const tok = getAuthToken();
  if (!tok) return urlPath;
  const sep = urlPath.includes('?') ? '&' : '?';
  return `${urlPath}${sep}token=${encodeURIComponent(tok)}`;
}

async function request(path, options = {}) {
  const opts = {
    ...options,
    headers: authHeaders(options.headers || {}),
  };
  const res = await fetch(path, opts);
  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json();
      detail = data.detail || data.message || JSON.stringify(data);
    } catch {
      detail = await res.text().catch(() => '');
    }
    const err = new Error(detail || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  return res.json();
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

export const api = {
  health: () => request('/api/health'),
  visionStatus: () => request('/api/vision/status'),
  ocrStatus: (force = false) => request(`/api/ocr/status${force ? '?force=1' : ''}`),
  nodeTypes: () => request('/api/node-types'),
  docsRegistry: () => request('/api/docs/registry'),
  windows: () => request('/api/windows'),
  probeWindow: (payload) => request('/api/windows/probe', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  cdpTargets: (endpoint = '') => request(`/api/cdp/targets${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ''}`),
  benchCapture: (payload) => request('/api/diagnostics/bench', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),

  // Task library & projects
  library: () => request('/api/library'),
  projects: () => request('/api/projects'),
  createProject: (payload) => request('/api/projects', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  updateProject: (id, payload) => request(`/api/projects/${encodeURIComponent(id)}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload) }),
  deleteProject: (id, moveTo = 'global') => request(`/api/projects/${encodeURIComponent(id)}?move_to=${encodeURIComponent(moveTo)}`, { method: 'DELETE' }),

  // Flows & options & history
  flows: () => request('/api/flows'),
  flow: (id) => request(`/api/flows/${encodeURIComponent(id)}`),
  createFlow: (payload) => request('/api/flows', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  updateFlow: (id, payload) => request(`/api/flows/${encodeURIComponent(id)}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload) }),
  updateFlowMeta: (id, payload) => request(`/api/flows/${encodeURIComponent(id)}/meta`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload) }),
  saveOptionValues: (id, values) => request(`/api/flows/${encodeURIComponent(id)}/option-values`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ values }) }),
  saveParamValues: (id, values) => request(`/api/flows/${encodeURIComponent(id)}/param-values`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ values }) }),
  deleteFlow: (id) => request(`/api/flows/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  duplicateFlow: (id, name) => request(`/api/flows/${encodeURIComponent(id)}/duplicate`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ name }) }),
  validateFlow: (id) => request(`/api/flows/${encodeURIComponent(id)}/validate`, { method: 'POST' }),
  flowHistory: (id) => request(`/api/flows/${encodeURIComponent(id)}/history`),
  restoreFlowHistory: (id, ts) => request(`/api/flows/${encodeURIComponent(id)}/history/${encodeURIComponent(ts)}/restore`, { method: 'POST' }),
  flowDsl: (id) => request(`/api/flows/${encodeURIComponent(id)}/dsl`),
  applyFlowDsl: (id, dsl) => request(`/api/flows/${encodeURIComponent(id)}/dsl`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ dsl }) }),

  // Custom nodes & code validation
  customNodes: () => request('/api/custom-nodes'),
  saveCustomNode: (payload) => request('/api/custom-nodes', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  deleteCustomNode: (type) => request(`/api/custom-nodes/${encodeURIComponent(type)}`, { method: 'DELETE' }),
  validateCode: (code, mode = 'async') => request('/api/code/validate', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ code, mode }) }),

  // Runs
  runs: () => request('/api/runs'),
  runFlow: (id, payload = {}) => request(`/api/flows/${encodeURIComponent(id)}/run`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  stopRun: (id) => request(id ? `/api/runs/${encodeURIComponent(id)}/stop` : '/api/runs/stop', { method: 'POST' }),
  stopAllRuns: () => request('/api/runs/stop-all', { method: 'POST' }),
  pauseRun: (id) => request(`/api/runs/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  resumeRun: (id) => request(`/api/runs/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
  triggerHotkey: (action, combo = '') => request('/api/runs/hotkey', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ action, combo }) }),
  runStatus: (id) => request(`/api/runs/${encodeURIComponent(id)}`),
  runArtifacts: (id) => request(`/api/runs/${encodeURIComponent(id)}/artifacts`),
  recentArtifacts: () => request('/api/artifacts/recent'),
  exportRunArtifactsUrl: (id, format = 'json') => appendAuthQuery(`/api/runs/${encodeURIComponent(id)}/artifacts/export?format=${encodeURIComponent(format)}`),

  // Managed Sidecar Services
  sidecars: (project = '') => request(`/api/sidecars${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  saveSidecar: (payload) => request('/api/sidecars', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  deleteSidecar: (id) => request(`/api/sidecars/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sidecarAction: (id, action, payload = {}) => request(`/api/sidecars/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  sidecarLogs: (id, limit = 100) => request(`/api/sidecars/${encodeURIComponent(id)}/logs?limit=${encodeURIComponent(limit)}`),

  // Portable Flow Bundles
  exportBundle: (payload) => request('/api/bundles/export', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  importBundle: (payload) => request('/api/bundles/import', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),

  // Scheduled auto-repeat tasks (legacy one-shot scheduler)
  schedules: () => request('/api/schedules'),
  createSchedule: (payload) => request('/api/schedules', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  runScheduleNow: (id) => request(`/api/schedules/${encodeURIComponent(id)}/run-now`, { method: 'POST' }),
  cancelSchedule: (id) => request(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  cancelFlowSchedules: (flowId) => request(`/api/schedules?flow_id=${encodeURIComponent(flowId)}`, { method: 'DELETE' }),

  // Auto Tasks orchestrator (end-user queues, triggers & post-actions)
  autoTasks: () => request('/api/auto-tasks'),
  createAutoTask: (payload) => request('/api/auto-tasks', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  updateAutoTask: (id, payload) => request(`/api/auto-tasks/${encodeURIComponent(id)}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  deleteAutoTask: (id) => request(`/api/auto-tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  duplicateAutoTask: (id, name = '') => request(`/api/auto-tasks/${encodeURIComponent(id)}/duplicate`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ name }) }),
  runAutoTask: (id, payload = {}) => request(`/api/auto-tasks/${encodeURIComponent(id)}/run`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  stopAutoTask: (id) => request(`/api/auto-tasks/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  stopAllAutoTasks: () => request('/api/auto-tasks/stop-all', { method: 'POST' }),
  exportAutoTask: (id) => request(`/api/auto-tasks/${encodeURIComponent(id)}/export`),
  importAutoTask: (doc) => request('/api/auto-tasks/import', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(doc || {}) }),
  cancelSystemShutdown: () => request('/api/auto-tasks/cancel-shutdown', { method: 'POST' }),
  apCatalog: () => request('/api/ap-catalog'),
  syncApCatalog: (payload = {}) => request('/api/ap-catalog/sync', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  openApCatalog: (payload = {}) => request('/api/ap-catalog/open', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),

  // AI Supervisor & reviews
  reviews: (params = {}) => {
    const q = new URLSearchParams();
    if (params.flow_id) q.set('flow_id', params.flow_id);
    if (params.run_id) q.set('run_id', params.run_id);
    const qs = q.toString();
    return request(`/api/reviews${qs ? `?${qs}` : ''}`);
  },
  review: (id) => request(`/api/reviews/${encodeURIComponent(id)}`),
  requestReview: (payload) => request('/api/reviews', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  submitReview: (id, payload) => request(`/api/reviews/${encodeURIComponent(id)}/submit`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  applyReview: (id) => request(`/api/reviews/${encodeURIComponent(id)}/apply`, { method: 'POST' }),
  rejectReview: (id) => request(`/api/reviews/${encodeURIComponent(id)}/reject`, { method: 'POST' }),
  saveFlowSpec: (id, spec) => request(`/api/flows/${encodeURIComponent(id)}/spec`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ spec }) }),
  projectKnowledge: (projectId) => request(`/api/projects/${encodeURIComponent(projectId)}/knowledge`),
  upsertProjectKnowledge: (projectId, item) => request(`/api/projects/${encodeURIComponent(projectId)}/knowledge`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(item) }),

  // Multimodal Demo Recorder & Baseline Benchmarks (GAP-52/56/57/58)
  demoStatus: () => request('/api/demos/status'),
  demoContext: () => request('/api/demos/context'),
  setDemoContext: (payload) => request('/api/demos/context', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  demos: (project = '') => request(`/api/demos${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  demoDetail: (id, includeEventFrames = false) => request(`/api/demos/${encodeURIComponent(id)}${includeEventFrames ? '?include_event_frames=true' : ''}`),
  startDemo: (payload = {}) => request('/api/demos/start', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  stopDemo: () => request('/api/demos/stop', { method: 'POST' }),
  deleteDemo: (id) => request(`/api/demos/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  analyzeDemo: (id, payload = {}) => request(`/api/demos/${encodeURIComponent(id)}/analyze`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  benchmarks: (project = '') => request(`/api/benchmarks${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  saveBenchmark: (payload) => request('/api/benchmarks', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  deleteBenchmark: (id) => request(`/api/benchmarks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  deleteProjectKnowledge: (projectId, itemId) => request(`/api/projects/${encodeURIComponent(projectId)}/knowledge/${encodeURIComponent(itemId)}`, { method: 'DELETE' }),
  runPerf: (runId) => request(`/api/runs/${encodeURIComponent(runId)}/perf`),
  liveDebugSessions: (flowId = '') => request(`/api/live-debug/sessions${flowId ? `?flow_id=${encodeURIComponent(flowId)}` : ''}`),
  startLiveDebug: (payload) => request('/api/live-debug/sessions', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  stopLiveDebug: (id) => request(`/api/live-debug/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  deleteLiveDebug: (id) => request(`/api/live-debug/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  supervisorConfig: () => request('/api/supervisor/config'),
  saveSupervisorConfig: (payload) => request('/api/supervisor/config', { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload) }),

  // Capture, OCR & Assets
  capture: (payload) => request('/api/capture', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  captureDesktop: (payload = {}) => request('/api/capture/desktop', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  captureFocused: (payload = {}) => request('/api/capture/focused', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  ocrCapture: (payload) => request('/api/capture/ocr', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  assets: () => request('/api/assets'),
  uploadAsset: async (file, name = '') => {
    const data = await fileToBase64(file);
    return request('/api/assets/upload', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: name || file.name || 'upload.png', data }),
    });
  },
  uploadAssetBase64: (name, data) => request('/api/assets/upload', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ name, data }),
  }),
  cropAsset: (payload) => request('/api/assets/crop', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  deleteAsset: (name) => request(`/api/assets/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  // User Data (data/user-data/) & Map Pyramid Builder
  userDataList: (prefix = '') => request(`/api/user-data${prefix ? `?prefix=${encodeURIComponent(prefix)}` : ''}`),
  uploadUserDataFile: async (file, targetPath = '') => {
    const data_base64 = await fileToBase64(file);
    const dest = targetPath || file.name || `upload_${Date.now()}`;
    return request('/api/user-data/upload', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ path: dest, data_base64 }),
    });
  },
  uploadUserDataText: (path, text) => request('/api/user-data/upload', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ path, text }),
  }),
  deleteUserDataFile: (path) => request(`/api/user-data/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
  buildMapPyramid: (payload) => request('/api/user-data/build-pyramid', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(payload || {}),
  }),

  // 3D Route Studio & Scoped Map Library
  routesList: (params = {}) => {
    const q = new URLSearchParams();
    if (params.project) q.set('project', params.project);
    if (params.flowId) q.set('flowId', params.flowId);
    const qs = q.toString();
    return request(`/api/routes${qs ? `?${qs}` : ''}`);
  },
  routeLoad: (path) => request(`/api/routes/load?path=${encodeURIComponent(path)}`),
  routeCreate: (payload) => request('/api/routes/create', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  routeSave: (payload) => request('/api/routes/save', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  routeDelete: (path) => request('/api/routes/delete', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path }) }),
  routeSmooth: (payload) => request('/api/routes/smooth', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  routeHotspots: (params = {}) => {
    const q = new URLSearchParams();
    if (params.project) q.set('project', params.project);
    if (params.flowId) q.set('flowId', params.flowId);
    const qs = q.toString();
    return request(`/api/routes/hotspots${qs ? `?${qs}` : ''}`);
  },
  routeOptimize: (payload) => request('/api/routes/optimize', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  routeMapUpload: async (file, opts = {}) => {
    const imageBase64 = await fileToBase64(file);
    return request('/api/routes/maps/upload', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        filename: file?.name || 'map.png',
        imageBase64,
        ...opts,
      }),
    });
  },
  routeMapUpdateMeta: (payload) => request('/api/routes/maps/meta', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  routeMapDelete: (id) => request('/api/routes/maps/delete', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ id }) }),
  routeRecordStatus: () => request('/api/routes/record/status'),
  routeRecordStart: (payload) => request('/api/routes/record/start', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  routeRecordPause: () => request('/api/routes/record/pause', { method: 'POST' }),
  routeRecordResume: () => request('/api/routes/record/resume', { method: 'POST' }),
  routeRecordMark: (payload) => request('/api/routes/record/mark', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  routeRecordNewStroke: (payload = {}) => request('/api/routes/record/new-stroke', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  routeRecordStop: (payload = {}) => request('/api/routes/record/stop', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),

  // Universal Run Reports & Logs Center
  runsHistory: (params = {}) => {
    const q = new URLSearchParams();
    if (params.project) q.set('project', params.project);
    if (params.flowId) q.set('flowId', params.flowId);
    if (params.status) q.set('status', params.status);
    if (params.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return request(`/api/runs/history${qs ? `?${qs}` : ''}`);
  },
  runReport: (runId) => request(`/api/runs/${encodeURIComponent(runId)}/report`),
  exportRunReportUrl: (runId, format = 'json') => `/api/runs/${encodeURIComponent(runId)}/report/export?format=${encodeURIComponent(format)}`,
  runReportTemplates: () => request('/api/runs/report-templates'),
  saveRunReportTemplate: (payload) => request('/api/runs/report-templates', { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  runReplay: (payload) => request('/api/runs/replay', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),

  // Multi-Channel Notifications, Device Backends & Windows Child Session
  notificationsConfig: () => request('/api/notifications/config'),
  saveNotificationsConfig: (payload) => request('/api/notifications/config', { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  testNotification: (payload = {}) => request('/api/notifications/test', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  deviceBackends: (cdpPort = 9222) => request(`/api/devices/backends?cdpPort=${encodeURIComponent(cdpPort)}`),
  childSessionStatus: (refreshEnv = false) => request(`/api/child-session/status${refreshEnv ? '?refresh_env=1' : ''}`),
  checkChildSessionEnv: () => request('/api/child-session/check-env', { method: 'POST' }),
  repairChildSession: (payload = {}) => request('/api/child-session/repair', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  setChildSessionBlankPassword: (allow = false) => request('/api/child-session/blank-password', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ allow: Boolean(allow) }) }),
  setChildSessionCrossDeviceResume: (enabled = false) => request('/api/child-session/cross-device-resume', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ enabled: Boolean(enabled) }) }),
  cleanChildSessionPopups: () => request('/api/child-session/clean-popups', { method: 'POST' }),
  closeChildSessionApps: (payload = {}) => request('/api/child-session/close-apps', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  childSessionStartupItems: () => request('/api/child-session/startup-items'),
  connectChildSession: (payload = {}) => request('/api/child-session/connect', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  disconnectChildSession: (payload = {}) => request('/api/child-session/disconnect', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  setChildSessionPreview: (show = true) => request('/api/child-session/preview', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ show: Boolean(show) }) }),
  closeOtherChildSessions: () => request('/api/child-session/close-others', { method: 'POST' }),
  saveChildSessionConfig: (payload) => request('/api/child-session/config', { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  installChildSessionAutostart: () => request('/api/child-session/autostart/install', { method: 'POST' }),
  removeChildSessionAutostart: () => request('/api/child-session/autostart/remove', { method: 'POST' }),
  pingChildSession: () => request('/api/child-session/ping', { method: 'POST' }),

  // Quick Material Collections
  collectorContext: () => request('/api/collections/context'),
  saveCollectorContext: (payload) => request('/api/collections/context', { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  collections: (project = '', includeArchived = false) => {
    const q = new URLSearchParams();
    if (project) q.set('project', project);
    if (includeArchived) q.set('include_archived', '1');
    const qs = q.toString();
    return request(`/api/collections${qs ? `?${qs}` : ''}`);
  },
  collection: (id) => request(`/api/collections/${encodeURIComponent(id)}`),
  createCollection: (payload) => request('/api/collections', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  updateCollection: (id, payload) => request(`/api/collections/${encodeURIComponent(id)}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  deleteCollection: (id) => request(`/api/collections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearCollection: (id, payload = {}) => request(`/api/collections/${encodeURIComponent(id)}/clear`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  archiveCollection: (id, payload = {}) => request(`/api/collections/${encodeURIComponent(id)}/archive`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  quickCaptureToCollection: (id, payload = {}) => request(`/api/collections/${encodeURIComponent(id)}/quick-capture`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  addCollectionItem: (colId, payload) => request(`/api/collections/${encodeURIComponent(colId)}/items`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  updateCollectionItem: (colId, itemId, payload) => request(`/api/collections/${encodeURIComponent(colId)}/items/${encodeURIComponent(itemId)}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  deleteCollectionItem: (colId, itemId) => request(`/api/collections/${encodeURIComponent(colId)}/items/${encodeURIComponent(itemId)}`, { method: 'DELETE' }),
  promoteCollectionItem: (colId, itemId, payload = {}) => request(`/api/collections/${encodeURIComponent(colId)}/items/${encodeURIComponent(itemId)}/promote`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  pushCollection: (colId, payload = {}) => request(`/api/collections/${encodeURIComponent(colId)}/push`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),

  // Local Agent Bridge & Handoff Queue
  discoverAgents: (force = false) => request(`/api/agents/discover${force ? '?force=1' : ''}`),
  agentHandoffs: (params = {}) => {
    const q = new URLSearchParams();
    if (params.status) q.set('status', params.status);
    if (params.kind) q.set('kind', params.kind);
    if (params.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return request(`/api/agents/handoffs${qs ? `?${qs}` : ''}`);
  },
  agentHandoff: (id) => request(`/api/agents/handoffs/${encodeURIComponent(id)}`),
  createAgentHandoff: (payload) => request('/api/agents/handoffs', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload || {}) }),
  dispatchAgentHandoff: (id, payload = {}) => request(`/api/agents/handoffs/${encodeURIComponent(id)}/dispatch`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  completeAgentHandoff: (id, payload = {}) => request(`/api/agents/handoffs/${encodeURIComponent(id)}/complete`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  deleteAgentHandoff: (id) => request(`/api/agents/handoffs/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Config & AI
  config: () => request('/api/config'),
  saveConfig: (payload) => request('/api/config', { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(payload) }),
  testAI: (payload) => request('/api/ai/test', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) }),
  aiStatus: () => request('/api/ai/status'),
};

export async function streamAssistant(payload, onEvent, signal) {
  const res = await fetch('/api/ai/assistant', {
    method: 'POST',
    headers: authHeaders(jsonHeaders),
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok || !res.body) {
    let msg = '';
    try { msg = (await res.json()).detail; } catch { /* ignore */ }
    throw new Error(msg || `AI 请求失败 (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emit = (chunk) => {
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw) continue;
      try { onEvent(JSON.parse(raw)); } catch { /* ignore malformed */ }
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      emit(chunk);
    }
  }
  if (buffer.trim()) emit(buffer);
}

export function connectEvents(onEvent) {
  let ws = null;
  let stopped = false;
  let timer = null;

  const connect = () => {
    if (stopped) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tok = getAuthToken();
    const qs = tok ? `?token=${encodeURIComponent(tok)}` : '';
    const url = `${proto}//${window.location.host}/ws${qs}`;
    ws = new WebSocket(url);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg && msg.type === 'events' && Array.isArray(msg.events)) {
          for (const item of msg.events) {
            if (item) onEvent(item);
          }
        } else if (msg && msg.type === 'event' && msg.event) {
          onEvent(msg.event);
        } else if (msg && msg.type) {
          onEvent(msg);
        }
      } catch { /* ignore */ }
    };
    ws.onclose = () => {
      if (!stopped) {
        timer = setTimeout(connect, 1200);
      }
    };
    ws.onerror = () => {
      try { ws.close(); } catch { /* ignore */ }
    };
  };

  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  };
}
