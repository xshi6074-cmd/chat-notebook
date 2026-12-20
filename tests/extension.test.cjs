const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const extension = path.resolve(__dirname, '../extension');
const fixture = fs.readFileSync(path.join(__dirname, 'fixture.html'), 'utf8');
let context, page, worker, original, temp;
const ui = () => page.locator('#chat-notebook-root');
async function select(selector, quote, occurrence = 0) {
  await page.locator(selector).evaluate((element, { quote, occurrence }) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes = []; let node, text = '';
    while ((node = walker.nextNode())) { nodes.push({ node, start: text.length }); text += node.data; }
    let start = -1, from = 0;
    for (let i = 0; i <= occurrence; i++) { start = text.indexOf(quote, from); from = start + quote.length; }
    if (start < 0) throw new Error(`Missing selection: ${quote}`);
    const end = start + quote.length;
    const first = nodes.find(n => start >= n.start && start < n.start + n.node.length);
    const last = nodes.find(n => end > n.start && end <= n.start + n.node.length);
    const range = document.createRange(); range.setStart(first.node, start - first.start); range.setEnd(last.node, end - last.start);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }, { quote, occurrence });
  await ui().locator('[data-action="highlight"]').waitFor({ state: 'visible' });
}
async function status() {
  return worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
    return chrome.tabs.sendMessage(tabs[0].id, { kind: 'notebook:status' });
  });
}
async function eventually(check, message) {
  const deadline = Date.now() + 5000;
  do { if (await check()) return; await page.waitForTimeout(30); } while (Date.now() < deadline);
  assert.fail(message);
}
async function action(name) {
  const before = JSON.stringify(await marks());
  await ui().locator(`[data-action="${name}"]`).click();
  if (['highlight', 'hide', 'undo', 'toggle', 'remove'].includes(name)) {
    await eventually(async () => JSON.stringify(await marks()) !== before && !(await status()).busy, `Action ${name} completes and persists`);
  }
}
async function marks() { return worker.evaluate(async () => (await chrome.storage.local.get(null))); }
async function reset() {
  await worker.evaluate(() => chrome.storage.local.clear());
  await page.goto('https://chatgpt.com/c/notebook-test');
  await ui().waitFor();
  await page.waitForTimeout(100);
}
async function toggleFromExtension() {
  await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
    return chrome.tabs.sendMessage(tabs[0].id, { kind: 'notebook:toggle' });
  });
}

