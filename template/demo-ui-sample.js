(() => {
  const byId = (id) => document.getElementById('preview-' + id);
  const records = byId('records');
  const cards = records.hasAttribute('data-studio-cards');
  const pager = cards ? DemoUI.cardPagination(records, { pageSize: 5 }) : DemoUI.pagination(records, { pageSize: 5 });
  const names = ['核心交换机', '边缘网关', '环境传感器', '备份服务器', '机房防火墙', '无线接入点'];
  const states = ['正常', '待巡检', '停用'];
  const items = Array.from({ length: 12 }, (_, index) => ({
    id: `EQ-${String(index + 1).padStart(3, '0')}`, name: names[index % names.length],
    status: states[index % states.length], area: index < 6 ? '一号机房' : '二号机房',
  }));
  const dialog = byId('dialog');
  const nameField = byId('new-name');
  let selected;

  window.addEventListener('message', (event) => {
    if (event.source === parent && event.data?.type === 'demo-ui-palette' && typeof event.data.css === 'string') {
      byId('palette').textContent = event.data.css;
    }
  });

  function showDetails(item) {
    selected = item;
    const detail = byId('details');
    if (!item) detail.textContent = '当前筛选无设备。';
    else {
      const fields = document.createElement('dl');
      for (const [label, value] of [['设备编号', item.id], ['设备名称', item.name], ['部署位置', item.area], ['运行状态', item.status]]) {
        const row = document.createElement('div');
        const term = document.createElement('dt');
        const description = document.createElement('dd');
        term.textContent = label;
        description.textContent = value;
        row.append(term, description);
        fields.append(row);
      }
      detail.replaceChildren(fields);
    }
    for (const button of records.querySelectorAll('[data-demo-record]')) {
      button.setAttribute('aria-pressed', String(item?.id === button.dataset.recordId));
    }
  }

  function renderRecord(item) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.demoRecord = '';
    button.dataset.recordId = item.id;
    button.setAttribute('aria-pressed', String(item === selected));
    button.textContent = item.name;
    button.addEventListener('click', () => showDetails(item));
    const node = document.createElement(cards ? 'article' : 'tr');
    const status = document.createElement('span');
    status.dataset.demoState = ['success', 'warning', 'danger'][states.indexOf(item.status)];
    status.textContent = item.status;
    if (cards) node.append(button, document.createElement('br'), `${item.id} · ${item.area} · `, status);
    else {
      node.insertCell().textContent = item.id;
      node.insertCell().append(button);
      node.insertCell().append(status);
    }
    return node;
  }

  function update() {
    const text = byId('filter').value.trim().toLowerCase();
    const state = byId('status').value;
    const list = items.filter((item) => (!state || item.status === state) && `${item.id} ${item.name}`.toLowerCase().includes(text));
    selected = list.includes(selected) ? selected : list[0];
    if (cards) pager.setItems(list.map(renderRecord));
    else pager.setRows(list.map(renderRecord));
    showDetails(selected);
    byId('total').textContent = `当前共 ${items.length} 台设备。`;
  }

  byId('filter').addEventListener('input', update);
  byId('status').addEventListener('change', update);
  byId('add').addEventListener('click', () => { nameField.value = ''; dialog.showModal(); });
  byId('cancel').addEventListener('click', () => dialog.close());
  byId('create').addEventListener('click', () => {
    const name = nameField.value.trim();
    if (!name || !nameField.reportValidity()) { nameField.focus(); return; }
    const nextId = `EQ-${String(items.length + 1).padStart(3, '0')}`;
    selected = { id: nextId, name, status: '正常', area: '一号机房' };
    items.unshift(selected);
    byId('filter').value = '';
    byId('status').value = '';
    update();
    dialog.close();
  });
  update();
})();
