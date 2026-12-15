/* longtest 网页：免构建。SSE 流式渲染 + 档案检索 + 出处（[m:id]）点击看原话。 */
const $ = sel => document.querySelector(sel);
const messagesEl = $('#messages');
const input = $('#input');
const statusEl = $('#status');
let streaming = false;
let conversations = [];
let selected = null;
let loadingConversation = false;
let savingConversation = false;
let searchRequest = 0;
let searchLayer = 'l0';
let searchPage = null;
let modelWindow = null;
let turnStats = null;
const pageSize = 12;

function readLayout(key, fallback) {
  try {
    const value = localStorage.getItem('asterlogue.layout.' + key);
    return value === null ? fallback : value === 'true';
  } catch {
    return fallback;
  }
}

function writeLayout(key, value) {
  try { localStorage.setItem('asterlogue.layout.' + key, String(value)); } catch { /* Layout still works in this tab. */ }
}

const wideScreen = window.matchMedia('(min-width: 760px)');
const panes = new Map();
const paneDividers = [...document.querySelectorAll('[data-resize-pane]')];
for (const button of document.querySelectorAll('[data-pane]')) {
  const id = button.dataset.pane;
  const pane = document.getElementById(id);
  panes.set(id, { button, pane });
  button.addEventListener('click', () => setPane(id, pane.hidden, true));
}

function updatePaneDividers() {
  for (const divider of paneDividers) {
    const collapsed = panes.get(divider.dataset.resizePane).pane.hidden;
    const side = divider.dataset.resizePane === 'conversations' ? '左栏' : '右栏';
    divider.hidden = !wideScreen.matches;
    divider.classList.toggle('is-collapsed', collapsed);
    divider.title = collapsed ? `向内拖动展开${side}` : `拖动调整${side}宽度`;
    divider.setAttribute('aria-label', divider.title);
  }
}

for (const divider of paneDividers) {
  const { pane } = panes.get(divider.dataset.resizePane);
  const storageKey = 'asterlogue.layout.' + pane.id + '.width';
  const direction = pane.id === 'conversations' ? 1 : -1;
  const reopenDistance = 40;
  try {
    const savedWidth = Number(localStorage.getItem(storageKey));
    if (savedWidth > 0 && Number.isFinite(savedWidth)) pane.style.setProperty('--pane-width', `${savedWidth}px`);
  } catch { /* Session-only layout. */ }

  function setWidth(width) {
    const chat = $('#chat');
    const available = pane.getBoundingClientRect().width + chat.getBoundingClientRect().width - parseFloat(getComputedStyle(chat).minWidth);
    const minimum = parseFloat(getComputedStyle(pane).minWidth);
    pane.style.setProperty('--pane-width', `${Math.round(Math.max(minimum, Math.min(width, available)))}px`);
  }
  function rememberWidth() {
    if (divider.hidden || pane.hidden) return;
    try { localStorage.setItem(storageKey, String(Math.round(pane.getBoundingClientRect().width))); } catch { /* Session-only layout. */ }
  }
  let drag;
  divider.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || drag) return;
    ev.preventDefault();
    divider.setPointerCapture(ev.pointerId);
    drag = { id: ev.pointerId, x: ev.clientX, width: pane.getBoundingClientRect().width,
      fromEdge: pane.hidden, previousWidth: pane.style.getPropertyValue('--pane-width') };
    divider.classList.add('dragging');
    document.body.classList.add('resizing-pane');
  });
  divider.addEventListener('pointermove', ev => {
    if (drag?.id !== ev.pointerId || divider.hidden) return;
    const width = drag.width + direction * (ev.clientX - drag.x);
    const minimum = parseFloat(getComputedStyle(pane).minWidth);
    const hideBelow = drag.fromEdge ? 18 : minimum - 40;
    const showAbove = drag.fromEdge ? reopenDistance : minimum - 16;
    if (pane.hidden) {
      if (width < showAbove) return;
      setPane(pane.id, true);
    } else if (width < hideBelow) {
      if (drag.previousWidth) pane.style.setProperty('--pane-width', drag.previousWidth);
      else pane.style.removeProperty('--pane-width');
      setPane(pane.id, false);
      return;
    }
    setWidth(width);
  });
  divider.addEventListener('lostpointercapture', () => {
    drag = undefined;
    divider.classList.remove('dragging');
    document.body.classList.remove('resizing-pane');
    rememberWidth();
  });
  divider.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      setPane(pane.id, pane.hidden);
      return;
    }
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    const delta = direction * (ev.key === 'ArrowRight' ? 16 : -16);
    if (pane.hidden) {
      if (delta > 0) setPane(pane.id, true);
      return;
    }
    const width = pane.getBoundingClientRect().width;
    if (delta < 0 && width <= parseFloat(getComputedStyle(pane).minWidth)) {
      setPane(pane.id, false);
      return;
    }
    setWidth(width + delta);
    rememberWidth();
  });
}

function setPane(id, open, focus = false) {
  for (const [key, { pane, button }] of panes) {
    if (id !== key && (wideScreen.matches || !open)) continue;
    if (id !== key && !wideScreen.matches && open) {
      pane.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      continue;
    }
    pane.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (wideScreen.matches) writeLayout(id, open);
    else if (focus) (open ? pane : button).focus({ preventScroll: true });
  }
  $('#chat').inert = !wideScreen.matches && [...panes.values()].some(({ pane }) => !pane.hidden);
  updatePaneDividers();
}

function resetPanes() {
  for (const [id, { pane, button }] of panes) {
    const open = wideScreen.matches && readLayout(id, true);
    pane.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  }
  $('#chat').inert = false;
  updatePaneDividers();
}
resetPanes();
wideScreen.addEventListener('change', resetPanes);

for (const button of document.querySelectorAll('[data-close-pane]')) {
  button.addEventListener('click', () => setPane(button.dataset.closePane, false, true));
}
function resizeMobileViewport() {
  const height = window.visualViewport?.height ?? window.innerHeight;
  document.documentElement.style.setProperty('--chat-viewport', height + 'px');
}
resizeMobileViewport();
window.visualViewport?.addEventListener('resize', resizeMobileViewport);
window.addEventListener('resize', resizeMobileViewport);
for (const group of document.querySelectorAll('.conversation-group')) {
  group.open = readLayout(group.id, group.open);
  group.addEventListener('toggle', () => writeLayout(group.id, group.open));
}

async function requestJSON(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    ...(data ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : {}),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function renderConversations() {
  const imported = $('#imported-conversation-list');
  const local = $('#local-conversation-list');
  imported.replaceChildren();
  local.replaceChildren();
  const scope = $('#search-conversation');
  const lastScope = scope.value;
  scope.replaceChildren(new Option('全部对话', ''));
  const counterpartOptions = $('#search-counterparts');
  const seenCounterparts = new Set();
  counterpartOptions.replaceChildren();
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeZone: 'Asia/Shanghai' });
  for (const convo of conversations) {
    scope.append(new Option(`${convo.number} · ${convo.title}`, convo.number));
    if (convo.counterpart && !seenCounterparts.has(convo.counterpart.toLowerCase())) {
      seenCounterparts.add(convo.counterpart.toLowerCase());
      const option = document.createElement('option');
      option.value = convo.counterpart;
      counterpartOptions.append(option);
    }
    const item = document.createElement('div');
    item.className = 'conversation-row';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'conversation-open';
    button.textContent = convo.title;
    button.setAttribute('aria-current', String(convo.id === selected?.id));
    button.disabled = streaming || savingConversation;
    const meta = document.createElement('small');
    const start = convo.firstAt ?? convo.createdAt;
    const first = start == null ? '' : date.format(start);
    const last = convo.lastAt == null ? first : date.format(convo.lastAt);
    meta.textContent = [convo.number, first && (first === last ? first : `${first}–${last}`)].filter(Boolean).join(' · ');
    button.append(meta);
    button.addEventListener('click', () => {
      if (!wideScreen.matches) setPane('conversations', false, true);
      void showConversation(convo);
    });
    item.append(button);
    if (!readOnly) {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'conversation-edit-button';
      edit.dataset.conversationEdit = convo.id;
      edit.title = '编辑或删除对话';
      edit.setAttribute('aria-label', `编辑 ${convo.title}`);
      edit.setAttribute('aria-haspopup', 'dialog');
      edit.textContent = '✎';
      edit.disabled = button.disabled;
      edit.addEventListener('click', () => openConversationEdit(convo));
      item.append(edit);
    }
    // 导入档案用低位编号，从网页新建的对话从 101 开始。
    (Number(convo.number) < 101 ? imported : local).append(item);
  }
  for (const list of [imported, local]) {
    if (!list.childElementCount) {
      const empty = document.createElement('p');
      empty.className = 'conversation-empty';
      empty.textContent = '暂无对话';
      list.append(empty);
    }
  }
  if (Array.from(scope.options).some(option => option.value === lastScope)) scope.value = lastScope;
  $('#new-conversation').disabled = streaming || savingConversation;
}

function clearSearch() {
  searchRequest++;
  searchPage = null;
  $('#results').replaceChildren();
  $('#search-more').hidden = true;
  $('#detail').hidden = true;
}

function showMetrics(stats) {
  turnStats = stats;
  const title = $('#metrics-caption');
  const body = $('#metrics-body');
  const inlineTokens = $('#conversation-tokens');
  const inlineSpeed = $('#conversation-speed');
  body.replaceChildren();
  if (!stats) {
    title.textContent = '上下文与速度';
    inlineTokens.textContent = 'Tok —';
    inlineSpeed.textContent = '— tok/s';
    body.textContent = '生成回复后显示本轮上下文和推理速度。';
    return;
  }
  const number = new Intl.NumberFormat('zh-CN');
  const context = stats.promptTokens === null ? '上下文等候模型报告'
    : `上下文 ${number.format(stats.promptTokens)}${modelWindow ? ' / ' + number.format(modelWindow) : ''} token`;
  const speed = stats.tokensPerSecond === null ? '速度待报告'
    : `${stats.engineSpeed ? '解码' : '请求平均'} ${stats.tokensPerSecond.toFixed(1)} tok/s`;
  inlineTokens.textContent = Number.isFinite(stats.promptTokens)
    ? `Tok ${number.format(stats.promptTokens)}${modelWindow ? ' / ' + number.format(modelWindow) : ''}` : 'Tok —';
  inlineSpeed.textContent = Number.isFinite(stats.tokensPerSecond)
    ? `${stats.tokensPerSecond.toFixed(1)} tok/s` : '— tok/s';
  inlineSpeed.title = speed;
  title.textContent = `${context} · ${speed}`;
  const overview = document.createElement('p');
  overview.textContent = [
    stats.outputTokens !== null && `最后一次模型请求输出 ${number.format(stats.outputTokens)} token`,
    `工具 ${stats.toolRounds} 轮`,
    stats.durationMs > 0 && `整轮耗时 ${(stats.durationMs / 1000).toFixed(1)} 秒`,
  ].filter(Boolean).join(' · ');
  body.append(overview);
  if (stats.budget) {
    const budget = stats.budget;
    const details = document.createElement('p');
    details.textContent = [
      budget.forced ? '本轮手动压缩' : ({ dynamic: '动态分层', fixed: '固定分层', pressure: '按占用压缩' }[budget.mode] || '自动分层'),
      `首请求估算 ${number.format(budget.afterEstimate)} token`,
      budget.upper && `输入上限 ${budget.upper}%`,
      budget.rawRounds != null ? `原文 ${budget.rawRounds} 轮 · 历史 ${number.format(budget.historyTokens)} / ${number.format(budget.historyLimit)} token · 摘要 ${budget.summarized} 条` : `补回 ${budget.restored ?? 0} 轮`,
      budget.limitedResults && `${budget.limitedResults} 条搜索结果仅留在记录里`,
    ].filter(Boolean).join(' · ');
    body.append(details);
  }
  for (const [label, ids, open] of [
    [`近期原文（${number.format(stats.priorChars)} 字符）`, stats.prior, openDetail],
    ['L0 召回', stats.originals, openDetail], ['L1 召回', stats.summaries, openSummaryDetail], ['L2 召回', stats.topics, openTopicDetail],
  ]) {
    const line = document.createElement('p');
    line.textContent = `${label} · ${ids.length} 条`;
    for (const [index, id] of ids.entries()) {
      const link = document.createElement('button');
      link.type = 'button';
      link.textContent = String(index + 1);
      link.setAttribute('aria-label', `${label}第 ${index + 1} 条`);
      link.addEventListener('click', () => open(id));
      line.append(link);
    }
    body.append(line);
  }
}