test('Notebook browser extension behavior', async t => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-tests-'));
  context = await chromium.launchPersistentContext(temp, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }), headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--no-sandbox', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    viewport: { width: 1280, height: 1000 },
  });
  t.after(async () => { await context.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  context.setDefaultTimeout(5000);
  await context.route('https://chatgpt.com/**', r => r.fulfill({ contentType: 'text/html', body: fixture }));
  worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await reset();
  original = await page.locator('[data-message-id="assistant-1"] .markdown').innerHTML();

  await t.test('highlight leaves original markup and native selection/comment intact', async () => {
    await select('#p1', '重要结论');
    await page.locator('#native-comment').click();
    assert.equal(await page.locator('#native-result').textContent(), '重要结论');
    await select('#p1', '重要结论'); await action('highlight');
    assert.equal(await page.evaluate(() => CSS.highlights.get('chat-notebook-yellow')?.size), 1);
    assert.equal(await page.locator('[data-message-id="assistant-1"] .markdown').innerHTML(), original);
    await page.locator('textarea').fill('原生输入仍然工作');
    assert.equal(await page.locator('textarea').inputValue(), '原生输入仍然工作');
  });

  await t.test('first real mouse drag exposes a clickable toolbar above the selection', async () => {
    await reset();
    const box = await page.locator('#p1').boundingBox();
    await page.mouse.move(box.x + 3, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 170, box.y + box.height / 2, { steps: 12 });
    await page.mouse.up();
    await ui().locator('[data-action="highlight"]').waitFor({ state: 'visible' });
    assert.ok((await page.evaluate(() => getSelection().toString())).length > 0);
    await action('highlight');
    assert.equal(await page.evaluate(() => CSS.highlights.get('chat-notebook-yellow')?.size), 1);
  });

  await t.test('body selection survives retained composer focus, native event handlers and accessibility hiding', async () => {
    await reset();
    await page.evaluate(() => {
      document.querySelector('textarea').focus();
      document.querySelector('main').setAttribute('aria-hidden', 'true');
      document.querySelector('main').addEventListener('mouseup', event => event.stopPropagation());
    });
    await select('#p1', '重要结论'); await action('hide');
    assert.equal(await page.locator('[data-notebook-first]').textContent(), '重要结论');
  });

  await t.test('message containers without author attributes and multiple markdown parts remain selectable', async () => {
    await reset();
    await page.evaluate(() => {
      for (const node of document.querySelectorAll('[data-message-author-role]')) node.removeAttribute('data-message-author-role');
      const part = document.createElement('div'); part.className = 'markdown';
      part.innerHTML = '<p id="extra-part">这是一块新的正文。</p>';
      document.querySelector('[data-message-id="assistant-1"]').append(part);
    });
    await select('#extra-part', '新的正文'); await action('highlight');
    assert.equal(await page.evaluate(() => CSS.highlights.get('chat-notebook-yellow')?.size), 1);
  });

  await t.test('hide collapses text, preserves original text, and unfolds on click', async () => {
    await reset();
    const before = await page.locator('#p1').textContent();
    await select('#p1', '隐藏重复废话'); await action('hide');
    await page.locator('[data-notebook-first]').waitFor();
    assert.equal(await page.locator('#p1').textContent(), before);
    assert.equal(await page.locator('[data-notebook-first]').getAttribute('role'), 'button');
    const rect = await page.locator('[data-notebook-first]').boundingBox();
    assert.ok(rect.width > 5 && rect.width < 60);
    await select('#p1', '原生评论');
    await page.locator('#native-comment').click();
    assert.equal(await page.locator('#native-result').textContent(), '原生评论');
    await page.locator('[data-notebook-first]').click();
    assert.equal(await page.locator('[data-notebook-hidden]').count(), 0);
  });

  await t.test('multi-node hide, undo and OFF restore exact original markup and links', async () => {
    await reset();
    await select('#p2', '跨过加粗文字和原生链接'); await action('hide');
    assert.ok(await page.locator('[data-notebook-hidden]').count() >= 4);
    await action('undo');
    assert.equal(await page.locator('[data-message-id="assistant-1"] .markdown').innerHTML(), original);
    await select('#p2', '加粗文字'); await action('hide');
    await action('toggle');
    assert.equal(await ui().count(), 0);
    assert.equal(await page.locator('[data-message-id="assistant-1"] .markdown').innerHTML(), original);
    assert.equal(await page.locator('style[data-notebook-style]').count(), 0);
    assert.equal(await page.evaluate(() => CSS.highlights.has('chat-notebook-yellow')), false);
    await page.locator('#native-link').click();
    assert.ok(page.url().endsWith('#destination'));
    await toggleFromExtension(); await ui().waitFor();
    assert.equal(await page.locator('[data-notebook-hidden]').count(), 1);
  });

  await t.test('refresh restores marks; repeated text anchors the chosen occurrence', async () => {
    await reset();
    await select('#p5', '重复词', 1); await action('hide');
    await page.waitForTimeout(150);
    await page.reload(); await ui().waitFor();
    await page.locator('[data-notebook-first]').waitFor();
    const content = await page.locator('#p5').evaluate(p => [...p.childNodes].map(n => n.nodeType === 3 ? n.data : `[${n.textContent}]`).join(''));
    assert.equal(content, '重复词，[重复词]，重复词。');
    assert.ok(Object.keys(await marks()).some(k => k.startsWith('notebook:conversation:')));
  });

  await t.test('SPA navigation isolates conversations and reattaches on return', async () => {
    await reset(); await select('#p1', '重复废话'); await action('hide');
    await page.evaluate(() => window.navigateConversation('/c/another-chat'));
    await page.waitForTimeout(950);
    assert.equal(await page.locator('[data-notebook-hidden]').count(), 0);
    await page.evaluate(() => window.navigateConversation('/c/notebook-test'));
    await page.locator('[data-notebook-first]').waitFor();
  });

  await t.test('host rerender preserves its new text and reapplies only valid anchors', async () => {
    await reset(); await select('#p1', '重要结论'); await action('hide');
    await page.locator('#p1').evaluate(p => p.textContent = '更新后的内容：保留重要结论，隐藏重复废话，让原生评论照常使用。');
    await page.locator('[data-notebook-first]').waitFor();
    assert.equal(await page.locator('#p1').textContent(), '更新后的内容：保留重要结论，隐藏重复废话，让原生评论照常使用。');
    await page.locator('#p1').evaluate(p => p.textContent = '模型已经改写了整句。');
    await page.waitForTimeout(350);
    assert.equal(await page.locator('[data-notebook-hidden]').count(), 0);
    assert.equal(await page.locator('#p1').textContent(), '模型已经改写了整句。');
  });

  await t.test('input selection and cross-message selection never offer editing actions', async () => {
    await reset();
    await page.locator('textarea').fill('输入框内容');
    await page.locator('textarea').evaluate(e => { e.focus(); e.select(); document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); });
    await page.waitForTimeout(120);
    assert.equal(await ui().locator('[data-action="hide"]').isVisible(), false);
    await page.evaluate(() => {
      const r = document.createRange(); r.setStart(document.querySelector('[data-message-id="user-1"] .whitespace-pre-wrap').firstChild, 0); r.setEnd(document.querySelector('#p1').firstChild, 4);
      getSelection().removeAllRanges();getSelection().addRange(r);document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
    });
    await page.waitForTimeout(120);
    assert.equal(await ui().locator('[data-action="hide"]').isVisible(), false);
  });
  assert.deepEqual(errors, []);
});
