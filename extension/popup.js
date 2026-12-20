'use strict';
let tabId;
const $ = id => document.getElementById(id);
async function send(kind) {
  if (!tabId) throw new Error('请先打开 ChatGPT 对话，安装后需要刷新已有页面。');
  return chrome.tabs.sendMessage(tabId, { kind });
}
async function refresh() {
  try {
    const status = await send('notebook:status');
    $('toggle').disabled = false;
    $('toggle').classList.toggle('on', status.enabled);
    $('toggle-label').textContent = status.enabled ? '笔记模式已开启' : '原生界面 · 点击开启';
    $('toggle').setAttribute('aria-pressed', String(status.enabled));
    $('undo').disabled = !status.canUndo;
    $('clear').disabled = !status.count;
    $('status').textContent = `本对话 ${status.count} 处标记 · 仅保存在此浏览器`;
    const diagnostic = status.diagnostics || {};
    $('diagnostics').textContent = [
      `版本：${status.version || '0.1.0'}`,
      `定位方式：${diagnostic.scope === 'native-selection' ? '浏览器选区' : '旧版消息定位'}`,
      `选中文字：${diagnostic.selectionLength ?? '未知'} 字`,
      `浮条可见：${diagnostic.toolbarVisible ? '是' : '否'}`,
      `输入框焦点：${diagnostic.composerFocused ? '是' : '否'}`,
    ].join('\n');
  } catch {
    $('toggle').disabled = true;
    $('toggle-label').textContent = '请打开 ChatGPT 网页';
    $('status').textContent = '刚安装？刷新 ChatGPT 页面后即可使用。';
  }
}
for (const [id, kind] of [['toggle', 'notebook:toggle'], ['undo', 'notebook:undo'], ['clear', 'notebook:clear']]) {
  $(id).addEventListener('click', async () => {
    if (id === 'clear' && !confirm('清除本对话的全部标记？之后仍可撤销。')) return;
    $(id).disabled = true;
    try {
      const response = await send(kind);
      if (!response?.ok) throw new Error('操作失败，请回到页面查看提示。');
      await refresh();
    } catch (error) { $('status').textContent = error.message; $(id).disabled = false; }
  });
}
$('export').addEventListener('click', async () => {
  try {
    const saved = await chrome.storage.local.get(null);
    const conversations = Object.fromEntries(Object.entries(saved).filter(([key]) => key.startsWith('notebook:conversation:')));
    const blob = new Blob([JSON.stringify({ format: 'chat-notebook', version: 1, exportedAt: new Date().toISOString(), conversations }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = `chat-notebook-${new Date().toISOString().slice(0, 10)}.json`;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    $('status').textContent = '已导出本机整理记录。';
  } catch (error) { $('status').textContent = `导出失败：${error.message}`; }
});
(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url?.startsWith('https://chatgpt.com/')) tabId = tab.id;
  await refresh();
})();
