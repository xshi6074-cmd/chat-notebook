/* Behavioral tests with a real DOM model, but no browser layout engine.
 * CSS Highlight registration is shimmed; actual painting requires test:browser.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fixture = fs.readFileSync(path.join(__dirname, 'fixture.html'), 'utf8');
const content = fs.readFileSync(path.join(__dirname, '../extension/content.js'), 'utf8');
const background = fs.readFileSync(path.join(__dirname, '../extension/background.js'), 'utf8');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function transport() {
  let store = {}, fail = false;
  const windows = new Map(); let receiver;
  const local = {
    async get(keys) {
      if (keys === null) return structuredClone(store);
      return Object.fromEntries((typeof keys === 'string' ? [keys] : keys).filter(k => k in store).map(k => [k, structuredClone(store[k])]));
    },
    async set(values) {
      if (fail) throw new Error('模拟存储失败');
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = { oldValue: structuredClone(store[key]), newValue: structuredClone(value) };
        store[key] = structuredClone(value);
      }
      for (const handlers of windows.values()) for (const h of handlers.changed) h(changes, 'local');
    },
  };
  const sendBackground = request => new Promise((resolve, reject) => {
    try { if (receiver(request, {}, resolve) !== true) reject(new Error('No background handler')); } catch (error) { reject(error); }
  });
  const chrome = { storage: { local }, runtime: { onMessage: { addListener: h => receiver = h } }, commands: { onCommand: { addListener() {} } } };
  vm.runInNewContext(background, { chrome, structuredClone, console });
  return {
    data: () => structuredClone(store), failWrites: value => fail = value,
    chromeFor(id) {
      const handlers = { message: [], changed: [] }; windows.set(id, handlers);
      return { storage: { local, onChanged: { addListener: h => handlers.changed.push(h) } }, runtime: { sendMessage: sendBackground, onMessage: { addListener: h => handlers.message.push(h) } } };
    },
    async message(id, request) {
      for (const h of windows.get(id).message) {
        let answered = false, response, resolve;
        const promise = new Promise(r => resolve = r);
        const async = h(request, {}, v => { answered = true; response = v; resolve(v); });
        if (async === true) return promise;
        if (answered) return response;
      }
    },
    detach: id => windows.delete(id),
  };
}

async function setup(t, network = transport(), id = 'page', url = 'https://chatgpt.com/c/notebook-test', beforeInstall) {
  const { Window } = await import('happy-dom');
  const window = new Window({ url, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.write(fixture);
  window.chrome = network.chromeFor(id);
  Object.defineProperty(window, 'CSS', { value: { highlights: new Map() }, configurable: true });
  window.Highlight = class Highlight extends Set { constructor(...ranges) { super(ranges); } };
  // The DOM model has no layout. These rectangles enable the selection toolbar only.
  window.Range.prototype.getClientRects = () => [{ left: 100, right: 240, top: 100, bottom: 125, width: 140, height: 25 }];
  window.Range.prototype.getBoundingClientRect = () => ({ left: 100, right: 240, top: 100, bottom: 125, width: 140, height: 25 });
  if (beforeInstall) beforeInstall(window);
  window.eval(content);
  await pause(40);
  t.after(async () => { network.detach(id); await window.happyDOM.abort(); window.close(); });
  const document = window.document;
  const root = () => document.getElementById('chat-notebook-root')?.shadowRoot;
  async function select(selector, quote, occurrence = 0) {
    const element = document.querySelector(selector), nodes = []; let node, text = '';
    const walker = document.createTreeWalker(element, window.NodeFilter.SHOW_TEXT);
    while ((node = walker.nextNode())) { nodes.push({ node, start: text.length }); text += node.data; }
    let start = -1, from = 0;
    for (let i = 0; i <= occurrence; i++) { start = text.indexOf(quote, from); from = start + quote.length; }
    assert.ok(start >= 0, `Selection exists: ${quote}`);
    const end = start + quote.length;
    const first = nodes.find(n => start >= n.start && start < n.start + n.node.length);
    const last = nodes.find(n => end > n.start && end <= n.start + n.node.length);
    const range = document.createRange(); range.setStart(first.node, start - first.start); range.setEnd(last.node, end - last.start);
    window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
    element.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    await pause(70);
    assert.equal(root().querySelector('.toolbar').hidden, false);
  }
  async function action(name) {
    if (name === 'toggle') await network.message(id, { kind: 'notebook:toggle' });
    else root().querySelector(`[data-action="${name}"]`).click();
    await pause(170);
  }
  return { window, document, network, select, action, root, send: kind => network.message(id, { kind }) };
}

test('highlight does not change source markup, selection or native comment', async t => {
  const { window, document, select, action } = await setup(t);
  const markdown = document.querySelector('.markdown'), original = markdown.innerHTML;
  await select('#p1', '重要结论');
  document.querySelector('#native-comment').click();
  assert.equal(document.querySelector('#native-result').textContent, '重要结论');
  await action('highlight');
  assert.equal(markdown.innerHTML, original);
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 1);
  assert.equal(window.getSelection().toString(), '重要结论');
  document.querySelector('textarea').value = '原生输入内容';
  assert.equal(document.querySelector('textarea').value, '原生输入内容');
});

test('hide preserves all source text and original Text identity; click reveals it', async t => {
  const { document, select, action } = await setup(t);
  const p = document.querySelector('#p1'), originalNode = p.firstChild, before = p.innerHTML;
  await select('#p1', '隐藏重复废话'); await action('hide');
  assert.equal(p.textContent, '保留重要结论，隐藏重复废话，让原生评论照常使用。');
  assert.equal(originalNode.parentNode, p);
  assert.equal(document.querySelector('[data-notebook-first]').getAttribute('role'), 'button');
  document.querySelector('[data-notebook-first]').click(); await pause(170);
  assert.equal(p.innerHTML, before); assert.equal(p.firstChild, originalNode);
});

test('multi-node hide, undo and OFF restore exact markup and remove injected UI', async t => {
  const { window, document, select, action, send } = await setup(t);
  const markdown = document.querySelector('.markdown'), before = markdown.innerHTML;
  await select('#p2', '跨过加粗文字和原生链接'); await action('hide');
  assert.ok(document.querySelectorAll('[data-notebook-hidden]').length >= 4);
  await action('undo'); assert.equal(markdown.innerHTML, before);
  await select('#p2', '加粗文字'); await action('hide'); await action('toggle');
  assert.equal(markdown.innerHTML, before);
  assert.equal(document.getElementById('chat-notebook-root'), null);
  assert.equal(document.querySelector('style[data-notebook-style]'), null);
  assert.equal(window.CSS.highlights.has('chat-notebook-yellow'), false);
  assert.equal(document.querySelector('#native-link').getAttribute('href'), '#destination');
  await send('notebook:toggle'); await pause(170);
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 1);
});

test('chosen repeated occurrence is restored in another page using persisted records', async t => {
  const network = transport();
  const first = await setup(t, network, 'first');
  await first.select('#p5', '重复词', 1); await first.action('hide');
  const second = await setup(t, network, 'second');
  const p = second.document.querySelector('#p5');
  assert.equal([...p.childNodes].map(n => n.nodeType === 3 ? n.data : `[${n.textContent}]`).join(''), '重复词，[重复词]，重复词。');
});

test('SPA navigation removes old-chat effects and restores only on returning', async t => {
  const { window, document, select, action } = await setup(t);
  await select('#p1', '重复废话'); await action('hide');
  window.history.pushState({}, '', '/c/other'); await pause(650);
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 0);
  window.history.pushState({}, '', '/c/notebook-test'); await pause(650);
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 1);
});

test('host updates original Text node without duplicating its old generated suffix', async t => {
  const { document, select, action } = await setup(t);
  const p = document.querySelector('#p1'), original = p.firstChild;
  await select('#p1', '重要结论'); await action('hide');
  const newText = '更新后的内容：保留重要结论，隐藏重复废话，让原生评论照常使用。';
  original.data = newText; await pause(220);
  assert.equal(p.textContent, newText);
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 1);
  p.textContent = '模型已经改写了整句。'; await pause(220);
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 0);
  assert.equal(p.textContent, '模型已经改写了整句。');
});

test('storage failure leaves original content and existing records untouched', async t => {
  const { document, network, select, action, root } = await setup(t);
  const before = document.querySelector('.markdown').innerHTML;
  network.failWrites(true);
  await select('#p1', '重复废话'); await action('hide');
  assert.equal(document.querySelector('.markdown').innerHTML, before);
  assert.equal(Object.keys(network.data()).length, 0);
  assert.match(root().querySelector('.toast').textContent, /未能保存/);
  network.failWrites(false);
  await select('#p1', '重复废话'); await action('hide');
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 1);
});

test('concurrent tabs serialize edits instead of overwriting each other', async t => {
  const network = transport();
  const a = await setup(t, network, 'a'), b = await setup(t, network, 'b');
  await Promise.all([a.select('#p1', '重要结论'), b.select('#p3', '整段不需要的信息')]);
  await Promise.all([a.action('highlight'), b.action('hide')]);
  const saved = network.data()['notebook:conversation:/c/notebook-test'];
  assert.equal(saved.marks.length, 2);
  assert.deepEqual(new Set(saved.marks.map(m => m.type)), new Set(['highlight', 'hide']));
  assert.equal(a.document.querySelectorAll('[data-notebook-hidden]').length, 1);
  assert.equal(b.window.CSS.highlights.get('chat-notebook-yellow').size, 1);
});

test('one native selection can span multiple messages and be highlighted', async t => {
  const { window, document, root, action } = await setup(t);
  const range = document.createRange();
  range.setStart(document.querySelector('.whitespace-pre-wrap').firstChild, 0);
  range.setEnd(document.querySelector('#p1').firstChild, 4);
  window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
  document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true })); await pause(100);
  assert.equal(root().querySelector('.toolbar').hidden, false);
  await action('highlight');
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 1);
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 0);
});

test('fully selected following paragraphs collapse; clear and undo preserve all content', async t => {
  const { window, document, action, root, send } = await setup(t);
  const original = document.querySelector('.markdown').innerHTML;
  const range = document.createRange(); range.setStart(document.querySelector('#p3').firstChild, 0); range.setEnd(document.querySelector('#p4').firstChild, document.querySelector('#p4').textContent.length);
  window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
  document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true })); await pause(70);
  assert.equal(root().querySelector('.toolbar').hidden, false);
  await action('hide');
  assert.ok(document.querySelector('#p4').hasAttribute('data-notebook-collapsed'));
  await send('notebook:clear'); await pause(150);
  assert.equal(document.querySelector('.markdown').innerHTML, original);
  await action('undo');
  assert.ok(document.querySelector('[data-notebook-first]'));
});

test('host shortening the source to the same visible prefix does not resurrect old text', async t => {
  const { document, select, action } = await setup(t);
  const p = document.querySelector('#p1'), original = p.firstChild;
  await select('#p1', '重要结论'); await action('hide');
  original.data = '保留'; await pause(220);
  assert.equal(p.textContent, '保留');
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 0);
});

test('focusing the native composer suppresses tools even if a prior page range remains', async t => {
  const { document, select, root, window } = await setup(t);
  await select('#p1', '重要结论');
  document.querySelector('textarea').focus();
  document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true })); await pause(70);
  assert.equal(root().querySelector('.toolbar').hidden, true);
});

test('an ambiguous changed source is skipped instead of marking the wrong repeated occurrence', async t => {
  const { document, select, action } = await setup(t);
  await select('#p5', '重复词', 1); await action('hide');
  document.querySelector('#p5').textContent = '不同开头：重复词；重复词；重复词！'; await pause(220);
  assert.equal(document.querySelectorAll('[data-notebook-hidden]').length, 0);
});

test('selection still works if a native handler stops mouseup propagation', async t => {
  const { window, document, select, action } = await setup(t);
  document.querySelector('main').addEventListener('mouseup', event => event.stopPropagation());
  await select('#p1', '重要结论'); await action('highlight');
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 1);
});

test('a genuine body selection works while the composer retains keyboard focus', async t => {
  const { document, select, action } = await setup(t);
  document.querySelector('textarea').focus();
  await select('#p1', '重要结论'); await action('hide');
  assert.equal(document.querySelector('[data-notebook-first]').textContent, '重要结论');
});

test('message-id-only containers are supported without a message-author-role attribute', async t => {
  const { document, select, action } = await setup(t);
  for (const el of document.querySelectorAll('[data-message-author-role]')) el.removeAttribute('data-message-author-role');
  await pause(150);
  await select('#p1', '重要结论'); await action('hide');
  assert.equal(document.querySelector('[data-notebook-first]').textContent, '重要结论');
});

test('article and markdown fallback works when message data attributes are absent', async t => {
  const { document, select, action } = await setup(t);
  for (const el of document.querySelectorAll('[data-message-author-role],[data-message-id],[data-testid]')) {
    el.removeAttribute('data-message-author-role'); el.removeAttribute('data-message-id'); el.removeAttribute('data-testid');
  }
  await pause(150);
  await select('#p1', '重要结论'); await action('hide');
  assert.equal(document.querySelector('[data-notebook-first]').textContent, '重要结论');
});

test('selection in a second markdown part does not fall back to the first part', async t => {
  const { window, document, select, action, network } = await setup(t);
  const extra = document.createElement('div'); extra.className = 'markdown';
  extra.innerHTML = '<p id="second-part">另一块正文也需要可以高亮。</p>';
  document.querySelector('[data-message-id="assistant-1"]').append(extra); await pause(150);
  await select('#second-part', '需要可以高亮'); await action('highlight');
  const saved = network.data()['notebook:conversation:/c/notebook-test'];
  assert.equal(saved.marks.length, 1);
  assert.equal(saved.marks[0].quote, '需要可以高亮');
  assert.equal(window.getSelection().toString(), '需要可以高亮');
});

test('a second deliberate selection works immediately after a mark', async t => {
  const { window, select, action } = await setup(t);
  await select('#p1', '重要结论'); await action('highlight');
  await select('#p3', '不需要的信息'); await action('highlight');
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 2);
});

test('another page extension cannot clear a new selection by bubbling scroll events', async t => {
  const { window, document, select, root } = await setup(t);
  await select('#p1', '重要结论');
  document.dispatchEvent(new window.Event('scroll')); await pause(90);
  assert.equal(root().querySelector('.toolbar').hidden, false);
});

test('an accessibility-hidden background remains selectable when it is visually visible', async t => {
  const { document, select, action } = await setup(t);
  document.querySelector('main').setAttribute('aria-hidden', 'true');
  await select('#p1', '重要结论'); await action('hide');
  assert.equal(document.querySelector('[data-notebook-first]').textContent, '重要结论');
});

test('the page has no permanent corner controls and the selection toolbar dismisses', async t => {
  const { window, document, root, select } = await setup(t);
  assert.equal(root().querySelector('.dock'), null);
  assert.equal(root().querySelector('[data-action="show-selection"]'), null);
  assert.equal(root().querySelector('[data-action="toggle"]'), null);
  assert.equal(root().querySelector('.toolbar').hidden, true);
  await select('#p1', '重要结论');
  window.getSelection().removeAllRanges();
  document.dispatchEvent(new window.Event('selectionchange')); await pause(70);
  assert.equal(root().querySelector('.toolbar').hidden, true);
});

test('plain semantic articles remain editable without message or markdown classes', async t => {
  const { document, select, action } = await setup(t);
  for (const el of document.querySelectorAll('[data-message-author-role],[data-message-id],[data-testid],.markdown')) {
    el.removeAttribute('data-message-author-role'); el.removeAttribute('data-message-id'); el.removeAttribute('data-testid');
    if (el.classList.contains('markdown')) el.classList.remove('markdown');
  }
  await pause(150);
  await select('#p1', '重要结论'); await action('hide');
  assert.equal(document.querySelector('[data-notebook-first]').textContent, '重要结论');
});

test('native handlers installed first cannot swallow both selectionchange and mouseup', async t => {
  const { window, select, action } = await setup(t, transport(), 'native-events', undefined, window => {
    window.document.addEventListener('selectionchange', event => event.stopImmediatePropagation());
    window.document.querySelector('main').addEventListener('mouseup', event => event.stopPropagation());
  });
  await select('#p1', '重要结论'); await action('highlight');
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 1);
});

test('selectable text needs no recognized message, article or markdown container', async t => {
  const { document, select, action, window } = await setup(t);
  const section = document.createElement('section'); section.id = 'unclassified';
  section.textContent = '这段文字没有任何消息结构标记。';
  document.body.append(section);
  await select('#unclassified', '没有任何消息结构标记'); await action('highlight');
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 1);
});

test('link icons do not disqualify a range; hiding and undo also restore the icon', async t => {
  const { document, select, action } = await setup(t);
  const p = document.createElement('p'); p.id = 'icon-paragraph';
  p.innerHTML = '公开链接：<a href="#destination"><img id="inline-icon" width="16" height="16" alt="">项目仓库</a>。';
  document.querySelector('.markdown').append(p); await pause(150);
  const before = p.innerHTML, icon = document.querySelector('#inline-icon');
  await select('#icon-paragraph', '公开链接：项目仓库。'); await action('hide');
  assert.equal(document.querySelector('#inline-icon'), icon);
  assert.ok(icon.hasAttribute('data-notebook-asset-hidden'));
  await action('undo'); assert.equal(p.innerHTML, before);
});

test('visible formula text and code are eligible native text selections', async t => {
  const { document, select, action, window } = await setup(t);
  const formula = document.createElement('span'); formula.className = 'katex';
  formula.innerHTML = '<span class="katex-mathml" style="display:none">x^2</span><span id="formula-text">x²</span>';
  document.querySelector('#p1').append(formula); await pause(150);
  await select('#formula-text', 'x²'); await action('highlight');
  await select('#code', 'const answer = 42;'); await action('highlight');
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 2);
});

test('the floating toolbar sits next to the native Ask ChatGPT control when present', async t => {
  const { window, document, select, root } = await setup(t);
  const ask = document.createElement('button'); ask.textContent = 'Ask ChatGPT';
  ask.getBoundingClientRect = () => ({left:140,right:260,top:80,bottom:116,width:120,height:36});
  document.body.append(ask);
  await select('#p1', '重要结论');
  const bar = root().querySelector('.toolbar');
  assert.ok(parseFloat(bar.style.left) >= 260, 'toolbar follows native menu rather than the viewport corner');
  assert.equal(parseFloat(bar.style.top), 80);
  assert.equal(window.getSelection().toString(), '重要结论');
});

test('existing v0.1.1 message anchors still render after switching to page-wide selections', async t => {
  const network = transport(), seed = network.chromeFor('seed');
  await seed.storage.local.set({ 'notebook:conversation:/c/notebook-test': { marks: [{
    id: 'legacy-mark', type: 'highlight', messageKey: 'id:assistant-1', start: 3, end: 7,
    quote: '重要结论', prefix: '保留', suffix: '，隐藏重复废话，让原生评论照常使用。',
  }], history: [] } });
  network.detach('seed');
  const { window } = await setup(t, network);
  const ranges = [...window.CSS.highlights.get('chat-notebook-yellow')];
  assert.equal(ranges.length, 1); assert.equal(ranges[0].toString(), '重要结论');
});

test('overlapping hides combine visually and unfolding restores the complete original', async t => {
  const { document, select, action } = await setup(t);
  const p = document.querySelector('#p1'), original = p.innerHTML;
  await select('#p1', '重要结论'); await action('hide');
  await select('#p1', '保留重要结论，隐藏重复废话，让原生评论照常使用。'); await action('hide');
  assert.equal(document.querySelectorAll('[data-notebook-first]').length, 1);
  document.querySelector('[data-notebook-first]').click(); await pause(170);
  assert.equal(p.innerHTML, original);
});

test('a new chat does not need a generated conversation URL before marking', async t => {
  const { window, select, action } = await setup(t, transport(), 'new-chat', 'https://chatgpt.com/');
  await select('#p1', '重要结论'); await action('highlight');
  assert.equal(window.CSS.highlights.get('chat-notebook-yellow').size, 1);
});

test('opening an unrelated native popover does not replace the browser selection range', async t => {
  const { window, document, select } = await setup(t);
  await select('#p1', '重要结论');
  const range = window.getSelection().getRangeAt(0);
  document.body.append(document.createElement('div')); await pause(250);
  assert.ok(window.getSelection().getRangeAt(0) === range, 'native selection range identity survives');
});

test('Escape dismisses the selection menu until a new selection gesture', async t => {
  const { window, document, select, root } = await setup(t);
  await select('#p1', '重要结论');
  document.dispatchEvent(new window.KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
  document.body.append(document.createElement('div')); await pause(300);
  assert.equal(root().querySelector('.toolbar').hidden, true);
  await select('#p3', '不需要的信息');
  assert.equal(root().querySelector('.toolbar').hidden, false);
});

test('an already open toolbar does not chase a moving native selection popup', async t => {
  const { window, document, select, root } = await setup(t);
  let x = 140;
  const ask = document.createElement('button'); ask.textContent = 'Ask ChatGPT';
  ask.getBoundingClientRect = () => ({ left:x, right:x+120, top:80, bottom:116, width:120, height:36 });
  document.body.append(ask);
  await select('#p1', '重要结论');
  const initial = [root().querySelector('.toolbar').style.left, root().querySelector('.toolbar').style.top];
  x = 440;
  document.body.append(document.createElement('div'));
  document.dispatchEvent(new window.Event('selectionchange')); await pause(250);
  assert.deepEqual([root().querySelector('.toolbar').style.left, root().querySelector('.toolbar').style.top], initial);
});

test('native document capture handlers do not steal a toolbar click or clear its action', async t => {
  const { window, document, select, root, network } = await setup(t, transport(), 'capture-click', undefined, window => {
    window.nativeOutsideCalls = 0;
    window.document.addEventListener('pointerdown', () => {
      window.nativeOutsideCalls++;
      window.getSelection().removeAllRanges(); window.document.querySelector('textarea').focus();
    }, true);
  });
  await select('#p1', '重要结论');
  const button = root().querySelector('[data-action="highlight"]');
  button.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles:true, composed:true, button:0 }));
  button.dispatchEvent(new window.MouseEvent('pointerup', { bubbles:true, composed:true, button:0 }));
  button.click(); await pause(250);
  assert.equal(window.nativeOutsideCalls, 0);
  assert.equal(network.data()['notebook:conversation:/c/notebook-test']?.marks.length, 1);
  document.querySelector('#native-comment').dispatchEvent(new window.MouseEvent('pointerdown', { bubbles:true, composed:true }));
  assert.equal(window.nativeOutsideCalls, 1, 'native interactions outside our UI still reach their handlers');
});

test('image dialogs do not trigger automatic reconstruction of existing hidden text', async t => {
  const { window, document, select, action } = await setup(t);
  await select('#p1', '重要结论'); await action('hide');
  const marker = document.querySelector('[data-notebook-first]');
  const dialog = document.createElement('div'); dialog.setAttribute('role','dialog'); dialog.setAttribute('aria-modal','true');
  dialog.innerHTML = '<img alt="图片预览"><button>关闭图片</button><p>原生查看器正在加载。</p>';
  const before = dialog.innerHTML; document.body.append(dialog); await pause(250);
  assert.ok(document.querySelector('[data-notebook-first]') === marker, 'native dialog opening must not rewrite the reading DOM');
  assert.equal(dialog.innerHTML, before);
  dialog.remove(); await pause(250);
  assert.ok(document.querySelector('[data-notebook-first]'));
  await action('toggle');
  assert.equal(document.querySelector('#p1').textContent, '保留重要结论，隐藏重复废话，让原生评论照常使用。');
  assert.equal(window.CSS.highlights.has('chat-notebook-yellow'), false);
});

test('an image viewer does not inherit an old selection menu from the page behind it', async t => {
  const { document, select, root } = await setup(t);
  await select('#p1', '重要结论');
  const dialog = document.createElement('div'); dialog.setAttribute('role','dialog'); dialog.setAttribute('aria-modal','true');
  dialog.textContent = '原生图片查看器'; document.body.append(dialog); await pause(250);
  assert.equal(root().querySelector('.toolbar').hidden, true);
});