const readOnly = document.body.hasAttribute('data-read-only');
const contextMenu = $('#chat-metrics');
const settingsMenu = $('#workspace-settings');
const backgroundMenu = $('#background-menu');
backgroundMenu.hidden = readOnly;
let backgroundActive = false, backgroundTimer, backgroundBusy = false;
function idleStatus() { return backgroundActive ? '整理中，可发送' : '就绪'; }
function renderBackground(data) {
  $('#bg-state').textContent = data.active ? idleStatus() : data.chats ? '前台优先' : '就绪';
  $('#bg-count').textContent = '摘要 '+data.summaries+' · 个人标签 '+data.terms;
  $('#bg-note').textContent = !data.automatic ? '自动整理已关闭' :
    '含正在处理的条目。积满 '+data.batchSize+' 个标签后分批处理，每批单独保存。';
  const queue=$('#bg-queue');
  queue.replaceChildren();
  for (const name of data.queue) {
    const chip=document.createElement('span'); chip.textContent=name; queue.append(chip);
  }
  if(data.terms>data.queue.length) queue.append('等 '+data.terms+' 个');
  if(!data.terms && !data.summaries) queue.textContent='暂无待处理任务';
  for (const [id,items] of [['#bg-current',data.tasks],['#bg-recent',data.history]]) {
    const box=$(id); box.replaceChildren();
    if(!items.length) box.textContent=id==='#bg-current'?(data.active?'正在整理归档…':'当前没有运行中的任务'):'暂无记录';
    for(const item of items) {
      const card=document.createElement('article'), details=document.createElement('small');
      const seconds=Math.max(0,Math.floor(((item.ended||data.now)-item.started)/1000));
      const duration=seconds>=60?Math.floor(seconds/60)+' 分 '+seconds%60+' 秒':seconds+' 秒';
      card.textContent=item.phase+' · '+duration;
      details.textContent=[new Date(item.started).toLocaleTimeString('zh-CN',{hour12:false}),item.detail,item.result].filter(Boolean).join(' · ');
      card.append(details);
      if(item.names.length) card.append(item.names.join('、'));
      box.append(card);
    }
  }
}
async function refreshBackground() {
  if(readOnly || backgroundBusy) return;
  clearTimeout(backgroundTimer);
  if(document.hidden) return;
  backgroundBusy=true;
  try {
    const full=backgroundMenu.open;
    const data=await requestJSON('/api/background'+(full?'':'?brief=1'));
    backgroundActive=data.active;
    backgroundMenu.toggleAttribute('data-active',backgroundActive);
    if(full) renderBackground(data);
    if(!streaming && ['就绪','整理中，可发送'].includes(statusEl.textContent)) statusEl.textContent=idleStatus();
  } catch {
    $('#bg-state').textContent='连接失败';
  } finally {
    backgroundBusy=false;
    backgroundTimer=setTimeout(refreshBackground,backgroundMenu.open || backgroundActive?1000:2500);
  }
}
backgroundMenu.addEventListener('toggle',()=>{
  if(!backgroundMenu.open) return;
  settingsMenu.open=contextMenu.open=false;
  void refreshBackground();
});
document.addEventListener('visibilitychange',refreshBackground);
window.addEventListener('load',refreshBackground);
const compactButton = $('#compact-next');
const inlineMetrics = $('#conversation-metrics');
const composerTools = $('#composer-tools');
const memorySlider = $('#memory-strength');
const memoryHints = ['需要关键背景时再查档', '遇到模糊指代或旧事时查档', '主动查找旧讨论，核对关键原文', '跨对话核对相关记录，可能更耗时'];
function renderMemoryStrength(value) {
  const enabled = $('#conversation-memory-search').checked;
  memorySlider.value = String(value ?? 1);
  memorySlider.disabled = readOnly || savingConversation || !enabled;
  const level = memorySlider.valueAsNumber;
  document.querySelectorAll('.memory-stops span').forEach((stop, i) => {
    stop.classList.toggle('current', i === level);
    if (i === level) memorySlider.setAttribute('aria-valuetext', stop.textContent);
  });
  $('#memory-hint').textContent = enabled ? memoryHints[level] : '搜索记忆已关闭，保留当前档位';
}
memorySlider.addEventListener('input', () => renderMemoryStrength(memorySlider.valueAsNumber));
memorySlider.addEventListener('change', () => {
  void saveConversation({ memoryStrength: memorySlider.valueAsNumber });
});
const attachmentMenu = $('#attachment-menu');
const imagePicker = $('#image-picker');
const draftImageList = $('#draft-images');
let draftImages = [];
let uploadingImages = false;
let compactSession = null;

async function uploadFiles(url, form) {
  const response = await fetch(url, { method: 'POST', body: form });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

function originalImageLink(image, label) {
  const link = document.createElement('a');
  link.href = '/api/images/' + encodeURIComponent(image.id);
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = label;
  return link;
}

function paintDraftImages() {
  draftImageList.hidden = !draftImages.length && !uploadingImages;
  draftImageList.replaceChildren();
  for (const image of draftImages) {
    const chip = document.createElement('span');
    chip.className = 'queued-image';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', '移除 ' + image.name);
    remove.addEventListener('click', () => {
      draftImages = draftImages.filter(item => item !== image);
      paintDraftImages();
    });
    chip.append(originalImageLink(image, image.name), image.error ? '识图失败' : '已识图', remove);
    draftImageList.append(chip);
  }
  if (uploadingImages) draftImageList.append('正在保存并识图…');
}

function showMessageImages(body, images) {
  for (const image of images ?? []) {
    const panel = document.createElement('details');
    panel.className = 'message-image';
    const heading = document.createElement('summary');
    heading.textContent = '图片 · ' + image.name;
    const description = document.createElement('p');
    description.textContent = image.description || `识图未完成${image.error ? ' · ' + image.error : ''}`;
    panel.append(heading, description, originalImageLink(image, '打开原图'));
    body.append(panel);
  }
}

async function attachImages(files) {
  if (!selected || readOnly || streaming || uploadingImages || loadingConversation) return;
  const images = [...files].filter(file => /^image\/(png|jpeg|webp|gif)$/.test(file.type));
  if (!images.length) { statusEl.textContent = '请选择 PNG、JPEG、WebP 或 GIF 图片'; return }
  if (draftImages.length + images.length > 8) { statusEl.textContent = '一轮最多添加 8 张图片'; return }
  const sessionId = selected.id;
  uploadingImages = true;
  $('#send').disabled = true;
  paintDraftImages();
  let status = '图片已保存';
  try {
    for (const file of images) {
      const form = new FormData();
      form.append('sessionId', sessionId);
      form.append('file', file);
      const image = await uploadFiles('/api/images', form);
      if (image.error) status = '原图已保存，模型识图失败';
      if (selected?.id === sessionId) { draftImages.push(image); paintDraftImages(); }
    }
  } catch (error) { status = '添加图片失败：' + error.message; }
  finally {
    uploadingImages = false;
    paintDraftImages();
    $('#send').disabled = streaming || loadingConversation;
    if (selected?.id === sessionId) statusEl.textContent = status;
  }
}

$('#composer-attachment').addEventListener('click', () => {
  attachmentMenu.open = false;
  if (selected && !streaming && !uploadingImages) imagePicker.click();
});
imagePicker.addEventListener('change', () => {
  const files = [...imagePicker.files];
  imagePicker.value = '';
  if (files.length) void attachImages(files);
});
const chatPane = $('#chat');
const composer = $('#composer');
chatPane.addEventListener('dragover', ev => {
  if (readOnly || !ev.dataTransfer.types.includes('Files')) return;
  ev.preventDefault();
  composer.classList.add('image-drop-target');
});
chatPane.addEventListener('dragleave', ev => {
  if (!chatPane.contains(ev.relatedTarget)) composer.classList.remove('image-drop-target');
});
chatPane.addEventListener('drop', ev => {
  if (readOnly || !ev.dataTransfer.types.includes('Files')) return;
  ev.preventDefault();
  composer.classList.remove('image-drop-target');
  void attachImages(ev.dataTransfer.files);
});
input.addEventListener('paste', ev => {
  const files = [...(ev.clipboardData?.files ?? [])].filter(file => file.type.startsWith('image/'));
  if (files.length) { ev.preventDefault(); void attachImages(files); }
});

function showCompactSelection() {
  const queued = !!selected && compactSession === selected.id;
  compactButton.setAttribute('aria-pressed', String(queued));
  compactButton.textContent = queued ? '取消下轮压缩' : '下轮压缩';
}

settingsMenu.hidden = readOnly;
compactButton.hidden = readOnly;
compactButton.addEventListener('click', () => {
  if (!selected) return;
  compactSession = compactSession === selected.id ? null : selected.id;
  showCompactSelection();
});
const settingsForm = $('#workspace-settings-form');
const settingsStatus = $('#workspace-settings-status');
let settingsRequest = 0;

function fillSettings(settings) {
  for (const [key, value] of Object.entries({
    baseUrl: settings.baseUrl, model: settings.model, identity: settings.identity, preferences: settings.preferences,
    ...settings.context,
  })) settingsForm.elements.namedItem(key).value = value;
  settingsForm.elements.apiKey.value = '';
  settingsForm.elements.apiKey.placeholder = settings.hasApiKey ? '已配置，留空保留' : '未配置';
  settingsForm.elements.clearApiKey.checked = false;
}

settingsMenu.addEventListener('toggle', async () => {
  const request = ++settingsRequest;
  if (!settingsMenu.open) return;
  backgroundMenu.open=false;
  contextMenu.open = false;
  const save = settingsForm.querySelector('button[type="submit"]');
  save.disabled = true;
  settingsStatus.textContent = '正在读取…';
  try {
    const settings = await requestJSON('/api/settings');
    if (request !== settingsRequest) return;
    fillSettings(settings);
    settingsStatus.textContent = '';
    save.disabled = false;
  } catch {
    if (request === settingsRequest) settingsStatus.textContent = '读取失败';
  }
});
inlineMetrics.addEventListener('click', event => {
  event.stopPropagation();
  composerTools.open = false;
  contextMenu.open = !contextMenu.open;
});
contextMenu.addEventListener('toggle', () => {
  inlineMetrics.setAttribute('aria-expanded', String(contextMenu.open));
  if (contextMenu.open) settingsMenu.open = backgroundMenu.open = false;
});
document.addEventListener('click', event => {
  for (const menu of [contextMenu, settingsMenu, backgroundMenu, composerTools])
    if (menu.open && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener('keydown', event => {
  const menu = [settingsMenu, contextMenu, backgroundMenu, composerTools].find(item => item.open);
  if (event.key !== 'Escape' || !menu) return;
  menu.open = false;
  menu.querySelector('summary').focus();
  event.preventDefault();
});
settingsForm.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(settingsForm);
  const save = settingsForm.querySelector('button[type="submit"]');
  save.disabled = true;
  settingsStatus.textContent = '正在保存…';
  try {
    const response = await fetch('/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: data.get('baseUrl'), model: data.get('model'), apiKey: data.get('apiKey'),
        identity: data.get('identity'), preferences: data.get('preferences'), clearApiKey: data.has('clearApiKey'),
        context: { mode: data.get('mode'), ...Object.fromEntries(['rawRounds', 'rawTokens', 'switchBelow', 'extendAbove', 'pressure', 'target', 'upper']
          .map(key => [key, Number(data.get(key))])) },
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    fillSettings(result);
    settingsStatus.textContent = '已保存';
    void requestJSON('/api/model').then(model => {
      modelWindow = model.contextWindow;
      if (turnStats) showMetrics(turnStats);
    }).catch(() => {});
  } catch (error) {
    settingsStatus.textContent = error.message || '保存失败';
  } finally {
    save.disabled = false;
  }
});

function showConversationTitle(title) {
  const heading = $('#active-conversation-title');
  heading.textContent = heading.title = title;
}

async function showConversation(convo, focusId) {
  if (streaming || savingConversation) return;
  selected = convo;
  renderMcpSwitches();
  showCompactSelection();
  loadingConversation = true;
  const address = new URL(location.href);
  address.searchParams.set('chat', convo.number);
  address.searchParams.delete('source');
  history.replaceState(null, '', address);
  renderConversations();
  if (!focusId) {
    clearSearch();
    $('#composer').reset();
    composerTools.open = false;
    attachmentMenu.open = false;
    draftImages = [];
    paintDraftImages();
  }
  $('#send').disabled = true;
  messagesEl.replaceChildren();
  showMetrics(null);
  $('#conversation-bar').hidden = false;
  showConversationTitle(convo.title);
  $('#conversation-searchable').checked = !!convo.searchable;
  $('#conversation-prefs').checked = !!convo.aiPreferences;
  $('#conversation-prefs').disabled = readOnly;
  $('#conversation-memory-search').checked = !!convo.memorySearch;
  renderMemoryStrength(convo.memoryStrength);
  $('#conversation-web-search').checked = !!convo.webSearch;
  $('#conversation-web-search').disabled = readOnly;
  $('#conversation-searchable').disabled = readOnly;
  $('#conversation-memory-search').disabled = readOnly;
  statusEl.textContent = '正在读取对话…';
  try {
    const rows = await requestJSON('/api/replay?' + new URLSearchParams({ sessionId: convo.id, recent: '50' }));
    if (selected.id !== convo.id) return;
    let pending = null;
    let calls = new Map();
    let precedingUser = null;
    let focusedMessage = null;
    for (const row of rows) {
      if (row.kind === 'tool_call') {
        calls = new Map((replayMeta(row).calls ?? []).map(call => [call.id, call.args]));
        if (row.content?.trim() || replayMeta(row).reasoning) {
          pending = addBubble('assistant', row.at, row.speaker);
          showReasoning(pending, replayMeta(row).reasoning);
          if (row.content?.trim()) {
            renderBody(pending.body, row.content);
            addMessageActions(pending, row);
          }
        }
        continue;
      }
      if (row.kind === 'tool_result') {
        pending ??= addBubble('assistant', row.at);
        appendToolResult(pending, row.tool_name, calls.get(row.call_id), row.content);
        continue;
      }
      if (row.kind !== 'msg') continue;
      pending = null;
      const bubble = addBubble(row.role, row.at, row.speaker);
      const { body } = bubble;
      body.dataset.raw = row.content;
      if (row.role === 'user') {
        const meta = replayMeta(row);
        body.textContent = meta.typedText ?? row.content;
        showMessageImages(body, meta.images);
      }
      else {
        showReasoning(bubble, replayMeta(row).reasoning);
        renderBody(body, row.content);
      }
      addMessageActions(bubble, row, precedingUser);
      if (row.role === 'user') precedingUser = row;
      if (row.id === focusId) focusedMessage = bubble.wrap;
    }
    const lastMetrics = rows.findLast(row => row.role === 'assistant' && replayMeta(row).metrics);
    if (lastMetrics) showMetrics(replayMeta(lastMetrics).metrics);
    focusedMessage?.scrollIntoView({ block: 'nearest' });
    statusEl.textContent = idleStatus();
  } catch (error) {
    if (selected.id === convo.id) statusEl.textContent = '读取对话失败：' + error.message;
  } finally {
    if (selected.id === convo.id) {
      loadingConversation = false;
      $('#send').disabled = uploadingImages;
    }
  }
}

function fmtTime(at) {
  return new Date(at).toLocaleString('zh-CN', { hourCycle: 'h23', timeZone: 'Asia/Shanghai' });
}

function atChatEnd() {
  return messagesEl.scrollHeight - messagesEl.clientHeight - messagesEl.scrollTop <= 8;
}

function showReasoning(bubble, text, live = false) {
  if (!text) return;
  if (!bubble.thought) {
    const panel = document.createElement('details');
    panel.className = 'thought';
    const title = document.createElement('summary');
    title.textContent = live ? '思考中…' : '思考过程';
    const log = document.createElement('div');
    const node = document.createTextNode('');
    log.append(node);
    panel.append(title, log);
    panel.open = live;
    bubble.body.before(panel);
    bubble.thought = { panel, title, log, node, live };
  }
  const { log, node, panel } = bubble.thought;
  const follow = live && panel.open && log.scrollHeight - log.clientHeight - log.scrollTop <= 8;
  node.appendData(text);
  if (follow) log.scrollTop = log.scrollHeight;
}

function finishReasoning(bubble) {
  const thought = bubble?.thought;
  if (!thought?.live) return;
  thought.live = false;
  thought.title.textContent = '思考过程';
  thought.panel.open = false;
}

function addBubble(role, time, speaker, anchor) {
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + role;
  const head = document.createElement('div');
  head.className = 'meta';
  head.textContent = (role === 'user' ? '我' : speaker || '助手') + (time ? ' · ' + fmtTime(time) : '');
  const body = document.createElement('div');
  body.className = 'body';
  const toolLog = document.createElement('details');
  toolLog.className = 'tool-log';
  toolLog.hidden = true;
  const toolLogTitle = document.createElement('summary');
  toolLog.append(toolLogTitle);
  wrap.append(head, body, toolLog);
  messagesEl.insertBefore(wrap, anchor ?? null);
  if (!anchor && (!streaming || role === 'user')) messagesEl.scrollTop = messagesEl.scrollHeight;
  return { wrap, body, toolLog, toolLogTitle, head };
}

const actionPaths = {
  copy: 'M9 9h11v12H9z M15 6V3H4v12h2',
  done: 'M5 12l4 4L19 6',
  retry: 'M3 11a9 9 0 1 1 2.6 7.4 M3 5v6h6',
};

function setActionIcon(button, icon, label) {
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${actionPaths[icon]}"/></svg>`;
}

function addMessageActions(bubble, row, precedingUser) {
  const user = row.role === 'user' ? row : precedingUser;
  const content = row.role === 'user' ? replayMeta(row).typedText || row.content : row.content;
  const actions = document.createElement('span');
  actions.className = 'message-actions';
  const copy = document.createElement('button');
  copy.type = 'button';
  setActionIcon(copy, 'copy', '全文复制');
  copy.addEventListener('click', async () => {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(content);
      else {
        const field = document.createElement('textarea');
        const active = document.activeElement;
        field.value = content;
        field.style.position = 'fixed';
        field.style.opacity = '0';
        document.body.append(field);
        field.select();
        try {
          if (!document.execCommand('copy')) throw new Error('浏览器未允许写入剪贴板');
        } finally {
          field.remove();
          active?.focus({ preventScroll: true });
        }
      }
      setActionIcon(copy, 'done', '已复制');
      setTimeout(() => setActionIcon(copy, 'copy', '全文复制'), 1200);
    } catch (error) {
      statusEl.textContent = '复制失败：' + error.message;
    }
  });
  actions.append(copy);
  if (user && !readOnly) {
    const replace = row.role === 'assistant' && row.source === 'chat' && row.status !== 'interrupted' && user.source === 'chat';
    const regenerate = document.createElement('button');
    regenerate.type = 'button';
    setActionIcon(regenerate, 'retry', replace ? '重新生成' : row.role === 'user' ? '重新发送' : '重新发送原问题');
    regenerate.addEventListener('click', () => {
      if (replace) return void send('', { id: row.id, anchor: bubble.wrap });
      const meta = replayMeta(user);
      void send(meta.typedText ?? user.content, undefined, [...(meta.images ?? [])]);
    });
    actions.append(regenerate);
  }
  bubble.wrap.append(actions);
}

function replayMeta(row) {
  if (row.meta && typeof row.meta === 'object') return row.meta;
  try { return JSON.parse(row.meta ?? '{}') ?? {} }
  catch { return {} }
}

const seaToolLabels = {sea_search:'时间海检索',sea_read:'时间海原文',sea_tags:'时间海标签',sea_original:'时间海识图'};
let seaPreviewQueue = Promise.resolve();

function showSeaImage(src, title) {
  const dialog = document.createElement('dialog');
  dialog.className = 'sea-zoom';
  const bar = document.createElement('div');
  const close = document.createElement('button');
  close.textContent = '关闭';
  close.onclick = () => dialog.close();
  bar.append(close, title + ' · 点击图片切换大小');
  const img = new Image();
  img.alt = title;
  img.src = src;
  img.onclick = () => img.classList.toggle('actual');
  dialog.append(bar, img);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
}

function seaPreview(bubble, args, manual = false) {
  if (!/^page:[a-f0-9]{20}$/i.test(args?.id)) return;
  let strip = bubble.wrap.querySelector('.sea-previews');
  if (!strip) {
    strip = document.createElement('div');
    strip.className = 'sea-previews';
    bubble.toolLog.before(strip);
  }
  const region = Array.isArray(args.region) ? args.region : undefined;
  const key = JSON.stringify([args.id,region]);
  if ([...strip.children].some(el=>el.dataset.key===key)) return;
  const card = document.createElement('button');
  card.type = 'button';
  card.dataset.key = key;
  const title = '时间海 · ' + (region ? '局部 ' + region.join(',') + '%' : '整页') + ' · ' + args.id.slice(-6);
  card.title = args.id + (args.question ? '\n'+args.question : '');
  card.textContent = manual ? '未调用识图 · 点击查看原图' : '加载原图…';
  strip.append(card);
  function load() {
    card.disabled = true;
    card.textContent = '加载原图…';
    seaPreviewQueue = seaPreviewQueue.then(async () => {
      if (!card.isConnected) return;
      const source = seaSource || await mcpRequest('seaTree');
      if (!source?.tools?.includes('sea_original')) throw Error();
      const {jpeg} = await mcpRequest('seaBrowse',{id:source.server,tool:'sea_original',
        args:{id:args.id,region,question:'用户查看扫描页预览'}});
      if (!jpeg || !card.isConnected) throw Error();
      const img = new Image();
      img.alt = title;
      img.src = 'data:image/jpeg;base64,' + jpeg;
      card.replaceChildren(img, (manual ? '仅预览 · ' : '') + title);
      card.onclick = () => showSeaImage(img.src,title);
    }).catch(() => {
      card.textContent = '原图不可用 · 点击重试';
      card.onclick = load;
    }).finally(() => { card.disabled = false; });
  }
  card.onclick = load;
  if (manual) return;
  if (!window.IntersectionObserver) return load();
  const observer = new IntersectionObserver(entries => {
    if (entries.some(e=>e.isIntersecting)) { observer.disconnect(); load(); }
  }, {root:messagesEl,rootMargin:'160px'});
  observer.observe(card);
}

function appendToolResult(bubble, name, args, preview, reused = false) {
  const det = document.createElement('details');
  det.className = 'tool';
  const sum = document.createElement('summary');
  const labels = { add_tag_fact:'补充标签事实',correct_tag_fact:'修正标签事实',delete_tag_fact:'撤回标签事实',save_page_note:'更新页面说明',save_preference: '保存长期偏好', search_history: '搜索 L0 原文', search_summaries: '搜索 L1 摘要', search_topics: '搜索 L2 主题',
    find_chat_images: '查找图片附件', inspect_chat_image: '复看原图',
    web_search: '联网搜索', web_read: '阅读网页',
    read_message: '读取原话', read_summary: '展开摘要', read_topic: '展开主题' };
  const sea = /^mcp_[0-9a-f]{12}_(sea_\w+)$/.exec(name)?.[1];
  if (sea === 'sea_original' && preview?.startsWith('{"source":"时间海扫描原图复核"')) {
    let record;
    try { record = JSON.parse(preview); } catch { /* Live previews may be shortened. */ }
    seaPreview(bubble,record || args);
  }
  sum.textContent = `${labels[name] || seaToolLabels[sea] || name || '工具'}${reused ? '（复用）' : ''}${args ? ' ' + JSON.stringify(args) : ''}`;
  const pre = document.createElement('pre');
  pre.textContent = preview;
  det.append(sum, pre);
  bubble.toolLog.append(det);
  bubble.toolLogTitle.textContent = `工具记录 · ${bubble.toolLog.childElementCount - 1} 条`;
  bubble.toolLog.hidden = false;
  if (!streaming) messagesEl.scrollTop = messagesEl.scrollHeight;
}

/* 只处理正文引用，保留链接和代码里的字面内容。 */
function renderCitations(body) {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement.closest('a, button, code, pre') && node.data.includes('[')) textNodes.push(node);
  }
  const labels = { m: '查看原话', s: '查看摘要', t: '查看主题', p: '查看个人词', e: '查看证据', classic: '查看经典分类' };
  for (const node of textNodes) {
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of node.data.matchAll(/\[(?:([mstp]):([0-9a-f-]{8,36})|e:([a-z0-9-]{8,36})|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8})|(hkm\/[a-z0-9_-]+))\]/gi)) {
      const [marker, explicitKind, explicitId, evidenceId, bareId, classicId] = match;
      if (bareId && /^\d+$/.test(bareId)) continue;
      const kind = explicitKind?.toLowerCase() ?? (classicId ? 'classic' : evidenceId ? 'e' : 'p');
      const id = (explicitId ?? evidenceId ?? bareId ?? classicId).toLowerCase();
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cite';
      button.dataset.kind = kind;
      button.dataset.id = id;
      button.setAttribute('aria-label', labels[kind]);
      button.title = labels[kind];
      const superscript = document.createElement('sup');
      superscript.className = 'citation';
      superscript.append(button);
      fragment.append(node.data.slice(offset, match.index), superscript);
      offset = match.index + marker.length;
    }
    if (offset) {
      fragment.append(node.data.slice(offset));
      node.replaceWith(fragment);
    }
  }
}

