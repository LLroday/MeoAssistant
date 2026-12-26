// Debounce independent documents separately. Writes to one document are
// serialized, and a failed payload remains available for a deliberate retry.
export function createWriteQueue(save, notify = () => {}, delay = 350) {
  const entries = new Map();
  let serial = 0;

  function schedule(id, value) {
    if (!id) throw new Error('缺少写入目标');
    const entry = entries.get(id) || {};
    entries.set(id, entry);
    entry.version = ++serial;
    entry.value = value;
    entry.status = 'saving';
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { void commit(id); }, delay);
    notify(id, entry.status);
  }

  function commit(id) {
    const entry = entries.get(id);
    if (!entry || entry.status === 'saved') return Promise.resolve(true);
    clearTimeout(entry.timer);
    if (entry.job) return entry.job;
    entry.job = Promise.resolve().then(async () => {
      entry.status = 'saving';
      notify(id, entry.status);
      for (;;) {
        const version = entry.version;
        clearTimeout(entry.timer);
        try {
          const result = await save(id, entry.value);
          if (result === false || result?.ok === false) throw new Error(result?.error || '写入未确认');
        } catch (error) {
          if (version !== entry.version) continue;
          entry.status = 'error';
          notify(id, entry.status, error);
          return false;
        }
        if (version !== entry.version) continue;
        entry.status = 'saved';
        delete entry.value;
        notify(id, entry.status);
        return true;
      }
    }).finally(() => { entry.job = null; });
    return entry.job;
  }

  async function flush(ids) {
    const selected = ids ? new Set(ids) : null;
    for (;;) {
      const pending = [...entries.keys()].filter(id =>
        (!selected || selected.has(id)) && entries.get(id).status !== 'saved');
      if (!pending.length) return true;
      if (!(await Promise.all(pending.map(commit))).every(Boolean)) return false;
    }
  }

  function status(ids = entries.keys()) {
    const states = [...ids].map(id => entries.get(id)?.status);
    return ['error', 'saving', 'saved'].find(s => states.includes(s)) || '';
  }
  return { schedule, flush, status, value: id => entries.get(id)?.value };
}
