(() => {
  'use strict';
  const token = new URLSearchParams(location.search).get('__studio_record');
  if (!token || window !== parent) return;
  sessionStorage.setItem('studio-recording-browser', token);
  const address = new URL(location.href);
  address.searchParams.delete('__studio_record');
  history.replaceState(null, '', address.pathname + address.search + address.hash);
  const frame = document.querySelector('iframe[data-studio-recording]');
  const controller = new AbortController();
  addEventListener('pagehide', () => controller.abort(), { once: true });

  function fromFrame(locator) {
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const finish = (value) => {
        clearTimeout(timer);
        port1.close();
        resolve(value);
      };
      const client = frame.contentWindow;
      const timer = setTimeout(() => finish(null), 220);
      if (!client) { finish(null); return; }
      port1.onmessage = ({ data }) => {
        if (data?.box) {
          const rect = frame.getBoundingClientRect();
          const { x, y, width, height } = data.box;
          const point = { x: x + rect.left, y: y + rect.top };
          data.box = { ...point, width, height };
          data.state.hit &&= x >= 0 && y >= 0 && x + width <= rect.width &&
            y + height <= rect.height && document.elementFromPoint(point.x + width / 2, point.y + height / 2) === frame;
        }
        finish(data);
      };
      // 业务 iframe 是不透明来源。专用端口只发送当前查询，任务密钥仅保留在顶层。
      client.postMessage({ type: 'studio-recording-read', locator }, '*', [port2]);
    });
  }

  async function observe(command) {
    const locator = command.op === 'read' ? command.locator : null;
    const data = frame ? await fromFrame(locator) : window.studioReadRecordingDocument?.(locator);
    if (!data) return null;
    return { ...data, document: performance.timeOrigin, viewport: [innerWidth, innerHeight], title: document.title,
      focused: document.hasFocus() && document.visibilityState === 'visible' };
  }

  async function watch() {
    let message = {};
    while (!controller.signal.aborted) {
      try {
        const response = await fetch('/__studio_record/browser', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Studio-Observer': token },
          body: JSON.stringify(message),
          signal: controller.signal,
        });
        if (response.status === 403) return;
        if (!response.ok) throw new Error();
        const command = await response.json();
        message = command ? { id: command.id, result: await observe(command) } : {};
      } catch {
        message = {};
        if (!controller.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
  }
  void watch();
})();