/* Markdown 渲染：marked + DOMPurify（vendor 进 web/，免构建、免 npm）。库缺失时退化成
   纯文本转义 + 出处链接，不白屏。流式期间保持纯文本（半截 md 会闪），done 后才渲染。 */
function renderBody(el, text) {
  // A leaked XML call is plain text. Never execute its tool or send it to a model.
  const leak = /<tool_call>\s*<function=mcp_[0-9a-f]{12}_sea_original>\s*<parameter=id>\s*(page:[0-9a-f]{20})\s*<\/parameter>\s*<parameter=question>\s*([^<>]+)<\/parameter>\s*<\/function>\s*<\/tool_call>\s*$/i.exec(text);
  if (leak) {
    const wrap = el.closest('.msg.assistant');
    if (wrap) {
      text = text.slice(0,leak.index);
      seaPreview({wrap,toolLog:wrap.querySelector('.tool-log')},{id:leak[1],question:leak[2].trim()},true);
    }
  }
  el.classList.add('md'); /* 取消 pre-wrap，交给 md 的块级排版 */
  if (window.marked) {
    let html = '';
    try { html = window.marked.parse(text, { breaks: true, gfm: true }); } catch { html = ''; }
    const clean = window.DOMPurify ? window.DOMPurify.sanitize(html) : html;
    el.innerHTML = clean;
  } else {
    el.textContent = text;
  }
  renderCitations(el);
}

/* 出处点击委托：m 看原话，s 展开小摘要看出处原文，t 展开主题看挂接。 */
messagesEl.addEventListener('click', async ev => {
  const button = ev.target.closest('button.cite');
  if (!button) return;
  if ($('#side').hidden) $('[data-pane="side"]').click();
  const { kind, id } = button.dataset;
  try {
    if (kind === 's') await openSummaryDetail(id);
    else if (kind === 't') await openTopicDetail(id);
    else if (kind === 'p') await openPersonalCitation(id);
    else if (kind === 'classic') await openClassicCitation(id);
    else if (kind === 'e' && !/^[a-f0-9-]+$/.test(id)) showCitationNotice('证据', id);
    else await openDetail(id, kind === 'e');
  } catch {
    statusEl.textContent = '读取引用失败，请重试';
  }
});

function showCitationNotice(kind, id) {
  relationPanel.hidden = true;
  $('#detailterms').hidden = true;
  $('#detailmeta').textContent = `${kind} · ${id}`;
  $('#detailbody').textContent = '这条引用在当前档案中无法定位。';
  showArchiveDetail();
}

let classicCatalog;
function loadClassicCatalog() {
  return classicCatalog ??= requestJSON('/api/classification?all=1')
    .then(data => data.nodes)
    .catch(error => { classicCatalog = undefined; throw error; });
}

async function openClassicCitation(id) {
  const node = (await loadClassicCatalog()).find(item => item.id === id);
  if (!node) { showCitationNotice('经典分类', id); return }
  relationPanel.hidden = true;
  $('#detailmeta').textContent = '经典分类 · ' + node.name;
  $('#detailbody').textContent = '';
  const details = $('#detailterms');
  details.replaceChildren();
  appendLabelDetails(details, { ...node, usage: node.path }, 'classic');
  details.hidden = false;
  showArchiveDetail();
  $('#detail').scrollIntoView({ block: 'nearest' });
}

async function openPersonalCitation(id) {
  const { terms } = await requestJSON('/api/personal-glossary');
  const matches = terms.filter(term => term.id.toLowerCase().startsWith(id));
  if (matches.length !== 1) { showCitationNotice('个人词', id); return }
  const term = matches[0];
  personalTermCatalog = terms;
  relationPanel.hidden = true;
  $('#detailmeta').textContent = '个人词 · ' + term.name;
  $('#detailbody').textContent = term.usage || '（无简介）';
  const details = $('#detailterms');
  details.replaceChildren();
  appendLabelDetails(details, { ...term, usage: '' }, 'personal');
  details.hidden = false;
  showArchiveDetail();
}

/* [t:ID] 展开：主题概况 + 每条挂接按原始时间排序；归属直接读说话人（我/助手/摘要），
   label 只给老数据（整轮复制归属的旧挂接）兜底显示。 */
const relationLabels = {
  state: '提出', ask: '询问', suggest: '建议', support: '支持', reject: '否定',
  event: '自述已发生', plan: '计划', hypothesis: '假设', monologue: '独白', artistic_reply: '艺术化回复',
  supported: '已获支持', rejected: '已被否定', unconfirmed: '未见确认',
};
let relationTopic = '';
const relationPanel = $('#detailrelations');
relationPanel.addEventListener('toggle', async () => {
  if (!relationPanel.open || !relationTopic) return;
  const topicId = relationTopic;
  const output = $('#relationresults');
  output.textContent = '正在读取原话关系…';
  try {
    const { results } = await requestJSON('/api/relations?' + new URLSearchParams({ topic: topicId }));
    if (relationTopic !== topicId || relationPanel.hidden || !relationPanel.open) return;
    output.textContent = results.length ? '' : '这个主题还没有原话关系记录。';
    for (const row of results) {
      const line = document.createElement('p');
      const labels = [row.speaker || (row.role === 'user' ? '用户' : '助手'),
        ...[row.form || row.act, row.confirmation].filter(Boolean).map(value => relationLabels[value] || value)];
      const original = document.createElement('button');
      original.type = 'button';
      original.textContent = '看原话';
      original.addEventListener('click', () => openDetail(row.message_id));
      line.append(labels.join(' · ') + '　' + row.quote + ' ', original);
      if (row.response) {
        const reply = document.createElement('button');
        reply.type = 'button';
        reply.textContent = '看用户回应';
        reply.addEventListener('click', () => openDetail(row.response.message_id));
        line.append('　回应：' + row.response.quote + ' ', reply);
      }
      output.append(line);
    }
  } catch {
    if (relationTopic === topicId) output.textContent = '读取失败，请折叠后重试。';
  }
});

