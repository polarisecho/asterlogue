const $ = selector => document.querySelector(selector);
async function requestJSON(path, method) {
  const response = await fetch(path, { method });
  if (!response.ok) throw Error('HTTP ' + response.status);
  return response.json();
}

let scanView = null;
let scanPoll = null;
let scanRequest = 0;
async function refreshArchiveScan(method = 'GET') {
  if (scanPoll) clearTimeout(scanPoll);
  const request = ++scanRequest;
  try {
    const view = await requestJSON('/api/archive-scan', method);
    if (request !== scanRequest) return;
    scanView = view;
    const { conversations, state, current, error } = scanView;
    if (!conversations.length) {
      $('#archive-scan-control').disabled = true;
      $('#archive-scan-status').textContent = '没有可扫描的 ChatGPT 对话。';
      return;
    }
    const control = $('#archive-scan-control');
    const finished = conversations.every(row => row.finished >= row.total);
    control.textContent = state === 'running' ? '本轮后暂停' :
      state === 'pausing' ? '正在暂停' : finished ? '已完成' : state === 'idle' && !conversations.some(row => row.finished) ? '开始扫描' : '继续扫描';
    control.disabled = state === 'pausing' || finished;
    const rows = $('#archive-scan-queue');
    rows.replaceChildren(...conversations.map(row => {
      const item = document.createElement('div');
      item.className = 'scan-rounds';
      const bar = document.createElement('progress');
      bar.max = row.total;
      bar.value = row.finished;
      bar.setAttribute('aria-label', row.title);
      item.append(row.title + ' ' + row.finished + '/' + row.total +
        (row.failed ? ' · 失败 ' + row.failed : ''), bar);
      return item;
    }));
    $('#archive-scan-status').textContent = error || (
      current ? current.title + ' · ' + current.at + (state === 'pausing' ? ' · 本轮结束后暂停' :
        current.attempt > 1 ? ' · 重试 ' + current.attempt : ' · 整理中') :
      finished ? '全部回合已处理' : state === 'paused' ? '已暂停，可继续处理待整理回合' : '');
  } catch (error) {
    if (request === scanRequest) {
      $('#archive-scan-status').textContent = method === 'GET' ? '读取进度失败，刷新页面可重试。' : '操作失败，请稍后重试。';
      $('#archive-scan-control').disabled = false;
    }
  } finally {
    if (request === scanRequest && scanView?.conversations.length && ['running', 'pausing'].includes(scanView.state)) {
      scanPoll = setTimeout(refreshArchiveScan, 2500);
    }
  }
}

$('#archive-scan-control').addEventListener('click', ev => {
  ev.currentTarget.disabled = true;
  void refreshArchiveScan(scanView?.state === 'running' ? 'PATCH' : 'POST');
});

void refreshArchiveScan();
