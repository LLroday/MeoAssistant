'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Both schedulers mutate in-memory state synchronously. Remember only the last
// committed document, so failed writes cannot enable, remove or consume work.
function createSchedulePersistence({ file, label, snapshot, restore, broadcast, loadError }) {
  let committed = JSON.stringify(snapshot());
  let error = loadError || '';
  function report(message) {
    error = message;
    broadcast?.({ type: 'notify', title: label + '存储异常，已暂停自动调度', level: 'error', message });
  }
  if (error) report(error);

  function save() {
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      if (loadError) throw new Error(loadError);
      const next = JSON.stringify(snapshot(), null, 2);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, next, { encoding: 'utf8', flag: 'wx', flush: true });
      fs.renameSync(tmp, file);
      committed = next;
      error = '';
    } catch (cause) {
      try { fs.unlinkSync(tmp); } catch { /* Only our unique temporary file. */ }
      restore(JSON.parse(committed));
      report(label + '保存失败，' + cause.message);
      throw new Error(error, { cause });
    }
  }
  function adopt(document) {
    if (error) throw new Error(error);
    restore(document);
    committed = JSON.stringify(snapshot());
  }
  return { save, adopt, get error() { return error; } };
}

module.exports = { createSchedulePersistence };
