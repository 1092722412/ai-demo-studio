(() => {
  'use strict';
  const pages = new Map();
  const navigation = new WeakMap();
  const pagination = new WeakMap();
  const titles = new Map();
  const groups = new Map();
  const topStyle = ['full-width-table', 'list-detail', 'card-list'].includes(document.body.dataset.demoStyle);
  let openTopGroup;
  let currentPage;

  function showPage(id) {
    if (!pages.has(id)) return;
    const changed = currentPage !== id;
    currentPage = id;
    for (const [key, panel] of pages) panel.hidden = key !== id;
    for (const [button, target] of titles) {
      if (target === id) {
        button.setAttribute('aria-current', 'page');
        groups.get(button)?.setOpen(true);
      } else button.removeAttribute('aria-current');
    }
    if (changed) document.dispatchEvent(new CustomEvent('studio:page-enter', { detail: id }));
  }

  function showLocation() {
    const target = document.getElementById(location.hash.slice(1))?.closest('[data-studio-panel]');
    showPage(target?.id || currentPage || pages.keys().next().value);
  }

  function initializeNavigation() {
    for (const panel of document.querySelectorAll('[data-studio-panel][id]')) pages.set(panel.id, panel);
    for (const group of document.querySelectorAll('[data-studio-nav-group]')) {
      const toggle = group.querySelector(':scope > button[type="button"][aria-expanded][aria-controls]');
      const list = toggle && document.getElementById(toggle.getAttribute('aria-controls'));
      if (list?.localName !== 'div' || list.parentElement !== group) continue;
      const inTopBar = topStyle && group.parentElement.matches('[data-demo-shell] > nav');
      const setOpen = (open) => {
        if (inTopBar) {
          if (open) {
            if (openTopGroup !== setOpen) openTopGroup?.(false);
            openTopGroup = setOpen;
          } else if (openTopGroup === setOpen) openTopGroup = undefined;
        }
        toggle.setAttribute('aria-expanded', String(open));
        list.hidden = !open;
      };
      for (const entry of list.querySelectorAll('button[data-studio-view]')) groups.set(entry, { toggle, list, setOpen });
      setOpen(false);
      toggle.addEventListener('click', () => setOpen(toggle.getAttribute('aria-expanded') !== 'true'));
    }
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
    if (!(table instanceof HTMLTableElement) || table.tBodies.length !== 1) {
      throw new TypeError('表格分页需要单个 tbody。');
    }
    const setRows = createPager(table, table.tBodies[0], pageSize, 'tr');
    return Object.freeze({ setRows });
  }

  function createCardPagination(container, { pageSize = 10 } = {}) {
    if (!(container instanceof HTMLElement) || !container.hasAttribute('data-studio-cards') || container.matches('table')) {
      throw new TypeError('卡片分页需要声明 data-studio-cards 的容器。');
    }
    const setItems = createPager(container, container, pageSize, 'article, li');
    return Object.freeze({ setItems });
  }

  function createPager(container, body, pageSize, itemSelector) {
    if (!container.id || document.getElementById(container.id) !== container || pagination.has(container)
      || !Number.isInteger(pageSize) || pageSize < 5 || pageSize > 50) {
      throw new TypeError('分页需要带唯一 ID 的容器，每页 5 至 50 条。');
    }
    const style = document.body.dataset.demoStyle;
    const footer = document.createElement('div');
    footer.className = 'studio-pagination';
    footer.setAttribute('role', 'group');
    footer.setAttribute('aria-label', '分页');
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    status.className = 'studio-page-status';
    const previous = document.createElement('button');
    const next = document.createElement('button');
    previous.type = next.type = 'button';
    previous.className = 'studio-page-prev';
    next.className = 'studio-page-next';
    const arrows = style === 'filter-panel' || style === 'compact-workbench';
    const cards = style === 'card-list' && body === container;
    previous.textContent = arrows ? '‹' : cards ? '← 上一组' : '上一页';
    next.textContent = arrows ? '›' : cards ? '下一组 →' : '下一页';
    if (arrows) {
      previous.setAttribute('aria-label', '上一页');
      next.setAttribute('aria-label', '下一页');
    }
    previous.setAttribute('aria-controls', container.id);
    next.setAttribute('aria-controls', container.id);
    if (style && style !== 'classic-ledger') footer.append(previous, status, next);
    else footer.append(status, previous, next);
    if (style === 'list-detail') container.before(footer);
    else container.after(footer);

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

    function setItems(value) {
      if (!Array.isArray(value) || value.some((row) => !(row instanceof HTMLElement) || !row.matches(itemSelector)
        || row.contains(container))
        || new Set(value).size !== value.length) {
        throw new TypeError('分页数据须为互不重复的记录节点。');
      }
      rows = [...value];
      page = 1;
      render();
    }

    previous.addEventListener('click', () => { page -= 1; render(); });
    next.addEventListener('click', () => { page += 1; render(); });
    pagination.set(container, { body, footer, status, previous, next, pageSize, setItems,
      read: () => ({ rows, page }) });
    render();
    return setItems;
  }

  Object.defineProperty(window, 'DemoUI', { value: Object.freeze({ pagination: createPagination, cardPagination: createCardPagination }) });
  initializeNavigation();
  // 仅校验实例挂载检查器。正式预览和交付页不加载检查代码。
  window.__studioRunGenerationCheck?.({ navigation, pagination, pages, groups, showPage, showLocation });
})();
