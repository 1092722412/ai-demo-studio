import { useEffect, useRef } from 'react';
import type { TaskEvent } from './api';

const terminalTypes = new Set(['task.succeeded', 'task.failed', 'task.cancelled', 'task.interrupted']);
export type StreamStatus = 'connected' | 'retrying' | 'unavailable';

export function useTaskEvents(taskId: string | null, onEvent: (event: TaskEvent) => void,
  projectId?: string, onStatus?: (state: StreamStatus) => void) {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    if (!taskId) return;
    const activeTaskId = taskId;
    const controller = new AbortController();
    let lastSeq = 0;

    async function connect() {
      while (!controller.signal.aborted) {
        let terminal = false;
        try {
          const query = new URLSearchParams({ afterSeq: String(lastSeq) });
          if (projectId) query.set('projectId', projectId);
          const response = await fetch(`/api/v1/tasks/${encodeURIComponent(activeTaskId)}/${projectId ? 'trace' : 'events'}?${query}`, {
            headers: { Accept: 'text/event-stream' },
            signal: controller.signal,
          });
          if (projectId && response.status >= 400 && response.status < 500) {
            onStatusRef.current?.('unavailable');
            break;
          }
          if (!response.ok || !response.body) throw new Error(`SSE ${response.status}`);
          onStatusRef.current?.('connected');
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!controller.signal.aborted && !terminal) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf('\n\n');
            while (boundary >= 0 && !terminal) {
              const frame = buffer.slice(0, boundary).replace(/\r/g, '');
              buffer = buffer.slice(boundary + 2);
              const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
              if (data) {
                try {
                  const event = JSON.parse(data) as TaskEvent;
                  if (Number.isInteger(event.seq) && event.seq > lastSeq) {
                    lastSeq = event.seq;
                    onEventRef.current(event);
                    if (terminalTypes.has(event.type)) terminal = true;
                  }
                } catch {
                  // 丢弃不完整或无法识别的事件，下一序号仍按服务端游标补读。
                }
              }
              boundary = buffer.indexOf('\n\n');
            }
          }
          if (terminal) void reader.cancel().catch(() => {});
        } catch {
          if (controller.signal.aborted) break;
        }
        if (terminal || controller.signal.aborted) break;
        onStatusRef.current?.('retrying');
        await new Promise((resolve) => window.setTimeout(resolve, 750));
      }
    }

    void connect();
    return () => controller.abort();
  }, [taskId, projectId]);
}