async function openTopicDetail(id) {
  const res = await fetch('/api/topics/' + encodeURIComponent(id));
  if (!res.ok) { statusEl.textContent = '找不到主题 ' + id; return }
  const t = await res.json();
  showArchiveDetail();
  relationPanel.open = false;
  relationTopic = t.topic?.id || id;
  relationPanel.hidden = false;
  const al = t.topic?.aliases?.length ? ' · 别名：' + t.topic.aliases.join('、') : '';
  $('#detailmeta').textContent = `主题 · ${t.topic?.name ?? id}${al}`;
  let body = t.topic?.gist || '（无概况）';
  for (const l of t.links ?? []) {
    const who = l.kind === 'l0' ? (l.role === 'user' ? '我' : l.speaker || '助手') : '摘要';
    const label = l.label && l.label !== '正常引用' ? `【${l.label}】` : '';
    body += `\n\n[${label}${who} · ${fmtTime(l.at)}] ${l.text}`;
  }
  if(t.doc) body+='\n\n时间海 · '+(t.doc.folder||'未分组')+' · '+(t.doc.created_at?'文档创建于 '+t.doc.created_at.slice(0,10)+'，不代表事件日期':'创建时间未标注')+'\n原文摘录 · '+t.doc.quote;
  const detail=$('#detailbody');
  detail.textContent = body;
  const jump=(label,action)=>{
    const button=document.createElement('button');
    button.className='tree-action';button.textContent=label;button.onclick=action;
    detail.append(document.createElement('br'),button);
  };
  if(t.doc) jump('查看时间海原文', async()=>{
    const source=seaSource||await mcpRequest('seaTree');
    if(!source.tools?.includes('sea_read')){statusEl.textContent='时间海未启用原文读取';return;}
    const pre=document.createElement('p');
    detail.append(pre);
    let offset=0;
    try {
      do {
        const {data}=await mcpRequest('seaBrowse',{id:source.server,tool:'sea_read',args:{id:t.doc.id,offset}});
        if(data.error)throw Error(data.error);
        pre.append(data.text);
        offset=data.next_offset;
      } while(offset && pre.isConnected);
    }catch{pre.append('读取失败，请重试');}
  });
  for(const x of t.related||[])jump((x.docId?'K20':'对话')+' · 共同提及「'+x.anchor+'」 · '+(x.title||x.name),()=>openTopicDetail(x.id));
  if(t.nearby?.length)detail.append('\n\n同目录参考 · 仅按创建时间排序，不代表连续');
  for(const x of t.nearby||[])jump((x.at?fmtTime(x.at):'时间未标注')+' · '+x.title,()=>openTopicDetail(x.id));
  const terms = $('#detailterms');
  terms.replaceChildren();
  terms.hidden = !t.personalTerms?.length;
  for (const term of t.personalTerms ?? []) {
    const item = document.createElement('details');
    const name = document.createElement('summary');
    name.textContent = term.name;
    if (readOnly) {
      const note = document.createElement('p');
      note.textContent = term.usage;
      item.append(name, note);
      terms.append(item);
      continue;
    }
    const note = document.createElement('textarea');
    note.rows = 3;
    note.value = term.usage;
    note.setAttribute('aria-label', term.name + '的简介');
    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = '保存简介';
    const result = document.createElement('span');
    result.setAttribute('role', 'status');
    save.addEventListener('click', async () => {
      save.disabled = true;
      const usage = note.value;
      try {
        const response = await fetch('/api/personal-terms/' + encodeURIComponent(term.id), {
          method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ usage }),
        });
        if (!response.ok) throw new Error('保存失败');
        const saved = await response.json();
        if (note.value === usage) note.value = saved.usage;
        result.textContent = ' 已保存';
      } catch {
        result.textContent = ' 保存失败，请重试';
      } finally {
        save.disabled = false;
      }
    });
    item.append(name);
    appendNameEditor(item,term,name);
    item.append(note,save,result);
    terms.append(item);
  }
}

/* [s:ID] 展开：摘要本体 + 它引的每条原文（说话人、时间、全文）。 */
async function openSummaryDetail(id) {
  const res = await fetch('/api/summary/' + encodeURIComponent(id));
  if (!res.ok) { showCitationNotice('摘要', id); $('#detail').scrollIntoView({block:'nearest'}); return }
  const s = await res.json();
  relationPanel.hidden = true;
  $('#detailterms').hidden = true;
  showArchiveDetail();
  const kw = s.keywords?.length ? ' · ' + s.keywords.join('、') : '';
  $('#detailmeta').textContent = `摘要 · ${fmtTime(s.src_at ?? s.at)}${kw}`;
  let body = s.text || '（无摘要文本）';
  for (const src of s.sources ?? []) {
    body += `\n\n[${src.role === 'user' ? '我' : src.speaker || '助手'} · ${fmtTime(src.at)}] ${src.content}`;
  }
  $('#detailbody').textContent = body;
}

async function openDetail(id, evidence = false) {
  const res = await fetch('/api/messages/' + encodeURIComponent(id));
  if (!res.ok) {
    if (evidence) showCitationNotice('证据', id);
    else statusEl.textContent = '找不到消息 ' + id;
    return;
  }
  const row = await res.json();
  relationPanel.hidden = true;
  $('#detailterms').hidden = true;
  showArchiveDetail();
  $('#detailmeta').textContent = [
    row.conversation?.number && `对话 ${row.conversation.number}`,
    row.speaker || row.role, fmtTime(row.at), row.id,
  ].filter(Boolean).join(' · ');
  $('#detailbody').textContent = row.content;
  showMessageImages($('#detailbody'), replayMeta(row).images);
}
$('#detailclose').addEventListener('click', () => { $('#detail').hidden = true });
function showArchiveDetail() {
  $('#detail').hidden = false;
  if (!wideScreen.matches) setPane('side', true);
}

document.addEventListener('keydown', event => {
  if (wideScreen.matches || event.key !== 'Escape' || event.defaultPrevented) return;
  if (!$('#side').hidden && !$('#detail').hidden) {
    $('#detail').hidden = true;
    return;
  }
  for (const [id, { pane }] of panes) {
    if (!pane.hidden) setPane(id, false, true);
  }
});

async function send(text, regeneration, images = []) {
  if (streaming || savingConversation || loadingConversation || uploadingImages || !selected || (!regeneration && !text.trim() && !images.length)) return;
  streaming = true;
  const controller = new AbortController();
  const stop = $('#stop-generation');
  stop.hidden = false;
  $('#send').hidden = true;
  stop.onclick = () => controller.abort();
  const resetComposer = () => {
    streaming = false;
    stop.onclick = null;
    stop.hidden = true;
    $('#send').hidden = false;
    $('#send').disabled = false;
    renderConversations();
    if (controller.signal.aborted) statusEl.textContent = regeneration ? '已停止重新生成，原回复已保留' : '已停止生成';
  };
  const conversation = selected;
  const compact = !regeneration && compactSession === selected.id;
  showMetrics(null);
  renderConversations();
  $('#send').disabled = true;
  statusEl.textContent = regeneration ? '正在重新生成…' : '思考中…';
  const sentUser = { role: 'user', source: 'chat', content: text, meta: { images } };
  if (!regeneration) {
    const bubble = addBubble('user', Date.now());
    bubble.body.textContent = text;
    showMessageImages(bubble.body, images);
    addMessageActions(bubble, sentUser);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  const temporary = [];
  const newAssistant = () => {
    const bubble = addBubble('assistant', undefined, undefined, regeneration?.anchor);
    if (regeneration) temporary.push(bubble.wrap);
    return bubble;
  };
  let current = null;
  let afterTools = false;
  let replacementId;
  let res;
  try {
    res = await fetch('/api/chat', {
      signal: controller.signal,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-asterlogue-mcp': '1' },
      body: JSON.stringify({ sessionId: conversation.id, mcpIds: enabledMcp(conversation.id), text, compact, regenerateId: regeneration?.id, imageIds: images.map(image => image.id) }),
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    if (images === draftImages) { draftImages = []; paintDraftImages(); }
    if (compact) {
      compactSession = null;
      showCompactSelection();
    }
  } catch (err) {
    statusEl.textContent = '连不上宿主：' + err;
    resetComposer();
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        if (!block.startsWith('data: ')) continue;
        const ev = JSON.parse(block.slice(6));
        if (ev.type === 'user') {
          /* 用户气泡已在发送时本地渲染，这里不重复加 */
        } else if (ev.type === 'recall' && !regeneration) {
          statusEl.textContent = '思考中…';
        } else if (ev.type === 'summary_retry') {
          statusEl.textContent = '检测到模型只返回历史摘要，正在重试…';
        } else if (ev.type === 'metrics') {
          showMetrics(ev.stats);
        } else if (ev.type === 'context_limit') {
          statusEl.textContent = ev.canRespond === false
            ? `完整上一轮和本次输入超过 ${ev.upper}% 上限。可以提高上限、缩短输入或新开对话。`
            : ev.finalizing ? '已接近占用上限，正在根据已有资料作答…' : '部分搜索结果超出本轮预算，已留在工具记录里。';
        } else if (ev.type === 'finalizing') {
          statusEl.textContent = '正在根据已找到的资料作答…';
        } else if (ev.type === 'reasoning') {
          const follow = !regeneration && atChatEnd();
          if (!current || afterTools) current = newAssistant();
          afterTools = false;
          statusEl.textContent = '思考中…';
          showReasoning(current, ev.text, true);
          if (follow) messagesEl.scrollTop = messagesEl.scrollHeight;
        } else if (ev.type === 'delta') {
          const follow = !regeneration && atChatEnd();
          finishReasoning(current);
          statusEl.textContent = '回答中…';
          if (!current || afterTools) current = newAssistant();
          afterTools = false;
          current.body.dataset.raw = (current.body.dataset.raw || '') + ev.text;
          current.body.textContent = current.body.dataset.raw;
          if (follow) messagesEl.scrollTop = messagesEl.scrollHeight;
        } else if (ev.type === 'tool') {
          const follow = !regeneration && atChatEnd();
          finishReasoning(current);
          statusEl.textContent = '正在使用工具…';
          if (!current) current = newAssistant();
          if (!afterTools && current.body.dataset.raw) {
            renderBody(current.body, current.body.dataset.raw);
            if (!regeneration) addMessageActions(current, { content: current.body.dataset.raw });
          }
          appendToolResult(current, ev.name, ev.args, ev.preview, ev.reused);
          afterTools = true;
          if (follow) messagesEl.scrollTop = messagesEl.scrollHeight;
        } else if (ev.type === 'done') {
          stop.hidden = true;
          stop.onclick = null;
          /* done：用落档文本重渲染（宿主已补全截断引用），链接才可点。 */
          if (regeneration) {
            replacementId = ev.id;
          } else {
            const bubble = current && !afterTools ? current : newAssistant();
            fetch('/api/messages/' + encodeURIComponent(ev.id))
              .then(r => (r.ok ? r.json() : null))
              .then(row => {
                const text = row ? row.content : (bubble.body.dataset.raw || '');
                if (row?.speaker) bubble.head.textContent = `${row.speaker} · ${fmtTime(row.at)}`;
                bubble.body.dataset.raw = text;
                renderBody(bubble.body, text);
                addMessageActions(bubble, row ?? { content: text }, sentUser);
              })
              .catch(() => renderBody(bubble.body, bubble.body.dataset.raw || ''));
          }
          statusEl.textContent = idleStatus();
          setTimeout(refreshBackground,1000);
        } else if (ev.type === 'interrupted') {
          statusEl.textContent = regeneration ? '重新生成已打断，原回复已保留' : '已打断（半截回复按 interrupted 归档，不进召回）';
        } else if (ev.type === 'exhausted') {
          statusEl.textContent = `工具轮数用尽（${ev.rounds} 轮），未落正式回答`;
        } else if (ev.type === 'failed') {
          if (ev.reason === 'summary') statusEl.textContent='重试后仍只有历史摘要，未保存为回答';
          else if (ev.reason !== 'context_limit') statusEl.textContent = regeneration ? '重新生成失败，原回复已保留' : '上游失败，本轮未归档';
        } else if (ev.type === 'error') {
          statusEl.textContent = '出错：' + ev.message;
        }
      }
    }
  } catch (error) {
    statusEl.textContent = '回复连接中断：' + error.message;
  } finally {
    resetComposer();
    finishReasoning(current);
    for (const bubble of temporary) bubble.remove();
    if (replacementId) await showConversation(selected, replacementId);
    if (!regeneration) input.focus({ preventScroll: true });
    requestJSON('/api/sessions').then(rows => {
      conversations = rows;
      renderConversations();
      renderKeywords(); /* 对话标题到了，chip 的悬浮提示才完整 */
    }).catch(() => {});
  }
}

$('#composer').addEventListener('submit', ev => {
  ev.preventDefault();
  if (streaming || savingConversation || loadingConversation || uploadingImages || !selected) return;
  const text = input.value;
  input.value = '';
  void send(text, undefined, draftImages);
});
input.addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('#composer').requestSubmit(); }
});

async function searchArchive(more = false) {
  const box = $('#results');
  if (!more) {
    clearSearch();
    const q = activeChip ? '' : $('#searchq').value.trim();
    const from = $('#search-from').value;
    const to = $('#search-to').value;
    const conversation = $('#search-conversation').value;
    const counterpart = $('#search-counterpart').value.trim();
    if (!activeChip && !q && !from && !to && !conversation && !counterpart && !($('#search-current').checked && selected)) {
      box.textContent = '输入关键词，或选择日期、对话和对方。';
      return;
    }
    const params = new URLSearchParams({ q, from, to, limit: String(pageSize), layer: searchLayer });
    if (activeChip) {
      params.set('chip', activeChip.kind);
      params.set('key', activeChip.key);
    }
    if (conversation) params.set('conversation_number', conversation);
    if (counterpart) params.set('counterpart', counterpart);
    if ($('#search-current').checked && selected) params.set('sessionId', selected.id);
    searchPage = { params, offset: 0 };
  }
  if (!searchPage) return;
  const page = searchPage;
  page.params.set('offset', String(page.offset));
  const request = ++searchRequest;
  $('#search-more').hidden = true;
  let hits;
  try {
    const response = await fetch('/api/search?' + page.params);
    hits = await response.json();
    if (!response.ok) throw new Error(hits.error || '搜索失败');
  } catch (error) {
    if (request === searchRequest) box.textContent = error.message;
    return;
  }
  if (request !== searchRequest) return;
  if (!hits.length && !page.offset) { box.textContent = '没有命中。'; return }
  for (const hit of hits) box.append(archiveHitButton(hit));
  page.offset += hits.length;
  $('#search-more').hidden = hits.length < pageSize;
}

