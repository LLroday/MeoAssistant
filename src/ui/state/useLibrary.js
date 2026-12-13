import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

const STORAGE_KEY = 'meo_selected_project';

export function useLibrary({ toast }) {
  const [projects, setProjects] = useState([]);
  const [flows, setFlows] = useState([]);
  const [selectedProjectId, setSelectedProjectIdState] = useState(
    () => localStorage.getItem(STORAGE_KEY) || '',
  );
  const [loading, setLoading] = useState(false);

  const setSelectedProjectId = useCallback((id) => {
    setSelectedProjectIdState(id);
    try { localStorage.setItem(STORAGE_KEY, id || ''); } catch { /* ignore */ }
  }, []);

  const refreshLibrary = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.library();
      const projs = res.projects || [];
      const fls = res.flows || [];
      setProjects(projs);
      setFlows(fls);
      setSelectedProjectIdState((prev) => {
        if (prev && projs.some((p) => p.id === prev)) return prev;
        const firstNonBuiltin = projs.find((p) => p.id !== 'global' && p.id !== 'tools');
        const next = firstNonBuiltin?.id || projs[0]?.id || 'global';
        try { localStorage.setItem(STORAGE_KEY, next); } catch { /* ignore */ }
        return next;
      });
      return res;
    } catch (e) {
      toast?.(`加载任务库失败：${e.message}`, 'error');
      return null;
    } finally {
      setLoading(false);
    }
  }, [toast]);

  const createProject = useCallback(async (payload) => {
    const res = await api.createProject(payload);
    await refreshLibrary();
    if (res.project?.id) setSelectedProjectId(res.project.id);
    toast?.(`已创建项目「${res.project?.name || ''}」`, 'success');
    return res.project;
  }, [refreshLibrary, setSelectedProjectId, toast]);

  const updateProject = useCallback(async (id, payload) => {
    const res = await api.updateProject(id, payload);
    await refreshLibrary();
    toast?.(`已更新项目「${res.project?.name || ''}」`, 'success');
    return res.project;
  }, [refreshLibrary, toast]);

  const deleteProject = useCallback(async (id, moveTo = 'global') => {
    await api.deleteProject(id, moveTo);
    if (selectedProjectId === id) setSelectedProjectId(moveTo);
    await refreshLibrary();
    toast?.('已删除项目并转移其下任务流', 'info');
  }, [refreshLibrary, selectedProjectId, setSelectedProjectId, toast]);

  const moveFlow = useCallback(async (flowId, patch) => {
    const res = await api.updateFlowMeta(flowId, patch);
    await refreshLibrary();
    return res.flow;
  }, [refreshLibrary]);

  useEffect(() => {
    refreshLibrary();
  }, [refreshLibrary]);

  return {
    projects,
    flows,
    selectedProjectId,
    setSelectedProjectId,
    loading,
    refreshLibrary,
    createProject,
    updateProject,
    deleteProject,
    moveFlow,
  };
}
