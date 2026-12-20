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

async function setup(t, network = transport(), id = 'page', url = 'https://chatgpt.com/c/notebook-test') {
  const { Window } = await import('happy-dom');
  const window = new Window({ url, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.write(fixture);
  window.chrome = network.chromeFor(id);
  Object.defineProperty(window, 'CSS', { value: { highlights: new Map() }, configurable: true });
  window.Highlight = class Highlight extends Set { constructor(...ranges) { super(ranges); } };
  // The DOM model has no layout. These rectangles enable the selection toolbar only.
  window.Range.prototype.getClientRects = () => [{ left: 100, right: 240, top: 100, bottom: 125, width: 140, height: 25 }];
  window.Range.prototype.getBoundingClientRect = () => ({ left: 100, right: 240, top: 100, bottom: 125, width: 140, height: 25 });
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
    document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    // Plugin actions deliberately suppress stale selection events briefly.
    await pause(560);
    document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    await pause(70);
    assert.equal(root().querySelector('.toolbar').hidden, false);
  }
  async function action(name) { root().querySelector(`[data-action="${name}"]`).click(); await pause(170); }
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

test('cross-message selection offers no tools; original text remains untouched', async t => {
  const { window, document, root } = await setup(t);
  const range = document.createRange();
  range.setStart(document.querySelector('.whitespace-pre-wrap').firstChild, 0);
  range.setEnd(document.querySelector('#p1').firstChild, 4);
  window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
  document.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true })); await pause(100);
  assert.equal(root().querySelector('.toolbar').hidden, true);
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