function archiveHitButton(hit) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'hit';
  const conversation = hit.conversation ?? conversations.find(convo => convo.id === hit.sessionId);
  const role = hit.role === 'user' ? '我' : hit.speaker || hit.role;
  item.textContent = [conversation && String(conversation.number), role, hit.at !== null && fmtTime(hit.at), hit.snippet].filter(Boolean).join(' · ');
  item.addEventListener('click', async () => {
    await ({ t: openTopicDetail, s: openSummaryDetail, m: openDetail })[hit.kind](hit.id);
    if (item.closest('#label-tree, #tag-results')) $('#detail').scrollIntoView({ block: 'nearest' });
  });
  return item;
}

function treeBranch(title) {
  const branch = document.createElement('details');
  branch.className = 'tree-branch';
  const summary = document.createElement('summary');
  summary.textContent = title;
  const contents = document.createElement('div');
  contents.className = 'tree-contents';
  branch.append(summary, contents);
  return { branch, contents };
}

async function openImportedText(path) {
  const { content, brief } = await requestJSON('/api/text-file?' + new URLSearchParams({ path }));
  relationPanel.hidden = true;
  $('#detailterms').hidden = true;
  $('#detailmeta').textContent = [path, brief].join(' · ');
  $('#detailbody').textContent = content;
  if ($('#side').hidden) setPane('side', true);
  showArchiveDetail();
  $('#detail').scrollIntoView({ block: 'nearest' });
}

function importedFolderBranch(path, title) {
  const { branch, contents } = treeBranch(title);
  let loaded = false;
  branch.addEventListener('toggle', async () => {
    if (!branch.open || loaded) return;
    loaded = true;
    contents.textContent = '正在读取…';
    try {
      const { entries } = await requestJSON('/api/text-folders?' + new URLSearchParams({ path }));
      contents.replaceChildren();
      for (const entry of entries) {
        if (entry.folder) contents.append(importedFolderBranch(entry.path, entry.name));
        else {
          const button = document.createElement('button');
          button.className = 'tree-action import-file';
          button.type = 'button';
          button.textContent = entry.name;
          button.addEventListener('click', () => void openImportedText(entry.path).catch(error => {
            statusEl.textContent = '读取文本失败：' + error.message;
          }));
          contents.append(button);
        }
      }
      if (!entries.length) contents.textContent = '没有文本文件';
    } catch (error) { contents.textContent = '读取文件夹失败：' + error.message; loaded = false; }
  });
  return branch;
}

async function loadImportedFolders(openName) {
  const list = $('#imported-text-folders');
  const { folders } = await requestJSON('/api/text-folders');
  list.replaceChildren();
  for (const name of folders) {
    const row = document.createElement('div');
    row.className = 'import-folder-row';
    const branch = importedFolderBranch(name, name);
    row.append(branch);
    if (!readOnly) {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'tree-action import-folder-edit';
      edit.textContent = '✎';
      edit.setAttribute('aria-label', `重命名 ${name}`);
      edit.addEventListener('click', async () => {
        const newName = window.prompt('重命名文件夹', name)?.trim();
        if (!newName || newName === name) return;
        try {
          await requestJSON('/api/text-folders', 'PATCH', { oldName: name, name: newName });
          await loadImportedFolders(newName);
        } catch (error) { statusEl.textContent = '重命名失败：' + error.message; }
      });
      row.append(edit);
    }
    list.append(row);
    if (name === openName) branch.open = true;
  }
}

const miscDialog=$('#misc-dialog'), miscPicker=$('#misc-picker');
let miscUpload;
$('#import-misc').onclick=()=>{
  $('#import-menu').open=false;
  miscPicker.click();
};
miscPicker.onchange=()=>{
  miscUpload=miscPicker.files[0];
  miscPicker.value='';
  if(!miscUpload) return;
  $('#misc-name').value=miscUpload.name.replace(/\.md\.txt$/i,'.md');
  $('#misc-time').value='';
  $('#misc-status').textContent='';
  miscDialog.showModal();
};
$('#misc-cancel').onclick=()=>miscDialog.close();
$('#misc-form').onsubmit=async event=>{
  event.preventDefault();
  const button=event.submitter || $('#misc-form button[type=submit]');
  if(!miscUpload || button.disabled) return;
  button.disabled=true;
  try {
    const form=new FormData();
    form.append('file',miscUpload);
    form.append('name',$('#misc-name').value.trim());
    form.append('time',$('#misc-time').value.trim());
    form.append('modified',String(miscUpload.lastModified));
    const {path}=await uploadFiles('/api/text-file',form);
    miscUpload=null;
    miscDialog.close();
    $('#imported-conversations').open=true;
    await loadImportedFolders('杂项');
    statusEl.textContent='已添加 '+path;
  } catch(error) { $('#misc-status').textContent=error.message; }
  finally { button.disabled=false; }
};
function renderSeaLibrary() {
  const root=$('#sea-library');
  root.replaceChildren();
  root.hidden=!seaSource?.tools.includes('sea_search');
  if(root.hidden)return;
  const {branch,contents}=treeBranch('时间海');
  const button=document.createElement('button');
  button.className='tree-action import-file';
  button.type='button';
  button.textContent='K20 文档 · 摘要';
  button.onclick=openK20;
  contents.append(button);
  root.append(branch);
}
function openK20(){
  const source=seaSource;
  const dialog=document.createElement('dialog');
  dialog.className='sea-pages k20-list';
  dialog.innerHTML='<header><button type="button" class="tree-action">关闭</button><strong>时间海 · K20 文档</strong><form><input type="search" placeholder="标题、标签、主题、摘要或原文" aria-label="检索 K20"><button class="tree-action">搜索</button></form></header><small>Qwen 根据文字整理，未读取图片。创建日期仅供参考，写作或事件日期可能不同。</small><div class="k20-results"></div><button type="button" class="tree-action k20-more">加载更多</button>';
  document.body.append(dialog);
  const more=dialog.querySelector('.k20-more'), results=dialog.querySelector('.k20-results');
  dialog.querySelector('header button').onclick=()=>dialog.close();
  dialog.onclose=()=>dialog.remove();
  const call=async(tool,args)=>(await mcpRequest('seaBrowse',{id:source.server,tool,args})).data;
  let offset=0,query='',revision=0;
  const add=(parent,element,text)=>{
    const node=document.createElement(element);
    node.textContent=text; parent.append(node);return node;
  };
  async function load(){
    const current=++revision;
    more.hidden=false;more.disabled=true;more.textContent='正在读取…';
    try{
      const page=await call('sea_search',{source:'k20',summaries_only:true,query,offset,limit:20});
      if(current!==revision || !dialog.open) return;
      dialog.querySelector('strong').textContent='时间海 · K20 文档 · '+page.total+' 篇';
      if(!page.total) add(results,'p','没有找到匹配的摘要。');
      for(const row of page.results){
        const article=add(results,'article','');
        add(article,'strong',row.title);
        add(article,'small',[row.time,row.folder,row.images?'含图片附件':''].filter(Boolean).join(' · '));
        add(article,'p',row.summary);
        add(article,'small',row.keywords.join(' · '));
        if(row.topic_id){
          add(article,'small',row.tags.map(n=>n+' ×'+row.weights[n]).join(' · '));
          const link=add(article,'button','L2 · '+row.topic+' ↗');
          link.className='tree-action';
          link.onclick=()=>{dialog.close();openTopicDetail(row.topic_id);};
        }
        if(source.tools.includes('sea_read')){
          const button=add(article,'button','查看原文');
          button.className='tree-action';
          let text;
          button.onclick=async()=>{
            if(text){text.hidden=!text.hidden;button.textContent=text.hidden?'查看原文':'收起原文';return;}
            button.disabled=true;button.textContent='正在读取…';
            try{
              const record=await call('sea_read',{id:row.id});
              if(record.error) throw Error(record.error);
              text=add(article,'p',record.text);
              button.textContent='收起原文';
            } catch{button.textContent='读取失败，重试';}
            finally{button.disabled=false;}
          };
        }
      }
      offset=page.next_offset;
      more.hidden=offset===null;more.textContent='加载更多';
    }catch{if(current===revision)more.textContent='读取失败，点击重试';}
    finally{if(current===revision)more.disabled=false;}
  }
  more.onclick=load;
  dialog.querySelector('form').onsubmit=event=>{
    event.preventDefault();
    offset=0;query=dialog.querySelector('input').value.trim();results.replaceChildren();dialog.scrollTop=0;
    void load();
  };
  dialog.showModal();void load();
}

const folderPicker = $('#folder-picker');
$('#import-text-folder').addEventListener('click', () => {
  $('#import-menu').open = false;
  folderPicker.click();
});
folderPicker.addEventListener('change', async () => {
  const files = [...folderPicker.files];
  folderPicker.value = '';
  if (!files.length) return;
  const form = new FormData();
  form.append('name', files[0].webkitRelativePath.split('/')[0]);
  for (const file of files) {
    form.append('file', file);
    form.append('path', file.webkitRelativePath);
    form.append('modified', String(file.lastModified));
  }
  $('#import-text-folder').disabled = true;
  statusEl.textContent = '正在复制文本文件夹…';
  try {
    const { name, copied, skipped } = await uploadFiles('/api/text-folders', form);
    $('#imported-conversations').open = true;
    await loadImportedFolders(name);
    statusEl.textContent = `已导入 ${copied} 份文本${skipped ? `，跳过 ${skipped} 个其他文件` : ''}`;
  } catch (error) { statusEl.textContent = '导入失败：' + error.message; }
  finally { $('#import-text-folder').disabled = false; }
});

async function classicBranch(parent) {
  const params = new URLSearchParams();
  if (parent) params.set('parent', parent);
  if ($('#tree-used').checked) params.set('used', '1');
  const { nodes } = await requestJSON('/api/classification?' + params);
  return nodes;
}

async function allClassicNodes(countUses = false) {
  const params = new URLSearchParams({ all: '1' });
  if ($('#tree-used').checked) params.set('used', '1');
  if (countUses) params.set('counts', '1');
  const { nodes } = await requestJSON('/api/classification?' + params);
  return nodes;
}

function labelTreeIndex(nodes, hideSingle) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const visible = nodes.filter(node => !hideSingle || node.useCount !== 1);
  const visibleIds = new Set(visible.map(node => node.id));
  const children = new Map();
  for (const node of visible) {
    let parent = node.parentId;
    // A visible child keeps its closest visible ancestor when an intermediate tag is filtered out.
    const seen = new Set([node.id]);
    while (parent && !visibleIds.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      parent = byId.get(parent)?.parentId;
    }
    const key = visibleIds.has(parent) && !seen.has(parent) ? parent : null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(node);
  }
  return { visible, roots: children.get(null) ?? [], childrenOf: node => children.get(node.id) ?? [] };
}

async function allClassicChildren() {
  return labelTreeIndex(await allClassicNodes(), false).childrenOf;
}

function labelBranch(node, kind, children = [], loadClassic = classicBranch) {
  const { branch, contents } = treeBranch(node.name);
  appendLabelDetails(contents, node, kind);
  if (kind === 'classic') {
    const classicChildren = document.createElement('div');
    contents.append(classicChildren);
    let loading = false;
    branch.addEventListener('toggle', async () => {
      if (!branch.open || loading) return;
      loading = true;
      try {
        const nodes = await loadClassic(node.id);
        classicChildren.replaceChildren(...nodes.map(child => labelBranch(child, 'classic', [], loadClassic)));
      } catch {
        classicChildren.textContent = '子分类读取失败，收起后重试。';
        loading = false;
      }
    });
  } else {
    contents.append(...children);
  }
  return branch;
}


let seaSource;
function appendSeaPages(parent, term) {
  if (!seaSource?.tools?.includes('sea_search')) return;
  for (const tag of seaSource.tags.filter(t=>t.personalId===term.id)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tree-action';
    button.textContent = '时间海 · 查看关联页';
    button.title = tag.name + ' · 本地标签副本，对应页面按需读取';
    button.onclick = () => openSeaPages(tag);
    parent.append(button);
  }
}

function openSeaPages(tag) {
  const dialog=document.createElement('dialog');
  dialog.className='sea-pages';
  document.body.append(dialog);
  const el=(parent,type,text='')=>{
    const node=document.createElement(type);
    node.textContent=text; parent.append(node); return node;
  };
  const button=(parent,text,handler)=>{
    const b=el(parent,'button',text); b.type='button'; b.className='tree-action'; b.onclick=handler; return b;
  };
  const header=el(dialog,'header');
  button(header,'关闭',()=>dialog.close());
  el(header,'strong','时间海 · '+tag.name);
  el(dialog,'small','以早期材料为主，许多页面没有日期。OCR 未全面校对，可能错字或漏行。图片为个人原图，分享前请检查隐私。');
  const result=el(dialog,'div');
  const more=button(dialog,'读取中…',load);
  const source=seaSource;
  let offset=0;
  const call=(tool,args)=>mcpRequest('seaBrowse',{id:source.server,tool,args});
  async function load(){
    more.disabled=true;
    try{
      const {data}=await call('sea_search',{source:'page',tag:tag.id,offset,limit:10});
      header.querySelector('strong').textContent='时间海 · '+tag.name+' · '+data.total+' 页';
      for(const row of data.results){
        const card=el(result,'details');
        el(card,'summary',row.title+' · '+row.time+(row.date_source==='auto'?'（自动识别）':''));
        el(card,'small',row.tags.join(' · '));
        if(row.summary)el(card,'p','页面摘要 · '+row.summary);
        for(const note of row.user_notes||[])el(card,'p','用户补充 · '+note.text);
        const text=el(card,'p',row.excerpt || '此页暂无 OCR 正文');
        if(source.tools.includes('sea_read')){
          const full=button(card,'读取整页文字',async()=>{
            full.disabled=true;
            try {
              const {data}=await call('sea_read',{id:row.id});
              text.textContent=[...(data.ai_draft?['AI 初稿 · '+data.ai_draft.摘要,'辨字参考 · '+data.ai_draft.文字,'图案 · '+data.ai_draft.图案,'待核实 · '+data.ai_draft.待核实]:[]),data.text||'无 OCR 文字',...(data.supplements||[]).map(t=>'手动补充 · '+t),...(data.descriptions||[]).map(t=>t.kind+'描述 · '+t.name+' · '+t.text)].join('\n\n');
              full.remove();
            }catch{full.textContent='重试读取'; full.disabled=false;}
          });
        }
        if(source.tools.includes('sea_original')){
          const image=button(card,'查看扫描原图',async()=>{
            image.disabled=true; image.textContent='正在读取…';
            try{
              const {jpeg}=await call('sea_original',{id:row.id,question:'用户手动查看原页'});
              const img=el(card,'img');img.alt=row.title;img.src='data:image/jpeg;base64,'+jpeg;
              image.remove();
            }catch{image.textContent='重试原图';image.disabled=false;}
          });
        }
      }
      if (!data.total) el(result,'p','该标签暂时没有关联页。');
      offset=data.next_offset;
      more.hidden=offset===null;
      more.textContent='加载更多';
    }catch{more.textContent='读取失败，点击重试';}
    finally {more.disabled=false;}
  }
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.showModal();
  void load();
}

