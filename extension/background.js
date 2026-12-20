/* Serialize local edits, including edits from two tabs of the same chat. */
let queue = Promise.resolve();
chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (request?.kind !== 'notebook:mutate') return;
  const task = queue.then(async () => {
    const { key, operation } = request;
    if (key === 'notebook:settings' && operation.type === 'toggle') {
      const saved = (await chrome.storage.local.get(key))[key] || { enabled: true };
      const value = { enabled: !saved.enabled };
      await chrome.storage.local.set({ [key]: value });
      return value;
    }
    if (!key?.startsWith('notebook:conversation:') || !operation) throw new Error('无效操作');
    const saved = (await chrome.storage.local.get(key))[key] || { marks: [], history: [] };
    const value = structuredClone(saved);
    value.history ||= [];
    if (operation.type === 'add') {
      const mark = operation.mark;
      if (!mark || !['highlight', 'hide'].includes(mark.type) || typeof mark.quote !== 'string') throw new Error('无效标记');
      value.marks.push(mark);
      value.history.push({ type: 'delete', ids: [mark.id] });
    } else if (operation.type === 'remove') {
      const ids = new Set(operation.ids || []);
      const removed = value.marks.filter(m => ids.has(m.id));
      value.marks = value.marks.filter(m => !ids.has(m.id));
      if (removed.length) value.history.push({ type: 'insert', marks: removed });
    } else if (operation.type === 'clear') {
      if (value.marks.length) value.history.push({ type: 'insert', marks: value.marks });
      value.marks = [];
    } else if (operation.type === 'undo') {
      const previous = value.history.pop();
      if (previous?.type === 'delete') value.marks = value.marks.filter(m => !previous.ids.includes(m.id));
      if (previous?.type === 'insert') value.marks.push(...previous.marks.filter(m => !value.marks.some(x => x.id === m.id)));
    } else throw new Error('未知操作');
    value.history = value.history.slice(-100);
    value.version = 1;
    await chrome.storage.local.set({ [key]: value });
    return value;
  });
  queue = task.catch(() => {});
  task.then(value => reply({ ok: true, value }), error => reply({ ok: false, error: error.message }));
  return true;
});

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'toggle-notebook') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try { await chrome.tabs.sendMessage(tab.id, { kind: 'notebook:toggle' }); }
  catch { /* A non-ChatGPT tab or a tab opened before installation. */ }
});
