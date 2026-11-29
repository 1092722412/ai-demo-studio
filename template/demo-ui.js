(() => {
  'use strict';
  const pages = new Map();
  const navigation = new WeakMap();
  const pagination = new WeakMap();
  const titles = new Map();
  let currentPage;

  function showPage(id) {
    if (!pages.has(id)) return;
    currentPage = id;
    for (const [key, panel] of pages) panel.hidden = key !== id;
    for (const [button, target] of titles) {
      if (target === id) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  }

  function showLocation() {
    const target = document.getElementById(location.hash.slice(1))?.closest('[data-studio-panel]');
    showPage(target?.id || currentPage || pages.keys().next().value);
  }

  function initializeNavigation() {
    for (const panel of document.querySelectorAll('[data-studio-panel][id]')) pages.set(panel.id, panel);
    for (const button of document.querySelectorAll('button[type="button"][data-studio-view]')) {
      const target = button.dataset.studioView;
      if (!pages.has(target)) continue;
      navigation.set(button, target);
      titles.set(button, target);
      button.classList.add('studio-view-button');
      button.addEventListener('click', () => {
        showPage(target);
        if (location.hash !== '#' + target) location.hash = target;
      });
    }
    showLocation();
    window.addEventListener('hashchange', showLocation);
  }

  function createPagination(table, { pageSize = 10 } = {}) {
    if (!(table instanceof HTMLTableElement) || !table.id || table.tBodies.length !== 1 || pagination.has(table)
      || !Number.isInteger(pageSize) || pageSize < 5 || pageSize > 50) {
      throw new TypeError('分页需要带唯一 ID、单个 tbody 的表格，每页 5 至 50 条。');
    }
    const body = table.tBodies[0];
    const footer = document.createElement('div');
    footer.className = 'studio-pagination';
    footer.setAttribute('role', 'group');
    footer.setAttribute('aria-label', '分页');
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const previous = document.createElement('button');
    const next = document.createElement('button');
    previous.type = next.type = 'button';
    previous.textContent = '上一页';
    next.textContent = '下一页';
    previous.setAttribute('aria-controls', table.id);
    next.setAttribute('aria-controls', table.id);
    footer.append(status, previous, next);
    table.after(footer);

    let rows = [];
    let page = 1;

    function render() {
      const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
      const start = (page - 1) * pageSize;
      body.replaceChildren(...rows.slice(start, start + pageSize));
      status.textContent = `共 ${rows.length} 条 · 第 ${page} / ${pageCount} 页`;
      previous.disabled = page === 1;
      next.disabled = page === pageCount;
    }

    function setRows(value) {
      if (!Array.isArray(value) || value.some((row) => !(row instanceof HTMLTableRowElement))
        || new Set(value).size !== value.length) {
        throw new TypeError('分页数据须为互不重复的表格行。');
      }
      rows = [...value];
      page = 1;
      render();
    }

    previous.addEventListener('click', () => { page -= 1; render(); });
    next.addEventListener('click', () => { page += 1; render(); });
    pagination.set(table, { body, footer, status, previous, next, pageSize, setRows,
      read: () => ({ rows, page }) });
    render();
    return Object.freeze({ setRows });
  }

  Object.defineProperty(window, 'DemoUI', { value: Object.freeze({ pagination: createPagination }) });
  initializeNavigation();
  // 仅校验实例挂载检查器。正式预览和交付页不加载检查代码。
  window.__studioRunGenerationCheck?.({ navigation, pagination, pages, showPage });
})();