function appendNameEditor(contents,term,title) {
  const box=document.createElement('div');
  box.className='term-name-editor';
  const aliases=document.createElement('small');
  const showAliases=()=>{
    aliases.textContent=term.aliases?.length ? '别名 · '+term.aliases.join('、') : '';
    aliases.hidden=!aliases.textContent;
  };
  showAliases();
  box.append(aliases);
  contents.append(box);
  if (readOnly) return;
  const edit=document.createElement('button');
  edit.type='button';
  edit.className='tree-action';
  edit.textContent='修改主名';
  const feedback=document.createElement('small');
  feedback.setAttribute('role','status');
  edit.onclick=async()=>{
    const expected=term.name;
    const name=window.prompt('修改星轨个人标签主名。旧主名将自动保留为别名，历史原文和时间海不会改变。',expected)?.trim();
    if(name===undefined || name===expected) return;
    if(!name){feedback.textContent='主名不能为空';return;}
    edit.disabled=true;
    try{
      const res=await fetch('/api/personal-terms/'+encodeURIComponent(term.id),{
        method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({name,expected})
      });
      const result=await res.json();
      if(!res.ok) throw Error(result.error||'保存失败');
      Object.assign(term,result);
      for (const row of personalTermCatalog) if(row.id===term.id) Object.assign(row,result);
      if(title) title.textContent=term.name;
      if(contents.id==='detailterms') $('#detailmeta').textContent='个人词 · '+term.name;
      showAliases();
      feedback.textContent='已保存';
      if(!$('#tag-search').hidden) void loadTagSearch();
      if(!$('#label-tree').hidden && treeKind==='personal') void loadLabelTree();
      renderKeywords();
    }catch(e){feedback.textContent=e.message;}
    finally{edit.disabled=false;}
  };
  box.append(edit,feedback);
}

function appendFactViews(contents,node) {
  const bar=document.createElement('div'), panel=document.createElement('div');
  let active='',revision=0;
  for(const label of ['事实','时间线']){
    const button=document.createElement('button');
    button.type='button';button.className='tree-action';button.textContent=label;
    bar.append(button);
    button.onclick=async()=>{
      const serial=++revision;
      active=active===label?'':label;
      for(const b of bar.children)b.setAttribute('aria-pressed',String(b.textContent===active));
      panel.replaceChildren();
      if(!active)return;
      panel.textContent='正在读取…';
      try{
        const {facts}=await requestJSON('/api/tag-facts?id='+encodeURIComponent(node.id));
        if(serial!==revision)return;
        const timeline=label==='时间线';
        const list=facts.filter(f=>timeline?f.event||f.author!=='auto'||f.previous:!f.previous&&f.author!=='deleted');
        const date=f=>/^((?:19|20)\d\d)(?:[年.\/-](\d{1,2}))?(?:[月.\/-](\d{1,2}))?/.exec(f.event);
        const key=f=>{const m=date(f);return m?+m[1]*10000+Number(m[2]||0)*100+Number(m[3]||0):Infinity;};
        if(timeline)list.sort((a,b)=>key(a)-key(b)||a.sources[0].at-b.sources[0].at);
        panel.textContent=list.length?(timeline?'已知日期在前，未定日期按记录顺序列出。':''):'暂无可追溯的'+label+'记录';
        for(const f of list){
          const row=document.createElement('details'),title=document.createElement('summary');
          title.textContent=[f.event||(timeline?'时间未定':''),f.previous?'历史版本':f.author==='deleted'?'用户撤回':f.author==='user'?'用户确认':'自动提取',f.text].filter(Boolean).join(' · ');
          row.append(title);
          row.ontoggle=()=>{
            if(!row.open||row.children.length>1)return;
            for(const source of f.sources){
              const quote=document.createElement('p'),jump=document.createElement('button');
              quote.textContent=source.quote;
              jump.type='button';jump.textContent='查看原话 · 记录于 '+fmtTime(source.at);
              jump.onclick=()=>openDetail(source.message);
              row.append(quote,jump);
            }
          };
          panel.append(row);
        }
      }catch{if(serial===revision)panel.textContent='读取失败，请重新展开';}
    };
  }
  contents.append(bar,panel);
}

function appendLabelDetails(contents, node, kind, prioritizeLinks = false) {
  if(kind==='personal')appendFactViews(contents,node);
  if(kind==='personal') appendNameEditor(contents,node);
  if (kind==='personal') appendSeaPages(contents,node);
  const links = kind === 'personal' ? personalLinkPanel(node) : null;
  if (prioritizeLinks && links) contents.append(links);
  for (const text of [node.usage, node.classic?.map(binding => binding.path).join(' | ')]) {
    if (!text) continue;
    const description = document.createElement('p');
    description.textContent = text;
    contents.append(description);
  }
  const topics = document.createElement('div');
  topics.className = 'tree-topics';
  const topicButton = document.createElement('button');
  topicButton.type = 'button';
  topicButton.className = 'tree-action';
  topicButton.textContent = '查看主题';
  let offset = 0;
  topicButton.addEventListener('click', async () => {
    topicButton.disabled = true;
    const params = new URLSearchParams({ kind, id: node.id, limit: String(pageSize), offset: String(offset) });
    try {
      const hits = await requestJSON('/api/label-topics?' + params);
      if (!offset) topics.replaceChildren();
      if (!hits.length && !offset) topics.textContent = '这个分支还没有主题。';
      for (const hit of hits) topics.append(archiveHitButton(hit));
      offset += hits.length;
      topicButton.textContent = '加载更多主题';
      topicButton.hidden = hits.length < pageSize;
    } catch {
      if (!offset) topics.textContent = '主题读取失败，点击重试。';
      else topicButton.textContent = '读取失败，重试';
    } finally {
      topicButton.disabled = false;
    }
  });
  contents.append(topics, topicButton);
  if (!prioritizeLinks && links) contents.append(links);
}

let personalTermCatalog = [];
let linkFormSequence = 0;
function personalLinkPanel(term) {
  const panel = document.createElement('details');
  panel.className = 'personal-links';
  const summary = document.createElement('summary');
  summary.textContent = '联系';
  const list = document.createElement('div');
  const editor = document.createElement('form');
  editor.className = 'personal-link-editor';
  editor.hidden = true;
  panel.append(summary, list, editor);
  const path = '/api/personal-term-links';
  const levels = ['', '弱', '中', '强'];
  let kinds = [];
  let loaded = false;

  function action(label, click, container = list) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tree-action';
    button.textContent = label;
    button.addEventListener('click', click);
    container.append(button);
    return button;
  }

  async function load() {
    loaded = true;
    list.textContent = '正在读取联系…';
    try {
      const view = await requestJSON(path + '?' + new URLSearchParams({ term: term.id }));
      kinds = view.kinds;
      list.replaceChildren();
      for (const link of view.links) {
        const line = document.createElement('div');
        const arrow = ['相关', '对照'].includes(link.kind) ? '↔' : '→';
        line.textContent = `${link.from_name} ${arrow} ${link.to_name} · ${link.kind} · ${levels[link.strength]}`;
        if (link.note) {
          const note = document.createElement('p');
          note.textContent = link.note;
          line.append(note);
        }
        if (link.evidence_id) action('看原话', () => openDetail(link.evidence_id), line);
        if (!readOnly) action('编辑', () => edit(link), line);
        list.append(line);
      }
      if (!view.links.length) list.append('暂无已保存的联系。');
      if (view.suggestions.length) {
        const candidates = document.createElement('p');
        candidates.textContent = '同主题候选';
        list.append(candidates);
        for (const other of view.suggestions) {
          const line = document.createElement('div');
          line.textContent = `${other.name} · ${other.shared} 个共同主题`;
          if (!readOnly) action('添加', () => edit(null, other.name), line);
          list.append(line);
        }
      }
      if (!readOnly) action('添加联系', () => edit());
    } catch {
      list.textContent = '联系读取失败，收起后重试。';
      loaded = false;
    }
  }

  function edit(link, suggestion = '') {
    editor.replaceChildren();
    const reverse = !!link && link.to_id === term.id;
    const terms = personalTermCatalog.filter(other => other.id !== term.id);
    const termInput = document.createElement('input');
    const choices = document.createElement('datalist');
    choices.id = 'related-term-' + (++linkFormSequence);
    termInput.setAttribute('list', choices.id);
    termInput.required = true;
    const classic = link && (reverse ? link.from_classic : link.to_classic);
    const targetName = link ? (reverse ? link.from_name : link.to_name) : suggestion;
    termInput.value = classic ? '通用 · ' + targetName : targetName;
    choices.append(...terms.map(other => new Option(other.name)));
    editor.append(choices);
    void loadClassicCatalog().then(catalog => {
      const nodes = catalog.map(node => ({ id: node.id, name: '通用 · ' + node.path }));
      terms.push(...nodes);
      choices.append(...nodes.map(node => new Option(node.name)));
    }).catch(() => { statusEl.textContent = '通用分类加载失败，请重试'; });

    function field(label, input) {
      const wrapper = document.createElement('label');
      wrapper.append(label, input);
      editor.append(wrapper);
      return input;
    }
    function select(label, options, value) {
      const input = document.createElement('select');
      input.append(...options.map(([text, key]) => new Option(text, key)));
      input.value = value;
      return field(label, input);
    }
    field('个人词或通用分类', termInput);
    const kind = select('关系', kinds.map(name => [name, name]), link?.kind ?? '相关');
    const direction = select('方向', [['当前词 → 对方', 'forward'], ['对方 → 当前词', 'reverse']], reverse ? 'reverse' : 'forward');
    const showDirection = () => { direction.parentElement.hidden = ['相关', '对照'].includes(kind.value); };
    kind.addEventListener('change', showDirection);
    showDirection();
    const strength = select('强弱', levels.slice(1).map((label, i) => [label, String(i + 1)]), String(link?.strength ?? 1));
    const note = field('说明（可选）', document.createElement('textarea'));
    note.rows = 2;
    note.maxLength = 800;
    note.value = link?.note ?? '';
    const evidence = field('用户原话 ID（可选）', document.createElement('input'));
    evidence.maxLength = 100;
    evidence.value = link?.evidence_id ?? '';
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    editor.append(status);
    const save = document.createElement('button');
    save.className = 'tree-action';
    save.textContent = '保存联系';
    save.type = 'submit';
    editor.append(save);
    action('取消', () => { editor.hidden = true; }, editor);
    if (link) action('删除联系', () => void change('DELETE', { id: link.id }), editor);

    async function change(method, body) {
      const buttons = [...editor.querySelectorAll('button')];
      buttons.forEach(button => { button.disabled = true; });
      try {
        const res = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '无法保存联系');
        editor.hidden = true;
        await load();
        panel.dispatchEvent(new CustomEvent('personal-links-changed', { bubbles: true }));
      } catch (error) {
        status.textContent = error.message;
      } finally {
        buttons.forEach(button => { button.disabled = false; });
      }
    }
    editor.onsubmit = event => {
      event.preventDefault();
      const target = terms.find(other => other.name === termInput.value.trim());
      if (!target) { status.textContent = '请选择已有个人词或通用分类'; return; }
      const backwards = direction.value === 'reverse';
      void change('PUT', { id: link?.id, fromId: backwards ? target.id : term.id,
        toId: backwards ? term.id : target.id, kind: kind.value, strength: Number(strength.value),
        note: note.value, evidenceId: evidence.value.trim() });
    };
    editor.hidden = false;
    termInput.focus();
  }
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  return panel;
}

let treeKind = 'classic';
let treeMode = 'list';
let treeRequest = 0;
let disposeTreeDiagram;
const hideSingleLabels = $('#tree-hide-single');
hideSingleLabels.checked = readLayout('hide-single-labels', false);

async function loadLabelTree() {
  const target = $('#tree-nodes');
  disposeTreeDiagram?.();
  const request = ++treeRequest;
  $('#side').classList.toggle('tree-diagram-mode', treeMode === 'diagram');
  target.textContent = '正在读取标签…';
  const hideSingle = hideSingleLabels.checked;
  try {
    if (treeKind === 'classic') {
      const filtered = hideSingle ? labelTreeIndex(await allClassicNodes(true), true) : null;
      const nodes = filtered?.roots ?? await classicBranch();
      if (request !== treeRequest) return;
      const getChildren = filtered?.childrenOf ?? (node => classicBranch(node.id));
      if (treeMode === 'diagram' && nodes.length) {
        disposeTreeDiagram = renderTreeDiagram(target, nodes, getChildren, '通用分类',
          (panel, node) => appendLabelDetails(panel, node, 'classic'), filtered ? async () => getChildren : allClassicChildren);
        return;
      }
      target.replaceChildren(...nodes.map(node => labelBranch(node, 'classic', [], id => getChildren({ id }))));
      if (!nodes.length) target.textContent = hideSingle ? '当前筛选下没有通用分类。' : '暂无通用分类。';
      return;
    }
    const { terms } = await requestJSON('/api/personal-glossary' + (hideSingle ? '?counts=1' : ''));
    if (request !== treeRequest) return;
    personalTermCatalog = terms;
    const { visible, roots, childrenOf } = labelTreeIndex(terms, hideSingle);
    const render = term => labelBranch(term, 'personal', childrenOf(term).map(render));
    const placed = roots.filter(term => childrenOf(term).length);
    const unplaced = roots.filter(term => !childrenOf(term).length);
    if (treeMode === 'diagram' && visible.length) {
      const loose = { name: `独立词 · ${unplaced.length} 个`, virtual: true };
      const personalChildren = node => node === loose ? unplaced : childrenOf(node);
      const byId = new Map(visible.map(term => [term.id, term]));
      async function contacts(node) {
        const { links } = await requestJSON('/api/personal-term-links?' + new URLSearchParams({ term: node.id }));
        return links.flatMap(link => {
          const outgoing = link.from_id === node.id;
          const id = outgoing ? link.to_id : link.from_id;
          const classic = outgoing ? link.to_classic : link.from_classic;
          const path = outgoing ? link.to_name : link.from_name;
          const target = classic && path ? { id, path, name: path.split(' → ').at(-1), classicContact: true } : byId.get(id);
          if (!target) return [];
          const direction = ['相关', '对照'].includes(link.kind) ? '' : outgoing ? '→' : '←';
          return [{ node: target, kind: link.kind, direction, strength: link.strength }];
        });
      }
      disposeTreeDiagram = renderTreeDiagram(target, unplaced.length ? [...placed, loose] : placed,
        personalChildren, '个人词', (panel, node, contactView) => appendLabelDetails(panel, node,
          node.classicContact ? 'classic' : 'personal', contactView),
        async () => personalChildren, contacts);
      return;
    }
    target.replaceChildren(...placed.map(render));
    if (unplaced.length) {
      const { branch, contents } = treeBranch(`独立词 · ${unplaced.length} 个`);
      contents.append(...unplaced.map(render));
      target.append(branch);
    }
    if (!visible.length) target.textContent = hideSingle ? '当前筛选下没有个人词。' : '暂无个人词。';
  } catch {
    if (request === treeRequest) target.textContent = '标签读取失败，重新打开标签树重试。';
  }
}

