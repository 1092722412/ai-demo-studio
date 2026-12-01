(report) => {
  window.__studioRunGenerationCheck = ({ navigation, pagination, pages, showPage }) => {
    delete window.__studioRunGenerationCheck;
    const issues = [];
    const selector = 'a[href], area[href], [data-studio-view], [role="tab"], nav button, [role="navigation"] button, nav [role="link"], [role="navigation"] [role="link"]';
    function issue(rule, element, reason) {
      const id = /^[A-Za-z][\w-]{0,59}$/.test(element.id) ? element.id : '';
      const panel = element.closest('[data-studio-panel]');
      const page = /^[A-Za-z][\w-]{0,59}$/.test(panel?.id ?? '') ? panel.id : '';
      if (issues.length < 20) issues.push({ rule, page, element: id || element.localName, reason });
    }

    function visible(element) {
      if (!element.getClientRects().length) return false;
      for (let current = element; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
      }
      return true;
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
      setTimeout(() => {
        try {
          const initialHash = location.hash;
          checkPresetShell();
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
          if (location.hash !== initialHash) location.hash = initialHash;
          report(issues);
        } catch {
          report([{ rule: 'navigation', page: '', element: '页面', reason: '检查时页面交互未能完成，请检查组件初始化。' }]);
        }
      }, 300);
    }, { once: true });
  };
}
