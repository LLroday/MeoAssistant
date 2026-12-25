import { useEffect, useRef, useState } from 'react';
import { createWriteQueue } from './writeQueue.mjs';

export function useWriteQueue(save, toast) {
  const [, redraw] = useState(0);
  const handlers = useRef({ save, toast });
  handlers.current = { save, toast };
  const mounted = useRef(true);
  const [queue] = useState(() => createWriteQueue(
    (id, value) => handlers.current.save(id, value),
    (_id, _state, error) => {
      if (error) handlers.current.toast?.(`保存失败：${error.message}`, 'error');
      if (mounted.current) redraw(value => value + 1);
    },
  ));
  useEffect(() => {
    mounted.current = true;
    const warn = event => {
      if (!['error', 'saving'].includes(queue.status())) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      mounted.current = false;
      void queue.flush();
    };
  }, [queue]);
  return queue;
}