for (const button of document.querySelectorAll('[data-side-view]')) {
  button.addEventListener('click', () => {
    for (const tab of document.querySelectorAll('[data-side-view]')) {
      const visible = tab === button;
      tab.setAttribute('aria-pressed', String(visible));
      document.getElementById(tab.dataset.sideView).hidden = !visible;
    }
    if (button.dataset.sideView === 'label-tree') void loadLabelTree();
    else {
      treeRequest++;
      void loadKeywords();
      disposeTreeDiagram?.();
      $('#side').classList.remove('tree-diagram-mode');
    }
  });
}

for (const button of document.querySelectorAll('[data-tree-kind]')) {
  button.addEventListener('click', () => {
    treeKind = button.dataset.treeKind;
    $('#tree-used-filter').hidden = treeKind !== 'classic';
    for (const tab of document.querySelectorAll('[data-tree-kind]')) tab.setAttribute('aria-pressed', String(tab === button));
    void loadLabelTree();
  });
}
$('#tree-used').addEventListener('change', () => void loadLabelTree());
hideSingleLabels.addEventListener('change', () => {
  writeLayout('hide-single-labels', hideSingleLabels.checked);
  void loadLabelTree();
});
for (const button of document.querySelectorAll('[data-tree-mode]')) {
  button.addEventListener('click', () => {
    treeMode = button.dataset.treeMode;
    for (const tab of document.querySelectorAll('[data-tree-mode]')) tab.setAttribute('aria-pressed', String(tab === button));
    void loadLabelTree();
  });
}

// 标签检索独立于三层档案搜索，保留命中节点的上级路径。
let tagGroups = [];
let tagLoad = 0;
function renderTagSearch() {
  const target = $('#tag-results');
  const query = $('#tag-query').value.trim().normalize('NFKC').toLowerCase();
  target.replaceChildren();
  for (const { kind, title, nodes, index, byId } of tagGroups) {
    const matches = new Set();
    const ancestors = new Set();
    if (query) {
      for (const node of nodes) {
        const fields = [node.name, node.id, ...(node.aliases ?? []), node.path?.replaceAll(' → ', '/')];
        if (!fields.some(value => value?.normalize('NFKC').toLowerCase().includes(query.replaceAll(' → ', '/')))) continue;
        matches.add(node.id);
        let parent = byId.get(node.parentId);
        while (parent && !ancestors.has(parent.id)) {
          ancestors.add(parent.id);
          parent = byId.get(parent.parentId);
        }
      }
      if (!matches.size) continue;
    }
    const visible = node => !query || matches.has(node.id) || ancestors.has(node.id);
    function entry(node, filtered) {
      const { branch, contents } = treeBranch(node.name);
      const summary = branch.querySelector('summary');
      summary.title = node.path || node.name;
      summary.classList.toggle('tag-match', matches.has(node.id));
      const expand = () => {
        const narrow = filtered && !matches.has(node.id);
        for (const child of index.childrenOf(node)) {
          if (!narrow || visible(child)) contents.append(entry(child, narrow));
        }
        appendLabelDetails(contents, node, kind);
      };
      if (filtered && ancestors.has(node.id) && !matches.has(node.id)) {
        branch.open = true;
        expand();
      } else {
        branch.addEventListener('toggle', () => {
          if (branch.open && !contents.childElementCount) expand();
        });
      }
      return branch;
    }
    const { branch, contents } = treeBranch(title + ' · ' + (query ? matches.size : nodes.length));
    branch.open = !!query;
    for (const root of index.roots.filter(visible)) contents.append(entry(root, !!query));
    target.append(branch);
  }
  if (!target.children.length) target.textContent = '没有匹配的标签。';
}

async function loadTagSearch() {
  const request = ++tagLoad;
  tagGroups = [];
  $('#tag-results').textContent = '正在读取标签…';
  try {
    const [{ terms }, classic] = await Promise.all([requestJSON('/api/personal-glossary'), loadClassicCatalog()]);
    if (request !== tagLoad) return;
    personalTermCatalog = terms;
    tagGroups = [
      { kind: 'personal', title: '个人标签', nodes: terms },
      { kind: 'classic', title: '经典分类', nodes: classic },
    ].map(group => ({ ...group, index: labelTreeIndex(group.nodes, false),
      byId: new Map(group.nodes.map(node => [node.id, node])) }));
    renderTagSearch();
  } catch {
    if (request === tagLoad) $('#tag-results').textContent = '读取标签失败，点击搜索重试。';
  }
}
$('#tag-query').addEventListener('input', () => {
  if (tagGroups.length) renderTagSearch();
});
$('#tag-form').addEventListener('submit', ev => {
  ev.preventDefault();
  if (tagGroups.length) renderTagSearch();
  else void loadTagSearch();
});

$('#searchform').addEventListener('submit', ev => {
  ev.preventDefault();
  void searchArchive();
});
$('#search-more').addEventListener('click', () => searchArchive(true));
$('#search-layers').addEventListener('click', ev => {
  const button = ev.target.closest('button[data-layer]');
  if (!button) return;
  const tags = button.dataset.layer === 'tags';
  for (const tab of $('#search-layers').querySelectorAll('button')) tab.setAttribute('aria-pressed', String(tab === button));
  $('#tag-search').hidden = !tags;
  $('#layer-search').hidden = tags;
  $('#detail').hidden = true;
  if (tags) {
    void loadTagSearch();
    $('#tag-query').focus();
    return;
  }
  if (searchLayer !== button.dataset.layer) {
    if (activeChip) {
      resetChip();
      $('#searchq').value = '';
    }
    $('#keyword-kind').value = '';
    $('#keyword-filter').value = '';
  }
  searchLayer = button.dataset.layer;
  void loadKeywords();
  if ($('#searchq').value.trim() || $('#search-from').value || $('#search-to').value ||
      $('#search-conversation').value || $('#search-counterpart').value.trim() || $('#search-current').checked) void searchArchive();
  else clearSearch();
});

/* 点击按关联 ID 检索，手动编辑后恢复文本搜索。 */
let keywords = [];
let activeChip = null;
let keywordRequest = 0;
const kindNames = { classic: '经典分类', personal: '个人标签', keyword: '摘要关键词', topic: '主题名称' };

function resetChip() {
  activeChip = null;
  $('#keyword-list .keyword[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
}

function renderKeywords() {
  const list = $('#keyword-list');
  const filter = $('#keyword-filter').value.trim().toLowerCase();
  const kind = $('#keyword-kind').value;
  list.replaceChildren();
  list.hidden = !kind;
  $('#keyword-filter').hidden = !kind;
  if (!kind) return;
  for (const row of keywords) {
    if (kind && row.kind !== kind) continue;
    if (filter && !row.name.toLowerCase().includes(filter)) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'keyword';
    chip.dataset.kind = row.kind;
    chip.textContent = row.kind === 'classic' ? row.name.split(' → ').at(-1) : row.name;
    chip.title = kindNames[row.kind] + ' · ' + row.name;
    chip.setAttribute('aria-pressed', String(activeChip?.kind === row.kind && activeChip.key === row.key));
    chip.addEventListener('click', () => {
      resetChip();
      activeChip = row;
      chip.setAttribute('aria-pressed', 'true');
      $('#searchq').value = chip.textContent;
      void searchArchive();
    });
    list.append(chip);
  }
  if (!list.children.length) list.textContent = filter ? '没有匹配的标签。' : '本层暂无标签。';
}

async function loadKeywords() {
  const request = ++keywordRequest;
  const list = $('#keyword-list');
  const selector = $('#keyword-kind');
  const kinds = searchLayer === 'l0' ? [] : [searchLayer === 'l1' ? 'keyword' : 'topic'];
  const current = selector.value;
  selector.replaceChildren(...(kinds.length ? [] : [new Option('直接搜原文', '')]),
    ...[...kinds, 'personal', 'classic'].map(k => new Option(kindNames[k], k)));
  selector.value = current;
  if (selector.selectedIndex < 0) selector.selectedIndex = 0;
  keywords = [];
  list.hidden = !selector.value;
  $('#keyword-filter').hidden = !selector.value;
  list.textContent = '正在读取标签…';
  list.scrollTop = 0;
  try {
    const rows = await requestJSON('/api/keywords?layer=' + searchLayer);
    if (request !== keywordRequest) return;
    keywords = rows;
    renderKeywords();
  } catch {
    if (request === keywordRequest) list.textContent = '读取标签失败，请重新选择层级。';
  }
}

$('#searchq').addEventListener('input', resetChip);
$('#keyword-filter').addEventListener('input', renderKeywords);
$('#keyword-kind').addEventListener('change', () => {
  $('#keyword-filter').value = '';
  if (activeChip) {
    resetChip();
    $('#searchq').value = '';
    clearSearch();
  }
  renderKeywords();
});
loadKeywords();

$('#search-current').addEventListener('change', ev => {
  if (ev.target.checked) $('#search-conversation').value = '';
  clearSearch();
});
$('#search-conversation').addEventListener('change', ev => {
  if (ev.target.value) $('#search-current').checked = false;
  clearSearch();
});
$('#search-counterpart').addEventListener('change', clearSearch);
if (!readOnly) requestJSON('/api/model').then(model => {
  modelWindow = model.contextWindow;
  if (turnStats) showMetrics(turnStats);
}).catch(() => {});

$('#new-conversation').addEventListener('click', async () => {
  if (streaming || savingConversation) return;
  savingConversation = true;
  renderConversations();
  let row;
  try {
    row = await requestJSON('/api/sessions', 'POST', {});
    conversations.push(row);
    $('#local-conversations').open = true;
  } catch (error) {
    statusEl.textContent = '创建失败：' + error.message;
  } finally {
    savingConversation = false;
    renderConversations();
  }
  if (row) {
    if (!wideScreen.matches) setPane('conversations', false, true);
    await showConversation(row);
  }
});

async function saveConversation(change, id = selected?.id) {
  if (!id || savingConversation) return false;
  savingConversation = true;
  const fields = ['#conversation-title', '#conversation-counterpart', '#save-conversation-identity',
    '#conversation-searchable', '#conversation-prefs', '#conversation-memory-search', '#conversation-web-search', '#memory-strength'].map($);
  for (const field of fields) field.disabled = true;
  renderConversations();
  try {
    const row = await requestJSON('/api/sessions', 'PATCH', { id, ...change });
    conversations = conversations.map(item => item.id === row.id ? row : item);
    if (selected?.id === row.id) {
      selected = row;
      if ('participates' in change) { clearSearch(); void loadKeywords(); }
      if ('title' in change) showConversationTitle(row.title);
    }
    statusEl.textContent = 'title' in change ? '已保存标题和对方' : '已更新对话工具';
    return true;
  } catch (error) {
    if (selected) {
      $('#conversation-searchable').checked = !!selected.searchable;
      $('#conversation-prefs').checked = !!selected.aiPreferences;
      $('#conversation-memory-search').checked = !!selected.memorySearch;
      $('#conversation-web-search').checked = !!selected.webSearch;
    }
    statusEl.textContent = '保存失败：' + error.message;
    return false;
  } finally {
    savingConversation = false;
    for (const field of fields) field.disabled = false;
    renderMemoryStrength(selected?.memoryStrength);
    renderConversations();
  }
}

const conversationEdit = $('#conversation-edit');
const conversationEditError = $('#conversation-edit-error');
const conversationSummaryStatus = $('#conversation-edit-summary-status');
const cancelConversationEdit = $('#cancel-conversation-edit');
let summarizingConversation;

function openConversationEdit(convo) {
  conversationEdit.dataset.id = convo.id;
  conversationEditError.hidden = true;
  conversationSummaryStatus.hidden = summarizingConversation !== convo.id;
  if (!conversationSummaryStatus.hidden) conversationSummaryStatus.textContent = '正在整理…';
  $('#conversation-title').value = convo.title;
  $('#conversation-counterpart').value = convo.counterpart ?? '';
  conversationEdit.showModal();
}

$('#delete-conversation').addEventListener('click', async () => {
  const row = conversations.find(c => c.id === conversationEdit.dataset.id);
  if (!row || savingConversation || streaming || readOnly) return;
  const branches = row.branches ? `及其 ${row.branches} 个分支` : '';
  if (!window.confirm(`确定删除 #${row.number}「${row.title}」${branches}？\n\n将删除对话原文、图片、摘要、主题和相关标注。共享标签和独立文档保留。此操作无法撤销。`)) return;
  savingConversation = true;
  const controls = [...conversationEdit.querySelectorAll('button')].filter(b => !b.disabled);
  controls.forEach(b => b.disabled = true);
  conversationEditError.hidden = true;
  try {
    const res = await fetch('/api/sessions', { method: 'DELETE', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...row, confirm: true }) });
    const result = await res.json();
    if (!res.ok || result.deleted !== row.id) throw new Error(result.error || '删除失败');
    if (result.leftovers) window.alert(`对话已删除，有 ${result.leftovers} 个图片文件未能清理。`);
    conversations = conversations.filter(c => c.id !== row.id);
    conversationEdit.close();
    if (selected?.id === row.id) {
      const url = new URL(location.href);
      url.searchParams.delete('chat');
      location.replace(url.href);
    } else {
      clearSearch();
      renderConversations();
    }
  } catch (err) {
    conversationEditError.textContent = err.message;
    conversationEditError.hidden = false;
  } finally {
    savingConversation = false;
    controls.forEach(b => b.disabled = false);
    renderConversations();
  }
});
cancelConversationEdit.addEventListener('click', () => conversationEdit.close());
conversationEdit.addEventListener('cancel', ev => { if (savingConversation) ev.preventDefault(); });
conversationEdit.addEventListener('close', () => {
  $(`[data-conversation-edit="${CSS.escape(conversationEdit.dataset.id)}"]`)?.focus({ preventScroll: true });
});
$('#conversation-settings').addEventListener('submit', async ev => {
  ev.preventDefault();
  conversationEditError.hidden = true;
  cancelConversationEdit.disabled = true;
  const saved = await saveConversation({
    title: $('#conversation-title').value,
    counterpart: $('#conversation-counterpart').value,
  }, conversationEdit.dataset.id);
  cancelConversationEdit.disabled = false;
  if (saved) conversationEdit.close();
  else {
    conversationEditError.textContent = statusEl.textContent;
    conversationEditError.hidden = false;
  }
});
$('#conversation-searchable').addEventListener('change', ev => {
  void saveConversation({ participates: ev.target.checked });
});
$('#conversation-web-search').addEventListener('change', ev => {
  void saveConversation({ webSearch: ev.target.checked });
});
$('#conversation-memory-search').addEventListener('change', ev => {
  void saveConversation({ memorySearch: ev.target.checked });
});
$('#summarize-conversation').addEventListener('click', async ev => {
  const id = conversationEdit.dataset.id;
  if (!id || savingConversation || summarizingConversation) return;
  const button = ev.currentTarget;
  summarizingConversation = id;
  button.disabled = true;
  const showStatus = message => {
    if (selected?.id === id) statusEl.textContent = message;
    if (conversationEdit.open && conversationEdit.dataset.id === id) {
      conversationSummaryStatus.textContent = message;
      conversationSummaryStatus.hidden = false;
    }
  };
  showStatus('正在整理…');
  try {
    const { done, none, failed, remaining } = await requestJSON('/api/sessions/summarize?' + new URLSearchParams({ sessionId: id }), 'POST');
    showStatus(done + none + failed + remaining === 0
      ? '没有待整理回合'
      : `已整理 ${done} 轮，空结果 ${none} 轮，失败 ${failed} 轮，待处理 ${remaining} 轮`);
  } catch (error) {
    showStatus('整理失败：' + error.message);
  } finally {
    summarizingConversation = undefined;
    void loadKeywords();
    button.disabled = false;
  }
});


