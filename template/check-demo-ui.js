(report, mockPages, verifyRequests) => {
  const routeKey = (method, path) => method.toUpperCase() + ' ' + path;
  let requests = new Set();
  if (mockPages && verifyRequests) {
    const paths = new Set(mockPages.flatMap(({ enter, actions }) => [...enter, ...actions.flatMap(({ routes }) => routes)].map(({ path }) => path)));
    const send = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const phase = requests;
      const method = options?.method ?? (input instanceof Request ? input.method : 'GET');
      const response = await send(input, options);
      if (response.ok && response.url) {
        const { pathname, origin } = new URL(response.url);
        if (origin === location.origin && paths.has(pathname)) phase.add(routeKey(method, pathname));
      }
      return response;
    };
  }
  window.__studioRunGenerationCheck = ({ navigation, pagination, pages, groups, showPage, showLocation }) => {
    delete window.__studioRunGenerationCheck;
    const issues = [];
    const selector = 'a[href], area[href], [data-studio-view], [role="tab"], nav button, [role="navigation"] button, nav [role="link"], [role="navigation"] [role="link"]';
    function issue(rule, element, reason, check) {
      const id = /^[A-Za-z][\w-]{0,59}$/.test(element.id) ? element.id : '';
      const panel = element.closest('[data-studio-panel]') ?? (rule === 'business-api' ? element.closest('main[id]') : null);
      const page = /^[A-Za-z][\w-]{0,59}$/.test(panel?.id ?? '') ? panel.id : '';
      const tag = element.localName;
      const peers = id || element === panel ? [] : [...(panel ?? document).getElementsByTagName(tag)];
      const target = id || (peers.length > 1 ? tag + '[' + (peers.indexOf(element) + 1) + ']' : tag);
      issues.push({ rule, page, element: target, reason, check });
    }

    function visible(element) {
      if (!element.getClientRects().length) return false;
      for (let current = element; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
      }
      return true;
    }

    async function checkBusinessApi() {
      if (!mockPages) return;
      const expected = pages.size ? [...pages.values()] : [document.querySelector('main')];
      const configured = new Set(mockPages.map(({ page }) => page));
      const runnable = [];
      for (const panel of expected) {
        if (!panel || !configured.has(panel.id)) issue('business-api', panel ?? document.body, '业务页面缺少接口声明或稳定 ID。');
      }
      for (const entry of mockPages) {
        const { page } = entry;
        const panel = document.getElementById(page);
        if (!expected.includes(panel)) {
          issue('business-api', panel ?? document.body, '接口声明的页面不存在：' + page + '。');
        } else if (panel) {
          runnable.push(entry);
        }
      }
      if (!verifyRequests) return;

      const initial = expected.find((panel) => panel && visible(panel));
      const ordered = runnable.sort((left, right) => Number(right.page === initial?.id) - Number(left.page === initial?.id));
      for (const { page, enter, actions } of ordered) {
        const panel = document.getElementById(page);
        if (panel !== initial) {
          requests = new Set();
          showPage(page);
        }
        const deadline = performance.now() + 2600;
        const entered = await checkRequests(enter, panel, '进入页面', deadline);
        const checked = new Set(entered);
        let hasNewActionPath = false;
        for (const { button, routes, inputValues } of actions) {
          requests = new Set();
          if (!fillActionInputs(panel, button, inputValues)) continue;
          const action = document.getElementById(button);
          if (!action?.matches('button, input[type="submit"], input[type="button"]') || !panel.contains(action)) {
            issue('business-api', panel, '主要按钮须用稳定 ID 声明并位于业务页面内：' + button + '。');
            continue;
          }
          if (!visible(action) || action.matches(':disabled') || action.closest('[inert], [aria-disabled="true"]')) {
            issue('business-api', panel, '主要按钮「' + button + '」须在校验时可见并可操作。');
            continue;
          }
          requests = new Set();
          action.click();
          const triggered = await checkRequests(routes, panel, '主要按钮「' + button + '」', deadline);
          for (const path of triggered) {
            if (!entered.has(path)) hasNewActionPath = true;
            checked.add(path);
          }
        }
        if (checked.size < 15 || !hasNewActionPath) {
          issue('business-api', panel, '进页与主要操作实际通过 ' + checked.size + ' 条不同业务路径，须至少 15 条，且操作阶段至少新增一条。', 'runtime-route-count');
        }
      }
    }

    function fillActionInputs(panel, button, inputValues = {}) {
      for (const [id, value] of Object.entries(inputValues)) {
        const field = document.getElementById(id);
        const checkable = field?.matches('input[type="checkbox"], input[type="radio"]');
        const allowed = checkable ? typeof value === 'boolean' : typeof value === 'string' && field?.matches(
          'input:not([type="hidden"], [type="file"], [type="submit"], [type="reset"], [type="button"], [type="image"]), textarea, select');
        if (!allowed || !panel.contains(field) || !visible(field) || field.matches(':disabled, [readonly]') || field.closest('[inert]')) {
          issue('business-api', panel, '主要按钮「' + button + '」的校验输入不可用：' + id + '。');
          return false;
        }
        if (checkable) field.checked = value;
        else field.value = value;
        if ((checkable ? field.checked : field.value) !== value) {
          issue('business-api', panel, '主要按钮「' + button + '」的校验输入无效：' + id + '。');
          return false;
        }
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    }

    async function checkRequests(routes, panel, phase, pageDeadline) {
      const deadline = Math.min(pageDeadline, performance.now() + 650);
      const expected = new Set(routes.map(({ path }) => path));
      const observed = new Set();
      while (true) {
        for (const { method, path } of routes) if (requests.has(routeKey(method, path))) observed.add(path);
        if (observed.size === expected.size || performance.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const missing = [...expected].filter((path) => !observed.has(path));
      if (missing.length) {
        issue('business-api', panel, phase + '未成功发出声明的请求：' + missing.join('、') + '。', 'runtime-requests:' + phase);
      }
      return observed;
    }

    function checkNavigation(entry) {
      if (entry.matches('a[href], area[href]')) {
        let address;
        try { address = new URL(entry.getAttribute('href'), location.href); } catch {}
        const external = address && (['mailto:', 'tel:'].includes(address.protocol) ||
          (['http:', 'https:'].includes(address.protocol) && address.origin !== location.origin));
        if (entry.hasAttribute('download') || external) return;
        issue('navigation', entry, '站内链接会在悬停时显示地址。请接入固定的站内切换按钮。');
        return;
      }
      // 展开菜单的按钮只负责展开或收起，不负责切换页面。
      if (!entry.hasAttribute('data-studio-view') && entry.matches('button[aria-expanded]')) return;
      const target = pages.get(navigation.get(entry));
      if (!target || entry.disabled || entry.tabIndex < 0 || entry.closest('[inert]')) {
        issue('navigation', entry, '视图入口需要可键盘触发并关联实际存在的固定导航面板。');
        return;
      }
      entry.click();
      if (entry.getAttribute('aria-current') !== 'page' || !visible(target) ||
        [...pages.values()].some((panel) => panel !== target && visible(panel))) {
        issue('navigation', entry, '点击后应显示目标面板并隐藏其他视图。');
      }
    }

    function checkPresetShell() {
      const style = document.body.dataset.demoStyle;
      if (!style) return;
      const shells = document.body.querySelectorAll('[data-demo-shell]');
      const shell = shells[0];
      const main = shell?.querySelector(':scope > main');
      const nav = shell?.querySelector(':scope > nav');
      if (shells.length !== 1 || !main || getComputedStyle(shell).display !== 'grid') {
        issue('navigation', document.body, '预设风格需要一个 data-demo-shell 外壳和直属 main 内容区。');
        return;
      }
      if ([...pages.values()].some((panel) => !main.contains(panel)) || (pages.size > 1 && !nav)) {
        issue('navigation', main, '主业务面板应在外壳的 main 内，多页面系统需要直属 nav。');
        return;
      }
      if (!nav) return;
      const side = ['classic-ledger', 'compact-workbench', 'filter-panel'].includes(style);
      const menu = nav.getBoundingClientRect();
      const content = main.getBoundingClientRect();
      if (!visible(nav) || (side ? menu.right > content.left + 1 : menu.bottom > content.top + 1)) {
        issue('navigation', nav, '导航位置应符合已选页面风格，请使用固定外壳布局。');
      }
    }

    function checkMenuTree() {
      if (pages.size < 2) return;
      const nav = document.querySelector('[data-demo-shell] > nav') ??
        document.querySelector('nav:has([data-studio-view]), [role="navigation"]:has([data-studio-view])');
      const entries = [...(nav?.querySelectorAll('[data-studio-view]') ?? [])];
      if (!nav || entries.some((entry) => groups.get(entry)?.toggle.parentElement.parentElement !== nav) ||
        [...pages.keys()].some((page) => !entries.some((entry) => navigation.get(entry) === page))) {
        issue('navigation', nav ?? document.body, '多页面系统须在导航内按业务模块分组，每个页面都应有二级菜单入口。');
        return;
      }
      const top = ['full-width-table', 'list-detail', 'card-list'].includes(document.body.dataset.demoStyle);
      const main = top && nav.parentElement.querySelector(':scope > main');
      for (const entry of entries) {
        const { toggle, list } = groups.get(entry);
        const page = navigation.get(entry);
        if (!page || toggle.disabled || toggle.tabIndex < 0 || !visible(toggle) || toggle.closest('[inert]') ||
          !(toggle.getAttribute('aria-label') || toggle.textContent.trim()) ||
          entry.closest('[data-studio-nav-group]') !== toggle.parentElement) {
          issue('navigation', entry, '一级菜单须有可聚焦的展开按钮，二级菜单须关联实际页面。');
          continue;
        }
        if (toggle.getAttribute('aria-expanded') === 'true') toggle.click();
        const collapsed = toggle.getAttribute('aria-expanded') === 'false' && !visible(list);
        toggle.click();
        const expanded = toggle.getAttribute('aria-expanded') === 'true' && visible(entry);
        if (expanded && main) {
          const header = nav.getBoundingClientRect();
          const submenu = list.getBoundingClientRect();
          const content = main.getBoundingClientRect();
          const open = nav.querySelectorAll('[data-studio-nav-group] > button[aria-expanded="true"]');
          if (submenu.top < header.bottom - 1 || Math.abs(content.top - header.bottom) > 1 || submenu.right > content.left + 1 || open.length !== 1) {
            issue('navigation', entry, '顶部一级菜单下方应左侧显示当前分组的二级菜单，右侧显示业务内容。');
          }
        }
        toggle.click();
        location.hash = page;
        showLocation();
        if (!collapsed || !expanded || toggle.getAttribute('aria-expanded') !== 'true' ||
          !visible(entry) || !visible(pages.get(page)) || entry.getAttribute('aria-current') !== 'page') {
          issue('navigation', entry, '一级菜单须可展开和收起，直接打开二级页面时须自动展开并标记当前页。');
        }
      }
    }

    const filterControl = 'input:not([type="hidden"], [type="checkbox"], [type="radio"], [type="submit"], [type="reset"], [type="button"]), select, textarea';
    const filterAction = (entry) => /^(查询|搜索|筛选)(?:\s*[（(].*[）)])?$/.test((entry.getAttribute('aria-label') ||
      entry.textContent.trim() || entry.value || '').trim());

    function layoutTop(element) {
      let top = 0;
      for (let current = element; current; current = current.offsetParent) top += current.offsetTop;
      return top;
    }

    function checkFilters(area) {
      if (!visible(area)) return;
      const controls = [...area.querySelectorAll(filterControl)].filter(visible);
      const actions = [...area.querySelectorAll('button, input[type="submit"], input[type="reset"]')].filter(visible);
      const fields = [...area.querySelectorAll(':scope > [data-demo-filter-field]')];
      if (!controls.length || controls.some((entry) => !fields.includes(entry.closest('[data-demo-filter-field]'))) ||
          fields.filter(visible).some((field) => controls.filter((entry) => field.contains(entry)).length !== 1) ||
          actions.some((entry) => entry.localName !== 'button' ||
            !entry.parentElement.matches('[data-demo-filter-actions]') || entry.parentElement.parentElement !== area)) {
        issue('filters', area, '筛选区的每个字段须单独成组，查询和重置按钮须放在操作组内。');
        return;
      }
      const bounds = area.getBoundingClientRect();
      const panel = area.closest('[data-studio-panel]') ?? document.querySelector('main');
      const right = Math.min(document.documentElement.clientWidth, panel?.getBoundingClientRect().right ?? Infinity);
      const boxes = [...controls, ...actions].map((entry) => ({
        rect: entry.getBoundingClientRect(), top: layoutTop(entry), height: entry.offsetHeight,
        field: controls.includes(entry),
      }));
      if (bounds.right > right + 2 || area.scrollWidth > area.clientWidth + 2 ||
          boxes.some(({ rect }) => rect.left < bounds.left - 2 || rect.right > bounds.right + 2)) {
        issue('filters', area, '筛选字段应随可用宽度成组换行，查询区不可横向溢出。');
        return;
      }
      const misaligned = boxes.some(({ rect, top, height, field }, index) => boxes.slice(index + 1).some((other) => {
        const sameRow = Math.min(top + height, other.top + other.height) > Math.max(top, other.top) + 2;
        return sameRow && (Math.abs(rect.bottom - other.rect.bottom) > 2 || Math.abs(rect.height - other.rect.height) > 2 ||
          (field && other.field && Math.abs(rect.width - other.rect.width) > 2));
      }));
      if (misaligned || boxes.some(({ rect }) => rect.top < bounds.top - 2 || rect.bottom > bounds.bottom + 2)) {
        issue('filters', area, '同一行的筛选字段应等宽，输入控件和操作按钮应等高并底部对齐。');
      }
    }

    function checkPageFilters(root) {
      const select = (selector) => [...root.querySelectorAll(selector)]
        .filter((element) => (element.closest('[data-studio-panel]') ?? document) === root);
      for (const area of select('[data-demo-filters]')) checkFilters(area);
      const unmarked = new Set();
      for (const input of select('input[type="search"]')) {
        if (visible(input) && !input.closest('[data-demo-filters]')) unmarked.add(input.closest('form') ?? input);
      }
      for (const action of select('button, input[type="submit"]')) {
        if (action.closest('[data-demo-filters]') || !visible(action) || !filterAction(action)) continue;
        const containsFields = (container) => container && [...container.querySelectorAll(filterControl)]
          .some((entry) => visible(entry) && !entry.closest('[data-demo-filters]'));
        const area = [action.closest('form'), action.parentElement, action.parentElement?.parentElement].find(containsFields);
        if (area) unmarked.add(area);
      }
      for (const element of unmarked) issue('filters', element, '搜索或查询表单须使用工作台筛选区组件。');
    }

    function checkPagination(table) {
      const pager = pagination.get(table);
      const cards = table.hasAttribute('data-studio-cards');
      if (!pager) {
        const rows = table instanceof HTMLTableElement ? [...table.tBodies].flatMap((body) => [...body.rows]) : [];
        if (table.dataset.studioStaticTable === 'detail' && rows.length &&
          rows.every((row) => row.firstElementChild?.matches('th[scope="row"]'))) return;
        issue('pagination', table, cards ? '卡片列表缺少工作台分页组件。' : '业务表格缺少工作台分页组件。固定字段详情允许用 detail 标记和行标题。');
        return;
      }
      const { body, footer, status, previous, next, pageSize, setItems, read } = pager;
      const original = read().rows;
      const matches = (rows) => body.children.length === rows.length && rows.every((row, i) => body.children[i] === row);
      if (!table.contains(body) || !footer.isConnected ||
        (visible(table) && ![status, previous, next].every(visible))) {
        issue('pagination', table, '分页栏和页码、翻页按钮应随表格可见。');
        return;
      }
      if (!matches(original.slice((read().page - 1) * pageSize, read().page * pageSize))) {
        issue('pagination', table, cards ? '请把记录交给 setItems，由分页组件更新卡片。' : '表体由分页组件更新。请把记录交给 setRows，不要另外写入 tbody。');
        return;
      }
      const sample = Array.from({ length: pageSize + 1 }, (_, i) => {
        const row = document.createElement(cards ? 'article' : 'tr');
        (cards ? row : row.insertCell()).textContent = '合成记录 ' + (i + 1);
        return row;
      });
      try {
        setItems([]);
        if (!matches([]) || !previous.disabled || !next.disabled || !status.textContent.includes('共 0 条')) {
          issue('pagination', table, '空结果应显示总数，并禁用两个翻页按钮。');
          return;
        }
        setItems(sample);
        if (!matches(sample.slice(0, pageSize)) || !previous.disabled || next.disabled) {
          issue('pagination', table, '第一页未按每页条数展示，或翻页按钮状态错误。');
          return;
        }
        next.click();
        if (!matches(sample.slice(pageSize)) || previous.disabled || !next.disabled) {
          issue('pagination', table, '点击下一页后应显示下一页的数据并更新按钮状态。');
          return;
        }
        previous.click();
        if (!matches(sample.slice(0, pageSize)) || !previous.disabled) {
          issue('pagination', table, '点击上一页后应返回第一页。');
          return;
        }
        next.click();
        setItems(sample.slice(0, 1));
        if (!matches(sample.slice(0, 1)) || !previous.disabled || !next.disabled || !status.textContent.includes('第 1 / 1 页')) {
          issue('pagination', table, '更新筛选数据后应回到第一页，并在只有一页时保留分页栏。');
        }
      } finally {
        setItems(original);
      }
    }

    document.addEventListener('DOMContentLoaded', () => {
      setTimeout(async () => {
        try {
          const initialHash = location.hash;
          checkPresetShell();
          await checkBusinessApi();
          checkMenuTree();
          for (const entry of document.querySelectorAll(selector)) {
            const panel = entry.closest('[data-studio-panel]');
            if (panel && pages.has(panel.id)) showPage(panel.id);
            checkNavigation(entry);
          }
          for (const table of document.querySelectorAll('table, [role="table"], [role="grid"], [role="treegrid"], [data-studio-cards]')) {
            const panel = table.closest('[data-studio-panel]');
            if (panel && pages.has(panel.id)) showPage(panel.id);
            checkPagination(table);
          }
          for (const panel of pages.values()) {
            showPage(panel.id);
            checkPageFilters(panel);
          }
          checkPageFilters(document);
          if (location.hash !== initialHash) location.hash = initialHash;
          report(issues, Boolean(document.querySelector('[data-demo-filters]')));
        } catch {
          report([...issues, { rule: 'navigation', page: '', element: '页面', reason: '检查时页面交互未能完成，请检查组件初始化。' }]);
        }
      }, 300);
    }, { once: true });
  };
}
