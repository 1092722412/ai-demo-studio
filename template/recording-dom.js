(() => {
  'use strict';
  const normalize = (text) => String(text ?? '').replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
  const nameFromContent = new Set(['button', 'cell', 'checkbox', 'columnheader', 'gridcell', 'heading', 'link',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'row', 'rowheader', 'switch', 'tab', 'tooltip', 'treeitem']);
  const htmlRoles = {
    ARTICLE: 'article', ASIDE: 'complementary', BLOCKQUOTE: 'blockquote', BUTTON: 'button', CAPTION: 'caption',
    DD: 'definition', DETAILS: 'group', DFN: 'term', DIALOG: 'dialog', DT: 'term', FIELDSET: 'group',
    FIGURE: 'figure', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    HR: 'separator', LI: 'listitem', MAIN: 'main', MATH: 'math', MENU: 'list', METER: 'meter', NAV: 'navigation',
    OL: 'list', OPTGROUP: 'group', OPTION: 'option', OUTPUT: 'status', P: 'paragraph', PROGRESS: 'progressbar',
    SUMMARY: 'button', TABLE: 'table', TBODY: 'rowgroup', TD: 'cell', TEXTAREA: 'textbox', TFOOT: 'rowgroup',
    THEAD: 'rowgroup', TR: 'row', UL: 'list',
  };
  const inputRoles = {
    button: 'button', image: 'button', reset: 'button', submit: 'button', checkbox: 'checkbox', radio: 'radio',
    range: 'slider', number: 'spinbutton', search: 'searchbox', email: 'textbox', tel: 'textbox',
    text: 'textbox', url: 'textbox',
  };

  function roleOf(element) {
    const explicit = normalize(element.getAttribute('role')).split(' ')[0];
    if (explicit) return explicit;
    switch (element.tagName) {
      case 'A':
      case 'AREA': return element.hasAttribute('href') ? 'link' : 'generic';
      case 'HEADER':
      case 'FOOTER':
        return element.closest('article,aside,main,nav,section') ? 'generic' :
          element.tagName === 'HEADER' ? 'banner' : 'contentinfo';
      case 'FORM':
      case 'SECTION':
        return element.hasAttribute('aria-label') || element.hasAttribute('aria-labelledby') ?
          (element.tagName === 'FORM' ? 'form' : 'region') : 'generic';
      case 'IMG': return element.getAttribute('alt') === '' && !element.hasAttribute('aria-label') ? 'presentation' : 'img';
      case 'INPUT': return element.hasAttribute('list') && ['text', 'search', 'email', 'tel', 'url'].includes(element.type) ?
        'combobox' : inputRoles[element.type];
      case 'SELECT': return element.multiple || element.size > 1 ? 'listbox' : 'combobox';
      case 'TH': return element.scope === 'row' || element.scope === 'rowgroup' ? 'rowheader' : 'columnheader';
      case 'TD': return element.closest('[role="grid"],[role="treegrid"]') ? 'gridcell' : 'cell';
      default: return htmlRoles[element.tagName] ?? 'generic';
    }
  }

  function rendered(element) {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility === 'visible' &&
      element.checkVisibility({ contentVisibilityAuto: false });
  }

  function ariaHidden(element) {
    for (let node = element; node; node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host) {
      const style = getComputedStyle(node);
      if (node.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.contentVisibility === 'hidden') return true;
    }
    return getComputedStyle(element).visibility !== 'visible';
  }

  function referenced(element) {
    const root = element.getRootNode();
    return normalize(element.getAttribute('aria-labelledby')).split(' ')
      .map((id) => root.getElementById(id)).filter(Boolean);
  }

  function content(element, skip, accessible = false, includeHidden = false) {
    if (element === skip || ['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT'].includes(element.tagName) ||
        (accessible && !includeHidden && ariaHidden(element))) return '';
    if (element.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(element.type)) return element.value;
    if (accessible && element.tagName === 'IMG') return element.getAttribute('alt') ?? '';
    if (accessible && element !== skip && element.hasAttribute('aria-label')) return element.getAttribute('aria-label');
    const nodes = element.tagName === 'SLOT' && element.assignedNodes().length ? element.assignedNodes() :
      (element.shadowRoot ?? element).childNodes;
    let text = '';
    for (const node of nodes) {
      if (node.nodeType === Node.TEXT_NODE) text += node.nodeValue;
      else if (node.nodeType === Node.ELEMENT_NODE) {
        const value = content(node, skip, accessible, includeHidden);
        const separated = accessible && (node.tagName === 'BR' || !getComputedStyle(node).display.startsWith('inline'));
        text += separated ? ' ' + value + ' ' : value;
      }
    }
    return text;
  }

  function labelNames(element) {
    const labels = [...(element.labels ?? [])].map((label) => normalize(content(label, element, true)));
    const references = referenced(element);
    if (references.length) return [normalize(references.map((node) => content(node, element, true, ariaHidden(node))).join(' '))];
    if (element.hasAttribute('aria-label')) return [normalize(element.getAttribute('aria-label'))];
    return [...labels, ...(labels.length > 1 ? [labels.join(' ')] : [])];
  }

  function accessibleName(element, role) {
    const names = labelNames(element);
    if (names.length) return names.at(-1);
    const alt = element.getAttribute('alt');
    if (alt !== null && (element.tagName === 'IMG' || element.tagName === 'AREA' || element.type === 'image')) return normalize(alt);
    const caption = { FIELDSET: 'legend', TABLE: 'caption', FIGURE: 'figcaption' }[element.tagName];
    if (caption) {
      const node = element.querySelector(':scope > ' + caption);
      if (node) return normalize(content(node, null, true, ariaHidden(node)));
    }
    if (element.tagName === 'INPUT' && ['submit', 'reset', 'button', 'image'].includes(element.type)) {
      return normalize(element.value || element.getAttribute('title') ||
        ({ submit: 'Submit', reset: 'Reset', image: 'Submit Query' }[element.type]));
    }
    if (nameFromContent.has(role)) {
      const text = normalize(content(element, null, true));
      if (text) return text;
    }
    return normalize(element.getAttribute('title') || (['textbox', 'searchbox'].includes(role) && element.getAttribute('placeholder')) || '');
  }

  function elements(root) {
    const result = [];
    for (const element of root.querySelectorAll('*')) {
      result.push(element);
      if (element.shadowRoot) result.push(...elements(element.shadowRoot));
    }
    return result;
  }

  function locate({ by, value, role }) {
    const all = elements(document);
    if (by === 'id' || by === 'testId') {
      const attribute = by === 'id' ? 'id' : 'data-testid';
      return all.filter((element) => element.getAttribute(attribute) === value);
    }
    const expected = normalize(value);
    if (by === 'label') return all.filter((element) => labelNames(element).includes(expected));
    if (by === 'text') {
      const matches = new Set(all.filter((element) =>
        !['HTML', 'HEAD', 'SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT'].includes(element.tagName)
        && !element.closest('head') && normalize(content(element, null)) === expected));
      const parents = new Set();
      for (const element of matches) {
        const parent = element.parentElement ?? element.getRootNode().host;
        if (parent && matches.has(parent)) parents.add(parent);
      }
      return [...matches].filter((element) => !parents.has(element));
    }
    return all.filter((element) => roleOf(element) === role && !ariaHidden(element) &&
      (by === 'roleText' ? normalize(content(element, null)) : accessibleName(element, role)) === expected);
  }

  function read(locator) {
    if (document.readyState !== 'complete') return null;
    if (window === parent && document.documentElement.dataset.studioDemoReady !== 'true') return null;
    if (!locator) return { ready: true };
    const matches = locate(locator);
    if (matches.length !== 1) return { count: matches.length };
    const [element] = matches;
    const root = element.getRootNode();
    const { x, y, width, height } = element.getBoundingClientRect();
    const hit = root.elementFromPoint(x + width / 2, y + height / 2);
    const ariaChecked = element.getAttribute('aria-checked');
    const disabled = element.matches(':disabled') || element.closest('[aria-disabled="true"]') !== null;
    return {
      count: 1, visible: rendered(element), box: { x, y, width, height },
      state: {
        hit: Boolean(hit && (hit === element || element.contains(hit))),
        focused: document.hasFocus() && root.activeElement === element,
        editable: ['INPUT', 'TEXTAREA'].includes(element.tagName) && !element.readOnly && !disabled,
        disabled, checked: typeof element.checked === 'boolean' ? element.checked :
          ariaChecked === 'true' ? true : ariaChecked === 'false' ? false : null,
        value: typeof element.value === 'string' ? element.value.slice(0, 8000) : null,
        text: (element.innerText ?? element.textContent ?? '').slice(0, 8000),
      },
    };
  }

  if (window === parent) {
    Object.defineProperty(window, 'studioReadRecordingDocument', { value: read });
  } else {
    addEventListener('message', (event) => {
      if (event.source !== parent || event.origin !== location.origin || event.data?.type !== 'studio-recording-read' ||
          event.ports.length !== 1) return;
      event.stopImmediatePropagation();
      const [port] = event.ports;
      try { port.postMessage(read(event.data.locator)); }
      catch { port.postMessage(null); }
      finally { port.close(); }
    }, true);
  }
})();