let mcpServers = [], mcpDraft, mcpBusy = false;
$('#conversation-prefs').onchange = e => void saveConversation({aiPreferences:e.target.checked});
{
  const dialog=$('#prefs-dialog'), form=$('#pref-form'), note=$('#prefs-status');
  const field=form.querySelector('textarea'), scope=form.querySelector('select'), submit=form.querySelector('[type=submit]');
  const names={global:'全局',sea:'时间海'}, actions={add:'新增',update:'修改',merge:'合并',lock:'锁定',unlock:'解锁',delete:'删除'};
  let editing=null, busy=false;
  function edit(item) {
    editing=item;
    field.value=item?.text || '';
    scope.value=item?.scope || 'global';
    submit.textContent=item?'保存修改':'添加偏好';
    $('#pref-cancel').hidden=!item;
    if(item) field.focus();
  }
  function render({items,history}) {
    const list=$('#prefs-items'), log=$('#prefs-log');
    list.replaceChildren();
    log.replaceChildren();
    note.textContent=items.length+' / 24 条';
    for(const item of items) {
      const card=document.createElement('article'), bar=document.createElement('div'), body=document.createElement('div');
      bar.className='pref-bar';
      bar.textContent=names[item.scope]+(item.locked?' · 已锁定':'');
      body.textContent=item.text;
      card.append(body,bar);
      function button(label,fn) {
        const b=document.createElement('button');
        b.type='button'; b.textContent=label; b.onclick=fn; bar.append(b);
      }
      const ref={id:item.id,rev:item.rev};
      if(!item.locked) button('编辑',()=>edit(item));
      button(item.locked?'解锁':'锁定',()=>request({action:item.locked?'unlock':'lock',...ref}));
      if(!item.locked) button('删除',()=>{if(confirm('删除这条偏好？修改记录仍会保留。')) void request({action:'delete',...ref});});
      list.append(card);
    }
    for(const h of history) {
      const row=document.createElement('article'), after=JSON.parse(h.after_json), before=JSON.parse(h.before_json);
      const desc=r=>'['+names[r.scope]+'] '+r.text;
      row.textContent=new Date(h.at).toLocaleString()+' · '+h.actor+' '+actions[h.action]+
        (h.session?(h.number?' · 对话 #'+h.number:' · 原对话已删除'):'')+'\n'+
        [before.map(desc).join('\n'),after?desc(after):''].filter(Boolean).join('\n→ ');
      if(h.source && h.number) {
        const link=document.createElement('a');
        link.href='/?chat='+h.number+'&source='+encodeURIComponent(h.source);
        link.target='_blank'; link.rel='noopener'; link.textContent='查看原话';
        row.append(document.createElement('br'),link);
      }
      log.append(row);
    }
  }
  async function request(payload) {
    if(busy) return;
    busy=true;
    note.textContent='处理中…';
    try {
      const res=await fetch('/api/preferences',{method:'POST',headers:{'content-type':'application/json','x-asterlogue-mcp':'1'},body:JSON.stringify(payload)});
      const data=await res.json();
      if(!res.ok) throw Error(data.error);
      render(data);
      if(payload.action==='update'||payload.action==='add'||editing?.id===payload.id) edit(null);
    } catch(err) {note.textContent=err.message;} finally {busy=false;}
  }
  $('#manage-prefs').onclick=()=>{
    $('#composer-tools').open=false;
    edit(null);
    dialog.showModal();
    void request({action:'list'});
  };
  $('#prefs-close').onclick=()=>dialog.close();
  $('#pref-cancel').onclick=()=>edit(null);
  form.onsubmit=e=>{
    e.preventDefault();
    void request({action:editing?'update':'add',id:editing?.id,rev:editing?.rev,text:field.value,scope:scope.value});
  };
}

const mcpDialog = $('#mcp-dialog'), mcpStatus = $('#mcp-status');
const mcpKey = id => 'asterlogue.mcp.' + id;
const mcpSelections = new Map();
function enabledMcp(id) {
  if (!id || readOnly) return [];
  let ids = mcpSelections.get(id);
  try { ids ??= JSON.parse(localStorage.getItem(mcpKey(id)) || '[]'); } catch {}
  return mcpServers.filter(s => Array.isArray(ids) && ids.includes(s.id)).map(s => s.id);
}
function renderMcpSwitches() {
  const box = $('#mcp-switches');
  box.replaceChildren();
  box.hidden = !selected || !mcpServers.length;
  if (box.hidden) return;
  const id = selected.id;
  for (const server of mcpServers) {
    const label = document.createElement('label'), check = document.createElement('input');
    label.className = 'search-toggle';
    label.title = (server.sea ? '早期档案，OCR 未全面校对。原图未经隐私遮挡，模型可按需复看。\n' : '') + '模型可自动调用：' + server.tools.map(t => t.name).join('、');
    check.type = 'checkbox';
    check.checked = enabledMcp(id).includes(server.id);
    check.onchange = () => {
      const ids = new Set(enabledMcp(id));
      if (check.checked) ids.add(server.id); else ids.delete(server.id);
      mcpSelections.set(id, [...ids]);
      try { localStorage.setItem(mcpKey(id), JSON.stringify([...ids])); } catch {}
    };
    label.append(check, ' MCP · ' + server.name);
    box.append(label);
  }
}
async function mcpRequest(action, fields = {}) {
  const res = await fetch('/api/mcp', {method:'POST', headers:{'content-type':'application/json','x-asterlogue-mcp':'1'},
    body:JSON.stringify({action,...fields})});
  const result = await res.json();
  if (!res.ok) throw Error(result.error || '请求失败');
  return result;
}
async function mcpAction(task) {
  if (mcpBusy) return;
  mcpBusy = true;
  mcpStatus.textContent = '处理中…';
  $('#mcp-fields').disabled = $('#mcp-choice').disabled = true;
  try { await task(); } catch (e) { mcpStatus.textContent = e.message; }
  finally { mcpBusy = false; $('#mcp-fields').disabled = $('#mcp-choice').disabled = false; }
}
function mcpPreview(preview, selectedTools) {
  mcpDraft = preview;
  $('#mcp-fields').hidden = $('#mcp-list').hidden = !!preview;
  $('#mcp-choice').hidden = !preview;
  $('#mcp-tools').replaceChildren();
  mcpStatus.textContent = '';
  if (!preview) return;
  $('#mcp-choice-title').textContent = preview.name + ' · 可用工具 ' + preview.tools.length;
  for (const t of preview.tools) {
    const row = document.createElement('label'), check = document.createElement('input');
    const text = document.createElement('span'), detail = document.createElement('small');
    check.type = 'checkbox'; check.checked = selectedTools.includes(t.name); check.value = t.name;
    detail.textContent = t.description;
    text.append(t.name, detail); row.append(check,text); $('#mcp-tools').append(row);
  }
  mcpDialog.scrollTop = 0;
}
async function refreshMcp() {
  mcpServers = (await mcpRequest('list')).servers;
  seaSource = mcpServers.some(s=>s.sea) ? await mcpRequest('seaTree') : undefined;
  renderSeaLibrary();
  $('#mcp-count').textContent = mcpServers.length ? '已配置 ' + mcpServers.length + ' 个服务' : '尚未添加';
  renderMcpSwitches();
  const list = $('#mcp-list');
  list.replaceChildren();
  for (const s of mcpServers) {
    const row = document.createElement('div'), title = document.createElement('span');
    row.className = 'mcp-row';
    title.textContent = s.name + ' · ' + s.type + ' · ' + s.tools.length + ' 项';
    title.title = s.tools.map(t=>t.name).join('、');
    row.append(title);
    const action = (label,handler) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
      b.onclick = () => mcpAction(handler); row.append(b);
    };
    action('重测 / 选工具', async () => {
      if (!confirm('重新连接 ' + s.name + ' 并获取工具？本地服务会重新执行已保存的启动命令。')) { mcpStatus.textContent=''; return; }
      const r = await mcpRequest('test',{id:s.id});
      mcpPreview(r.preview,r.selected);
    });
    action('移除',async () => {
      if (confirm('从星轨移除「' + s.name + '」和它的本地配置？')) {
        await mcpRequest('remove',{id:s.id}); await refreshMcp();
      }
      mcpStatus.textContent = '';
    });
    list.append(row);
  }
}
function mcpClear() {
  mcpPreview();
  for (const id of ['json','url','command','args','extra','name']) $('#mcp-'+id).value = '';
}
$('#manage-mcp').onclick = () => {
  settingsMenu.open = false;
  mcpDialog.showModal();
  void mcpAction(async()=>{await refreshMcp(); mcpStatus.textContent='';});
};
$('#mcp-close').onclick = () => mcpDialog.close();
mcpDialog.addEventListener('close',mcpClear);
$('#mcp-kind').onchange = () => {
  const kind = $('#mcp-kind').value;
  for (const [id,show] of Object.entries({json:kind==='json',url:kind==='http',command:kind==='stdio',args:kind==='stdio',extra:kind!=='json'}))
    $('#mcp-'+id+'-box').hidden = !show;
  $('#mcp-extra-label').textContent = kind==='http' ? '请求头 JSON（可选）' : '环境变量 JSON（可选）';
  $('#mcp-extra').value = '';
};
$('#mcp-test').onclick = () => mcpAction(async () => {
  let name = $('#mcp-name').value.trim(), config;
  const kind = $('#mcp-kind').value;
  try {
    if (kind==='json') {
      config = JSON.parse($('#mcp-json').value);
      if (config?.mcpServers) {
        const entries = Object.entries(config.mcpServers);
        if (entries.length!==1) throw Error('每次请只粘贴一个 MCP 服务');
        name ||= entries[0][0]; config = entries[0][1];
      }
    } else {
      const extra = JSON.parse($('#mcp-extra').value.trim() || '{}');
      config = kind==='http' ? {url:$('#mcp-url').value.trim(),headers:extra}
        : {command:$('#mcp-command').value.trim(),args:$('#mcp-args').value.split(/\r?\n/).filter(Boolean),env:extra};
    }
  } catch(e) { throw e instanceof SyntaxError ? Error('JSON 格式有误，请检查引号和路径中的反斜杠') : e; }
  if (!name || !config) throw Error('请填写名称和服务配置');
  if (config.command && !confirm('将以当前用户权限运行以下本地程序。请核对命令和参数，只运行可信服务。\n\n'+JSON.stringify([config.command,config.args??[]]))) {
    mcpStatus.textContent='已取消'; return;
  }
  const r = await mcpRequest('test',{name,config});
  if (mcpDialog.open) mcpPreview(r.preview,r.selected);
});
$('#mcp-back').onclick = () => mcpPreview();
$('#mcp-save').onclick = () => mcpAction(async () => {
  const tools = [...document.querySelectorAll('#mcp-tools input:checked')].map(e=>e.value);
  await mcpRequest('save',{token:mcpDraft.id,tools});
  mcpClear(); await refreshMcp();
  mcpStatus.textContent = '已保存，请在对话小锤子中勾选此服务。';
});
if (!readOnly) void refreshMcp().catch(()=>{$('#mcp-count').textContent='未能读取服务';});

(async () => {
  try {
    conversations = await requestJSON('/api/sessions');
    void loadImportedFolders().catch(() => {});
    renderKeywords();
    const number = new URLSearchParams(location.search).get('chat');
    const convo = conversations.find(item => String(item.number) === number) ?? conversations[0];
    if (convo) await showConversation(convo,new URLSearchParams(location.search).get('source'));
    else statusEl.textContent = readOnly ? '暂无对话' : '点「＋ 新建」开始';
  } catch (error) {
    statusEl.textContent = '读取对话列表失败：' + error.message;
  }
})();
