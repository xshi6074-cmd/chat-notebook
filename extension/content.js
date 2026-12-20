(() => {
  'use strict';
  if (globalThis.__chatNotebookInstalled) return;
  globalThis.__chatNotebookInstalled = true;

  const SETTINGS = 'notebook:settings';
  const PREFIX = 'notebook:conversation:';
  const ROOT_ID = 'chat-notebook-root';
  const HIGHLIGHT = 'chat-notebook-yellow';
  const MESSAGE = '[data-message-author-role],[data-message-id]';
  const TURN = '[data-testid^="conversation-turn-"]';
  const CONTENT = '.markdown,.prose,[data-message-content],[data-testid="message-content"]';
  const ARTICLE = 'main article,main [role="article"],[role="main"] article,[role="main"] [role="article"]';
  const EXCLUDED = 'button,textarea,input,select,script,style,svg,[contenteditable="true"],.katex,.MathJax';
  let enabled = true, state = { marks: [], history: [] }, path = location.pathname;
  let host, shadow, style, toolbar, foldButton, toastNode, selected, foldSelection;
  let sources = [], collapsed = [], renderTimer, selectTimer, toastTimer;
  let busy = false, suppressSelectionUntil = 0, navigationVersion = 0, lastFoldBlock = null;
  let selectionOrigin = null;
  const externalEdits = new WeakSet();
  const keyFor = value => PREFIX + value;
  const currentKey = () => keyFor(path);
  const observer = new MutationObserver(records => {
    if (!enabled) return;
    if (records.every(r => r.target === host || host?.contains(r.target))) return;
    for (const record of records) {
      if (record.type === 'characterData' && sources.some(source => source.original === record.target)) externalEdits.add(record.target);
    }
    scheduleRender();
  });

  function observe() {
    if (document.body) observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function isEditor(element) {
    return !!element?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
  }

  function contentRoots(message) {
    const roots = [...message.querySelectorAll(CONTENT)].filter(node => !node.querySelector(CONTENT));
    if (roots.length) return roots;
    return [message.querySelector('.whitespace-pre-wrap') || message];
  }

  function messageRoot(element) {
    if (!element?.closest || isEditor(element)) return null;
    const content = element.closest(CONTENT);
    const message = element.closest(MESSAGE) || element.closest(TURN)
      || content?.closest('article,[role="article"]')
      || (element.closest('article,[role="article"]')?.closest('main,[role="main"]') ? element.closest('article,[role="article"]') : null)
      || (content?.closest('main,[role="main"]') ? content : null);
    if (!message || isEditor(message)) return null;
    const roots = contentRoots(message);
    const root = roots.find(node => node === element || node.contains(element)) || (element === message ? roots[0] : null);
    return root ? { message, root } : null;
  }

  function messageKey(message, root) {
    const id = message.dataset.messageId || message.closest('[data-message-id]')?.dataset.messageId;
    const turn = message.closest('[data-testid^="conversation-turn-"]');
    let base;
    if (id) base = `id:${id}`;
    else if (turn) base = `turn:${turn.dataset.testid}:${message.dataset.messageAuthorRole || ''}`;
    else {
      const articles = [...document.querySelectorAll(ARTICLE)];
      const articleIndex = articles.indexOf(message);
      if (articleIndex >= 0) base = `article:${articleIndex}`;
      else {
        const contents = [...document.querySelectorAll(CONTENT)].filter(node => node.closest('main,[role="main"]'));
        const index = contents.indexOf(message);
        if (index < 0) return null;
        base = `content:${index}`;
      }
    }
    const part = contentRoots(message).indexOf(root);
    return part > 0 ? `${base}::part:${part}` : base;
  }

  function textMap(root) {
    const nodes = []; let text = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return node.data.length && !node.parentElement?.closest(EXCLUDED)
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      nodes.push({ node, start: text.length, end: text.length + node.length });
      text += node.data;
    }
    return { root, nodes, text };
  }

  function captureRange(range) {
    if (!range || range.collapsed) return null;
    const startElement = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : range.startContainer;
    const endElement = range.endContainer.nodeType === Node.TEXT_NODE ? range.endContainer.parentElement : range.endContainer;
    if (startElement?.closest?.(EXCLUDED) || endElement?.closest?.(EXCLUDED)) return null;
    const info = messageRoot(startElement), last = messageRoot(endElement);
    if (!info || !last || info.message !== last.message || !info.root.contains(range.startContainer) || !info.root.contains(range.endContainer)) return null;
    const key = messageKey(info.message, info.root);
    if (!key) return null;
    const map = textMap(info.root);
    let start = Infinity, end = -1;
    for (const entry of map.nodes) {
      if (!range.intersectsNode(entry.node)) continue;
      const a = range.startContainer === entry.node ? range.startOffset : 0;
      const b = range.endContainer === entry.node ? range.endOffset : entry.node.length;
      if (b <= a) continue;
      start = Math.min(start, entry.start + a); end = Math.max(end, entry.start + b);
    }
    if (!Number.isFinite(start) || end <= start || !map.text.slice(start, end).trim()) return null;
    // Do not apply an incomplete selection across formula renderings or embedded widgets.
    if ([...info.root.querySelectorAll('.katex,.MathJax,iframe,img,video,canvas')].some(node => range.intersectsNode(node))) return null;
    const rects = [...range.getClientRects()];
    const bounding = range.getBoundingClientRect();
    const rect = bounding.width && bounding.height ? bounding : rects.filter(r => r.width && r.height).at(-1);
    if (!rect) return null;
    return {
      messageKey: key, start, end, quote: map.text.slice(start, end),
      prefix: map.text.slice(Math.max(0, start - 48), start), suffix: map.text.slice(end, end + 48),
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    };
  }

  function captureSelection() {
    // ChatGPT can retain/refocus its composer while the user selects response text.
    // Actual pointer intent takes precedence over the keyboard-focus heuristic.
    if (selectionOrigin === 'editor' || (selectionOrigin !== 'content' && isEditor(document.activeElement))) return null;
    const selection = getSelection();
    return selection?.rangeCount === 1 ? captureRange(selection.getRangeAt(0)) : null;
  }

  function resolve(mark, text) {
    const matchesContext = at => (!mark.prefix || text.slice(Math.max(0, at - mark.prefix.length), at) === mark.prefix)
      && (!mark.suffix || text.slice(at + mark.quote.length, at + mark.quote.length + mark.suffix.length) === mark.suffix);
    if (text.slice(mark.start, mark.end) === mark.quote && matchesContext(mark.start)) return [mark.start, mark.end];
    const candidates = []; let from = 0;
    while (from <= text.length) {
      const at = text.indexOf(mark.quote, from);
      if (at < 0) break;
      candidates.push(at); from = at + Math.max(1, mark.quote.length);
    }
    const contextual = candidates.filter(matchesContext);
    const at = contextual.length === 1 ? contextual[0] : candidates.length === 1 ? candidates[0] : -1;
    // Ambiguous or edited source text must not silently mark a different occurrence.
    return at < 0 ? null : [at, at + mark.quote.length];
  }

  function domRange(map, start, end) {
    const first = map.nodes.find(e => start >= e.start && start < e.end);
    const last = map.nodes.find(e => end > e.start && end <= e.end);
    if (!first || !last) return null;
    const range = document.createRange();
    range.setStart(first.node, start - first.start); range.setEnd(last.node, end - last.start);
    return range;
  }

  function allMessages() {
    const messages = new Map();
    for (const element of document.querySelectorAll(`${MESSAGE},${CONTENT},${TURN},${ARTICLE}`)) {
      if (element.matches(`${TURN},${ARTICLE}`) && element.querySelector(`${MESSAGE},${CONTENT}`)) continue;
      const info = messageRoot(element);
      const key = info && messageKey(info.message, info.root);
      if (key && info) messages.set(key, textMap(info.root));
    }
    return messages;
  }

  function restoreHides() {
    for (const record of sources) {
      const { original, parent, generated, expected } = record;
      // Keep React's original Text object in its original parent throughout.
      // If React updated it, its new value is authoritative; discard our old suffix.
      if (original.parentNode === parent && original.data === expected && !externalEdits.has(original)) {
        original.data += generated.filter(node => node.parentNode === parent).map(node => node.textContent).join('');
      }
      for (const node of generated) if (node.parentNode === parent) node.remove();
      externalEdits.delete(original);
    }
    sources = [];
    for (const element of collapsed) element.removeAttribute('data-notebook-collapsed');
    collapsed = [];
  }

  function applyHides(map, marks) {
    for (const entry of map.nodes) {
      const segments = marks.filter(m => m.start < entry.end && m.end > entry.start)
        .map(m => ({ ...m, a: Math.max(0, m.start - entry.start), b: Math.min(entry.node.length, m.end - entry.start) }))
        .sort((a, b) => a.a - b.a);
      if (!segments.length) continue;
      // Also defend against overlapping edits made concurrently in different tabs.
      const nonoverlapping = segments.filter((segment, i) => !segments.slice(0, i).some(other => other.b > segment.a));
      const original = entry.node, parent = original.parentNode, value = original.data;
      const expected = value.slice(0, nonoverlapping[0].a), generated = [];
      const fragment = document.createDocumentFragment();
      let cursor = nonoverlapping[0].a;
      for (const segment of nonoverlapping) {
        if (segment.a > cursor) {
          const text = document.createTextNode(value.slice(cursor, segment.a)); generated.push(text); fragment.append(text);
        }
        const span = document.createElement('span');
        span.dataset.notebookHidden = segment.id;
        span.textContent = value.slice(segment.a, segment.b);
        if (segment.start >= entry.start && segment.start < entry.end) {
          span.dataset.notebookFirst = '';
          span.setAttribute('role', 'button'); span.setAttribute('tabindex', '0');
          span.setAttribute('aria-label', '展开隐藏的文字');
          span.title = `点击展开：${segment.quote.slice(0, 160)}`;
        }
        generated.push(span); fragment.append(span); cursor = segment.b;
      }
      if (cursor < value.length) {
        const text = document.createTextNode(value.slice(cursor)); generated.push(text); fragment.append(text);
      }
      original.data = expected;
      parent.insertBefore(fragment, original.nextSibling);
      sources.push({ original, parent, generated, expected });
    }
    for (const block of map.root.querySelectorAll('p,li,h1,h2,h3,h4,h5,h6,blockquote,pre')) {
      if (block.querySelector('[data-notebook-first],img,svg,canvas,video,iframe,.katex,.MathJax,button,input')) continue;
      const nodes = textMap(block).nodes.filter(n => n.node.data.trim());
      if (nodes.length && nodes.every(n => n.node.parentElement.closest('[data-notebook-hidden]'))) {
        block.setAttribute('data-notebook-collapsed', ''); collapsed.push(block);
      }
    }
  }

  function installStyle() {
    if (style?.isConnected) return;
    style = document.createElement('style'); style.dataset.notebookStyle = '';
    style.textContent = `
      ::highlight(${HIGHLIGHT}) { background-color: #f6d86b99; }
      [data-notebook-hidden]:not([data-notebook-first]),[data-notebook-collapsed] { display:none !important; }
      [data-notebook-first] { display:inline-flex !important; align-items:center; justify-content:center; min-width:28px; height:20px; font-size:0 !important; line-height:0 !important; user-select:none !important; cursor:pointer; vertical-align:baseline; }
      [data-notebook-first]::before { content:'···'; display:inline-block; font:700 12px/18px system-ui; letter-spacing:2px; padding:0 7px; margin:0 3px; border:1px solid #9a978c55; border-radius:6px; color:inherit; background:#a19d8b18; vertical-align:2px; }
      [data-notebook-first]:hover::before { background:#e9c75e66; }
      [data-notebook-first]:focus-visible { outline:2px solid #b59030; outline-offset:3px; }
    `;
    document.head.append(style);
  }

  function makeUI() {
    if (host?.isConnected) return;
    host = document.createElement('div'); host.id = ROOT_ID;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
      :host{all:initial;color-scheme:light dark;--bg:light-dark(#fffefb,#252724);--fg:light-dark(#333930,#e9e9df);--line:light-dark(#dedfd6,#4c5047);--hover:light-dark(#f0f1e9,#3d4337);--green:light-dark(#3d5d3e,#a3c394);font:13px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:var(--fg)}
      *{box-sizing:border-box}button{appearance:none;font:inherit;color:inherit;border:0;background:none;cursor:pointer;border-radius:8px;padding:7px 10px;white-space:nowrap}button:hover{background:var(--hover)}button:focus-visible{outline:2px solid #a99b45;outline-offset:1px}button:disabled{opacity:.35;cursor:default}button:disabled:hover{background:none}[hidden]{display:none!important}
      .panel{pointer-events:auto;background:var(--bg);border:1px solid var(--line);box-shadow:0 4px 18px #0000000d;border-radius:12px;display:flex;align-items:center;padding:4px;gap:2px}
      .dock{position:fixed;right:18px;bottom:22px}.brand{font-size:12px;padding:0 7px;color:var(--green);font-weight:650}.count{font-size:11px;color:var(--green);padding-right:5px}.divider{height:17px;width:1px;background:var(--line);margin:0 2px}
      .toolbar{position:fixed;z-index:2}.toolbar button:first-child{color:var(--green)}.hint{font-size:11px;padding:0 7px;opacity:.6}.fold{position:fixed;pointer-events:auto;border:1px solid var(--line);background:var(--bg);padding:0;width:24px;height:24px;font-size:16px;line-height:20px;border-radius:6px;box-shadow:0 2px 8px #0001}
      .toast{position:fixed;bottom:77px;left:50%;transform:translateX(-50%);max-width:min(90vw,480px);pointer-events:none;padding:10px 16px;border:1px solid var(--line);border-radius:10px;background:var(--bg);box-shadow:0 4px 18px #0001;font-size:13px}
      @media(max-width:850px){.dock{bottom:auto;top:65px;right:10px}.brand{display:none}.toolbar .hint{display:none}}
      </style>
      <div class="panel toolbar" role="toolbar" aria-label="整理选中文字" hidden>
        <button data-action="highlight" title="高亮选中文字">高亮</button>
        <button data-action="hide" title="将选中文字折叠为省略号">隐藏</button>
        <span class="divider"></span><button data-action="remove" title="清除选区内的标记">清除标记</button>
      </div>
      <button class="fold" data-action="fold" title="折叠这段文字" aria-label="折叠这段文字" hidden>−</button>
      <div class="panel dock" role="toolbar" aria-label="对话笔记">
        <span class="brand">对话笔记</span><span class="count"></span><span class="divider"></span>
        <button data-action="show-selection" title="为当前选区显示高亮和隐藏按钮">标记选区</button>
        <button data-action="undo" title="撤销上一次笔记操作">撤销</button>
        <button data-action="toggle" title="关闭笔记；Alt+Shift+N 或扩展图标重新开启">关闭</button>
      </div>
      <div class="toast" role="status" hidden></div>`;
    toolbar = shadow.querySelector('.toolbar'); foldButton = shadow.querySelector('.fold'); toastNode = shadow.querySelector('.toast');
    shadow.addEventListener('pointerdown', event => { if (event.target.closest('button')) event.preventDefault(); });
    shadow.addEventListener('click', event => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (action) void perform(action);
    });
    document.body.append(host);
    updateUI();
  }

  function updateUI() {
    if (!shadow) return;
    shadow.querySelector('[data-action="undo"]').disabled = busy || !state.history?.length;
    shadow.querySelector('.count').textContent = state.marks.length ? `${state.marks.length} 处` : '';
    for (const button of shadow.querySelectorAll('.toolbar button')) button.disabled = busy;
  }

  function toast(message) {
    if (!enabled || !toastNode) return;
    toastNode.textContent = message; toastNode.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { if (toastNode) toastNode.hidden = true; }, 3500);
  }

  function render() {
    clearTimeout(renderTimer); observer.disconnect();
    const selection = enabled ? captureSelection() : null;
    restoreHides(); lastFoldBlock = null;
    if (globalThis.CSS?.highlights) CSS.highlights.delete(HIGHLIGHT);
    if (!enabled) {
      host?.remove(); style?.remove(); host = shadow = toolbar = foldButton = toastNode = null;
      selected = foldSelection = null; observe(); return;
    }
    installStyle(); makeUI();
    const messages = allMessages(), highlightRanges = [];
    for (const [key, map] of messages) {
      const resolved = state.marks.filter(m => m.messageKey === key).flatMap(mark => {
        const positions = resolve(mark, map.text);
        return positions ? [{ ...mark, start: positions[0], end: positions[1] }] : [];
      });
      applyHides(map, resolved.filter(m => m.type === 'hide'));
      const fresh = textMap(map.root);
      for (const mark of resolved.filter(m => m.type === 'highlight')) {
        const range = domRange(fresh, mark.start, mark.end);
        if (range) highlightRanges.push(range);
      }
      if (selection?.messageKey === key) {
        const range = domRange(fresh, selection.start, selection.end);
        if (range) { const nativeSelection = getSelection(); nativeSelection.removeAllRanges(); nativeSelection.addRange(range); }
      }
    }
    if (globalThis.CSS?.highlights && globalThis.Highlight) CSS.highlights.set(HIGHLIGHT, new Highlight(...highlightRanges));
    updateUI(); observe();
  }

  function scheduleRender() { clearTimeout(renderTimer); renderTimer = setTimeout(render, 120); }

  async function mutate(operation, key = currentKey()) {
    if (busy) return false;
    busy = true; updateUI();
    try {
      const response = await chrome.runtime.sendMessage({ kind: 'notebook:mutate', key, operation });
      if (!response?.ok) throw new Error(response?.error || '扩展没有响应');
      if (key === SETTINGS) enabled = response.value.enabled;
      else if (key === currentKey()) state = response.value;
      render();
      return true;
    } catch (error) {
      toast(`未能保存，操作未生效。${error.message}`);
      return false;
    } finally { busy = false; updateUI(); }
  }

  async function perform(action) {
    if (busy) return;
    if (action === 'toggle') { await mutate({ type: 'toggle' }, SETTINGS); return; }
    if (action === 'undo') { await mutate({ type: 'undo' }); return; }
    if (action === 'show-selection') {
      selectionOrigin = 'content'; suppressSelectionUntil = 0;
      if (!captureSelection()) { toast('请先在一条消息的正文里划选文字。'); return; }
      selectionChanged(); return;
    }
    const target = action === 'fold' ? foldSelection : selected;
    if (!target) return;
    if (!/\/c\/[^/]+/.test(path)) { toast('对话生成独立链接后，就可以保存整理记录。'); return; }
    const map = allMessages().get(target.messageKey);
    const positions = map && resolve(target, map.text);
    if (!positions) { toast('文字已变化，请重新划选。'); return; }
    const [start, end] = positions;
    const overlaps = state.marks.filter(m => m.messageKey === target.messageKey).filter(m => {
      const at = resolve(m, map.text); return at && at[0] < end && at[1] > start;
    });
    suppressSelectionUntil = Date.now() + 500;
    toolbar.hidden = true; foldButton.hidden = true;
    if (action === 'remove') {
      if (overlaps.length) await mutate({ type: 'remove', ids: overlaps.map(m => m.id) });
      else toast('选区内没有标记。');
      return;
    }
    const type = action === 'highlight' ? 'highlight' : 'hide';
    if (type === 'highlight' && !(globalThis.CSS?.highlights && globalThis.Highlight)) { toast('当前浏览器不支持高亮，请更新 Chrome / Edge。'); return; }
    if (type === 'hide' && overlaps.some(m => m.type === 'hide')) { toast('选区包含已隐藏的文字，请先点省略号展开。'); return; }
    const duplicate = overlaps.find(m => m.type === type && m.quote === target.quote && resolve(m, map.text)?.[0] === start);
    if (duplicate) { await mutate({ type: 'remove', ids: [duplicate.id] }); return; }
    const { rect, ...anchor } = target;
    const mark = { ...anchor, start, end, id: crypto.randomUUID(), type, createdAt: new Date().toISOString() };
    if (type === 'hide') getSelection()?.removeAllRanges();
    await mutate({ type: 'add', mark });
    selected = null;
  }

  function selectionChanged(event) {
    if (event?.composedPath?.().includes(host)) return;
    const target = event?.target?.nodeType === Node.ELEMENT_NODE ? event.target : null;
    if (target && isEditor(target)) {
      selectionOrigin = 'editor'; selected = null;
      if (toolbar) toolbar.hidden = true;
      return;
    }
    if (target && ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].includes(event?.type) && messageRoot(target)) {
      selectionOrigin = 'content';
      // A new gesture must not be swallowed by suppression for the previous edit.
      suppressSelectionUntil = 0;
    }
    clearTimeout(selectTimer);
    selectTimer = setTimeout(() => {
      if (!enabled || !toolbar || Date.now() < suppressSelectionUntil) return;
      selected = captureSelection();
      if (!selected) { toolbar.hidden = true; return; }
      if (selected.rect.bottom < 0 || selected.rect.top > innerHeight) { toolbar.hidden = true; return; }
      toolbar.hidden = false;
      const width = toolbar.offsetWidth, height = toolbar.offsetHeight;
      const left = Math.max(8, Math.min(innerWidth - width - 8, selected.rect.right - width));
      // Leave the area below the selection available for the native Ask ChatGPT menu.
      let top = selected.rect.top - height - 12;
      if (top < 8) top = Math.max(8, Math.min(innerHeight - height - 8, selected.rect.bottom + 10));
      toolbar.style.left = `${left}px`; toolbar.style.top = `${top}px`;
      if (foldButton) foldButton.hidden = true;
    }, 45);
  }

  document.addEventListener('selectionchange', selectionChanged, true);
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'focusin']) document.addEventListener(type, selectionChanged, true);
  document.addEventListener('keyup', event => { if (event.key === 'Escape') { if (toolbar) toolbar.hidden = true; if (foldButton) foldButton.hidden = true; } else selectionChanged(event); }, true);
  document.addEventListener('pointermove', event => {
    if (!enabled || !foldButton || !toolbar?.hidden || busy) return;
    if (event.composedPath().includes(host)) return;
    const block = event.target.closest?.('p,li,h1,h2,h3,h4,h5,h6,pre,blockquote');
    if (!block || !messageRoot(block) || block.closest(EXCLUDED) || block.closest('[data-notebook-hidden]')) { foldButton.hidden = true; return; }
    if (block === lastFoldBlock && !foldButton.hidden) return;
    lastFoldBlock = block;
    const range = document.createRange(); range.selectNodeContents(block);
    foldSelection = captureRange(range);
    if (!foldSelection || !/\/c\/[^/]+/.test(path)) { foldButton.hidden = true; return; }
    const rect = block.getBoundingClientRect();
    foldButton.style.left = `${Math.max(4, rect.left - 30)}px`; foldButton.style.top = `${Math.max(4, rect.top + 3)}px`;
    foldButton.hidden = false;
  }, { passive: true });
  document.addEventListener('click', event => {
    const marker = event.target.closest?.('[data-notebook-first]');
    if (!enabled || !marker || busy) return;
    event.preventDefault(); event.stopPropagation();
    void mutate({ type: 'remove', ids: [marker.dataset.notebookHidden] });
  });
  document.addEventListener('keydown', event => {
    if (!enabled || !['Enter', ' '].includes(event.key)) return;
    const marker = event.target.closest?.('[data-notebook-first]');
    if (marker) { event.preventDefault(); void mutate({ type: 'remove', ids: [marker.dataset.notebookHidden] }); }
  });
  addEventListener('scroll', () => { selectionChanged(); if (foldButton) foldButton.hidden = true; }, { passive: true, capture: true });
  addEventListener('resize', () => { selectionChanged(); if (foldButton) foldButton.hidden = true; });

  async function navigate() {
    if (location.pathname === path) return;
    const version = ++navigationVersion;
    observer.disconnect(); restoreHides(); path = location.pathname;
    selected = foldSelection = null; selectionOrigin = null;
    if (toolbar) toolbar.hidden = true; if (foldButton) foldButton.hidden = true;
    state = { marks: [], history: [] }; render();
    try {
      const saved = (await chrome.storage.local.get(currentKey()))[currentKey()];
      if (version !== navigationVersion) return;
      state = saved || { marks: [], history: [] }; render();
    } catch { toast('读取整理记录失败，请刷新页面。'); }
  }
  addEventListener('popstate', navigate);
  setInterval(navigate, 500);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[SETTINGS]) enabled = changes[SETTINGS].newValue?.enabled ?? true;
    if (changes[currentKey()]) state = changes[currentKey()].newValue || { marks: [], history: [] };
    if (changes[SETTINGS] || changes[currentKey()]) scheduleRender();
  });
  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (request?.kind === 'notebook:toggle') { mutate({ type: 'toggle' }, SETTINGS).then(ok => reply({ ok })); return true; }
    if (request?.kind === 'notebook:status') {
      reply({ enabled, count: state.marks.length, canUndo: !!state.history?.length, busy, path,
        version: '0.1.1', diagnostics: { messageParts: allMessages().size,
          selectionLength: getSelection()?.toString().length || 0,
          composerFocused: isEditor(document.activeElement), selectionOrigin,
          toolbarVisible: !!toolbar && !toolbar.hidden } });
    }
    if (request?.kind === 'notebook:undo') { mutate({ type: 'undo' }).then(ok => reply({ ok })); return true; }
    if (request?.kind === 'notebook:clear') { mutate({ type: 'clear' }).then(ok => reply({ ok })); return true; }
  });

  (async () => {
    try {
      const saved = await chrome.storage.local.get([SETTINGS, currentKey()]);
      enabled = saved[SETTINGS]?.enabled ?? true;
      state = saved[currentKey()] || { marks: [], history: [] };
      render();
    } catch (error) { console.warn('[Chat Notebook] 初始化失败', error); }
  })();
})();
