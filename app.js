'use strict';
/* 教學進度追蹤 —— 通用模板
 * 本檔案不含任何學校/教師/班別資料。所有「原定進度」與班別設定
 * 都在使用者自己的私有 Gist 裡（plan.json），啟動時透過 GitHub API 讀取。
 * 實際進度、備註另外存在 localStorage，並同步到另一個私有 Gist 的 progress.json。
 * 兩份 Gist 都只存在使用者自己帳號底下，這個公開 repo 裡看不到任何個人資料。
 */

// ---------- 常數 ----------
const LS_DATA = 'tp.data';
const LS_TOKEN = 'tp.token';
const LS_GIST = 'tp.gist';
const LS_PGIST = 'tp.pgist';
const LS_PLAN_CACHE = 'tp.plancache';
const LS_VIEW = 'tp.view';
const LS_CLASS = 'tp.class';
const GIST_FILE = 'progress.json';
const PLAN_FILE = 'plan.json';
const API = 'https://api.github.com';

/* 狀態 = 這一節課「教到哪裡」。w 是計入完成度的節數。
   課堂本身沒發生（放假、活動、排錯）不是狀態，是「取消課節」，見 DATA.off。
   停課／調課是舊版寫法，skip 表示不列入應上與完成度，留著只為讀得懂舊資料。 */
const STATES = {
  done:   { label: '已上完', cls: 'done',  sym: '\u2713', w: 1 },
  part:   { label: '部分',   cls: 'part',  sym: '\u2013', w: 0.5 },
  delay:  { label: '未完成', cls: 'delay', sym: '\u21B7', w: 0 },
  cancel: { label: '停課',   cls: 'off',   sym: '\u2715', w: 0, skip: true },  // 舊資料相容
  moved:  { label: '調課',   cls: 'off',   sym: '\u2192', w: 0, skip: true }   // 舊資料相容
};
const PICK = ['done', 'part', 'delay'];
/* 「未完成／部分」可以另外標 m（已補回）：狀態照實保留，
   但缺的進度已經排進後面的課節（借堂、併堂、刪減複習等），這一節改算一整節，不再算落後。 */
const MAKEUP = ['delay', 'part'];
const madeUp = r => !!(r && r.m && MAKEUP.includes(r.s));
const CYCLE = ['', 'done', 'part', 'delay'];
const DOW = ['日', '一', '二', '三', '四', '五', '六'];

/* 沒有在 plan.json 指定顏色時的預設色盤（CVD 友善） */
const DEFAULT_PALETTE = ['#e34948', '#2a78d6', '#0F8F63', '#1baf7a', '#5FC9A0', '#4a3aa7', '#8577d6', '#C08A2E', '#7A6FA8', '#B23A6B'];
const colorOf = c => COLOR[c.id] || c.color || '#5C6B73';

function printClassOf(cid) {
  return PRINT_CLASSES.find(x => x.id === cid) || { id: cid, name: cid, color: '#5C6B73' };
}
function printCost(p) {
  const unit = PRINT_RATE[p.color] || 0;
  return unit * (Number(p.sheets) || 0) * (Number(p.copies) || 0);
}

const TASK_RULES = [
  { re: /統測/,            type: 'test', tag: '統測' },
  { re: /考試/,            type: 'test', tag: '考試' },
  { re: /測驗/,            type: 'test', tag: '測驗' },
  { re: /堂課/,            type: 'quiz', tag: '堂課' },
  { re: /實驗/,            type: 'lab',  tag: '實驗' },
  { re: /工作紙/,          type: 'ws',   tag: '工作紙' },
  { re: /功課|作業|北大綠卡/, type: 'hw', tag: '功課' }
];

// ---------- 狀態 ----------
let DATA = { v: 1, updated: null, rec: {}, task: {}, over: {}, extra: {}, print: {}, tomb: {}, off: {}, schedule: {} };
let view = localStorage.getItem(LS_VIEW) || 'today';
if (view === 'week' || view === 'class') view = 'cal';
let classFilter = localStorage.getItem(LS_CLASS) || 'all';
let weekOffset = 0;
let monthOffset = 0;
let calMode = localStorage.getItem('tp.calmode') || 'month';
let selDay = null;
let syncState = 'off';
let inlineOpen = false;
let prLast = { date: null, cid: null, color: 'bw' };
let editingPrintId = null;
let printClassFilter = localStorage.getItem('tp.pclass') || 'all';

// ---------- 工具 ----------
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dObj = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const fmtMD = s => { const d = dObj(s); return `${d.getMonth() + 1}/${d.getDate()}`; };
const dowOf = s => DOW[dObj(s).getDay()];

const TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=gist&description=teaching-progress';
function tokenHelpHtml() {
  return `還沒有的話，點這裡建立（已經幫你勾好 <code>gist</code> 權限）：
    <a href="${TOKEN_URL}" target="_blank" rel="noopener">開新分頁建立 Token</a><br>
    有效期選 No expiration，最下面按 Generate token，複製出現的那一長串文字（只顯示這一次）。`;
}
function planGistHelpHtml() {
  return `還沒有的話，把課節表（Excel/PDF/課表照片都可以）交給 Claude，
    請它照這個 repo 裡的 <code>SETUP_PROMPT.md</code> 幫你整理並建立；
    或自己到 <a href="https://gist.github.com" target="_blank" rel="noopener">gist.github.com</a> 手動建一個 <b>secret</b> gist。`;
}
function toast(msg, undo) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  if (undo) {
    const b = document.createElement('button');
    b.textContent = '復原'; b.onclick = () => { t.classList.remove('show'); undo(); };
    t.appendChild(b);
  }
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), undo ? 8000 : 2200);
}

// ---------- 資料 ----------
function loadLocal() {
  try {
    const raw = localStorage.getItem(LS_DATA);
    if (raw) {
      const d = JSON.parse(raw);
      DATA = Object.assign({ v: 1, updated: null, rec: {}, task: {}, over: {}, extra: {}, print: {}, tomb: {}, off: {} }, d);
      DATA.rec = DATA.rec || {}; DATA.task = DATA.task || {}; DATA.over = DATA.over || {}; DATA.extra = DATA.extra || {}; DATA.print = DATA.print || {}; DATA.tomb = DATA.tomb || {}; DATA.off = DATA.off || {}; DATA.schedule = DATA.schedule || {};
    }
  } catch (e) { console.warn('本機資料讀取失敗', e); }
}
function saveLocal() {
  DATA.updated = new Date().toISOString();
  try { localStorage.setItem(LS_DATA, JSON.stringify(DATA)); } catch (e) { console.warn(e); }
}
function touch() { saveLocal(); render(); queueSync(); }
/* 刪除後保留標記，避免舊資料同步時使已刪除的項目重新出現。 */
function markDeleted(collection, id) {
  DATA.tomb = DATA.tomb || {};
  DATA.tomb[collection + ':' + id] = 1;
}
/* 取消課節：這一格根本不算課（放假、學校活動、課表排錯、加開加錯）。
   原定課節表是唯讀的，所以取消記在這裡，不會動到 plan.json。
   復原時寫 0 而不是整筆刪掉，同步合併才不會被舊版本的 1 蓋回來。 */
function isOff(l) { return !!(DATA.off && DATA.off[l.id || l]); }
function setOff(id, on) {
  DATA.off = DATA.off || {};
  DATA.off[id] = on ? 1 : 0;
  touch();
}

// ---------- 課節索引（等 plan.json 載入後才會有內容） ----------
let PLAN = null, CLASSES = [], byId = {};
let COLOR = {}, PRINT_CLASSES = [], CLASS_SIZE = {}, GROUPS = [], PRINT_RATE = { bw: 0, color: 0 };

function initPlan(p) {
  PLAN = p;
  // 調課及刪除套用到顯示用副本，保留原定課表的來源資料。
  CLASSES = (PLAN.classes || []).map(c => ({
    ...c,
    lessons: (c.lessons || []).filter(l => !DATA.tomb['lesson:' + l.id]).map(l => ({ ...l }))
  }));
  byId = {};
  CLASSES.forEach(c => { c.lessons.forEach((l, i) => { l.cid = c.id; l.idx = i; byId[l.id] = l; }); });
  COLOR = Object.assign({}, PLAN.colors || {});
  CLASSES.forEach((c, ci) => { if (!COLOR[c.id]) COLOR[c.id] = c.color || DEFAULT_PALETTE[ci % DEFAULT_PALETTE.length]; });
  PRINT_CLASSES = PLAN.printClasses || CLASSES.map(c => ({ id: c.id, name: c.name, color: colorOf(c) }));
  CLASS_SIZE = PLAN.classSize || {};
  GROUPS = PLAN.groups || [];
  PRINT_RATE = PLAN.printRate || { bw: 0, color: 0 };
  loadExtras();
  applySchedules();
}

function removePlanLesson(id) {
  if (!byId[id]) return;
  markDeleted('lesson', id);
  initPlan(PLAN);
  touch();
}

function periodNumber(period) {
  const digits = String(period ?? '').normalize('NFKC').match(/\d+/);
  return digits ? Number(digits[0]) : Infinity;
}

function compareLessons(a, b) {
  const dateOrder = a.date.localeCompare(b.date);
  if (dateOrder) return dateOrder;
  const aPeriod = periodNumber(a.period);
  const bPeriod = periodNumber(b.period);
  if (aPeriod !== bPeriod) return aPeriod - bPeriod;
  return (a.period || '').localeCompare(b.period || '', 'zh-Hant', { numeric: true });
}
function applySchedules() {
  Object.entries(DATA.schedule || {}).forEach(([id, s]) => {
    const l = byId[id];
    if (!l || s.reset) return;
    const dest = CLASSES.find(c => c.id === s.cid);
    if (!dest) return; // 設定已移除的班別先保留調整記錄，課節仍顯示在原班。
    const source = CLASSES.find(c => c.id === l.cid);
    if (source !== dest) {
      source.lessons = source.lessons.filter(x => x.id !== id);
      dest.lessons.push(l);
    }
    Object.assign(l, { cid: s.cid, date: s.date, period: s.period });
  });
  CLASSES.forEach(c => {
    c.lessons.sort(compareLessons);
    c.lessons.forEach((l, i) => { l.idx = i; });
  });
}
function scheduleOf(l) {
  return { cid: l.cid, date: l.date, period: l.period || '' };
}
function validSchedule(s) {
  return CLASSES.some(c => c.id === s.cid) && /^\d{4}-\d{2}-\d{2}$/.test(s.date)
    && !isNaN(dObj(s.date)) && isoOf(dObj(s.date)) === s.date;
}
function setSchedule(id, s) {
  DATA.schedule[id] = { ...s, updated: new Date().toISOString() };
  initPlan(PLAN);
}
function moveLesson(id, changes) {
  const l = byId[id]; if (!l) return;
  const before = scheduleOf(l), after = { ...before, ...changes };
  if (!validSchedule(after) || JSON.stringify(before) === JSON.stringify(after)) return;
  setSchedule(id, after);
  selDay = after.date;
  touch();
  const slot = [fmtMD(after.date), after.period].filter(Boolean).join(' ');
  toast('已移到 ' + slot
    + ' · ' + CLASSES.find(c => c.id === after.cid).name, () => {
      setSchedule(id, before); selDay = before.date; touch(); toast('已復原移動');
    });
}
function loadPlanCache() {
  try {
    const raw = localStorage.getItem(LS_PLAN_CACHE);
    if (raw) { initPlan(JSON.parse(raw)); return true; }
  } catch (e) { console.warn('課程設定快取讀取失敗', e); }
  return false;
}
async function refreshPlan(silent) {
  const gid = localStorage.getItem(LS_PGIST);
  if (!gid || !localStorage.getItem(LS_TOKEN)) return;
  try {
    const g = await gh('/gists/' + gid);
    const f = g.files && g.files[PLAN_FILE];
    if (!f) { if (!silent) toast('這個 Gist 裡沒有 ' + PLAN_FILE); return; }
    const txt = f.truncated ? await (await fetch(f.raw_url)).text() : f.content;
    const p = JSON.parse(txt);
    localStorage.setItem(LS_PLAN_CACHE, JSON.stringify(p));
    initPlan(p);
    render();
    if (!silent) toast('課程設定已更新');
  } catch (e) {
    console.warn('課程設定讀取失敗', e);
    if (!silent) toast('課程設定讀取失敗：' + e.message);
  }
}

// ---------- 加開課節（不在原定課節表裡，使用者自己排的） ----------
function injectExtra(id, e) {
  if (byId[id]) return;
  const c = CLASSES.find(x => x.id === e.cid); if (!c) return;
  const l = { id, date: e.date, period: e.period || '', plan: e.plan || '', src: '加開', cid: e.cid };
  c.lessons.push(l);
  c.lessons.sort(compareLessons);
  byId[id] = l;
}
function loadExtras() {
  Object.keys(DATA.extra || {}).forEach(id => {
    if (DATA.tomb && DATA.tomb['extra:' + id]) { delete DATA.extra[id]; return; }
    injectExtra(id, DATA.extra[id]);
  });
}
function addExtraLesson(cid, date, period, plan) {
  const id = 'extra-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  DATA.extra[id] = { cid, date, period: period || '', plan };
  injectExtra(id, DATA.extra[id]);
  touch();
  return id;
}
function removeExtraLesson(id) {
  const l = byId[id]; if (!l) return;
  const c = CLASSES.find(x => x.id === l.cid);
  if (c) c.lessons = c.lessons.filter(x => x.id !== id);
  delete byId[id];
  delete DATA.extra[id];
  delete DATA.rec[id];
  delete DATA.over[id];
  delete DATA.schedule[id];
  if (DATA.off) delete DATA.off[id];
  markDeleted('extra', id);
  touch();
}

// ---------- 代印工作紙 ----------
function addPrint(p) {
  const id = 'pr-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  DATA.print[id] = p;
  touch();
  return id;
}
function removePrint(id) { delete DATA.print[id]; markDeleted('print', id); touch(); }
function addPrintFromForm() {
  const cid = $('prCid').value, date = $('prDate').value || todayISO(), name = $('prName').value.trim();
  const sheets = Math.max(1, Number($('prSheets').value) || 1), copies = Math.max(1, Number($('prCopies').value) || 1);
  const color = $('prColor').value, note = $('prNote').value.trim();
  if (!name) { toast('請填「印了什麼」'); $('prName').focus(); return; }
  addPrint({ cid, date, name, sheets, copies, color, note: note || undefined });
  prLast = { date, cid, color };
  toast('已加入');
  if ($('prName')) $('prName').focus();
}
function savePrintEdit(id, row) {
  const p = DATA.print[id]; if (!p || !row) { editingPrintId = null; render(); return; }
  const get = f => { const el = row.querySelector('[data-f="' + f + '"]'); return el ? el.value : ''; };
  const name = get('name').trim();
  if (!name) { toast('請填「印了什麼」'); return; }
  DATA.print[id] = {
    cid: get('cid'), date: get('date') || p.date, name,
    sheets: Math.max(1, Number(get('sheets')) || 1), copies: Math.max(1, Number(get('copies')) || 1),
    color: get('color'), note: get('note').trim() || undefined
  };
  editingPrintId = null;
  touch();
  toast('已更新');
}

function activeClasses() {
  if (classFilter === 'all') return CLASSES;
  const g = GROUPS.find(x => x.id === classFilter);
  if (g) return CLASSES.filter(c => g.ids.includes(c.id));
  return CLASSES.filter(c => c.id === classFilter);
}
function classOptions() {
  return `<option value="all"${classFilter === 'all' ? ' selected' : ''}>全部班別</option>`
    + GROUPS.map(g => `<option value="${g.id}"${classFilter === g.id ? ' selected' : ''}>${esc(g.name)}</option>`).join('')
    + CLASSES.map(c => `<option value="${c.id}"${classFilter === c.id ? ' selected' : ''}>　${esc(c.name)}</option>`).join('');
}
/* 從一組班名中抽出各自的辨識部分（去掉共同前綴／後綴），
   例如「初一甲 代數／初一甲 幾何」→「代數／幾何」，「初二丙 物理／初二丁 物理」→「丙／丁」 */
function shortLabels(names) {
  if (names.length <= 1) return names.slice();
  let pre = names[0];
  names.forEach(n => { while (pre && !n.startsWith(pre)) pre = pre.slice(0, -1); });
  let suf = names[0];
  names.forEach(n => { while (suf && !n.endsWith(suf)) suf = suf.slice(1); });
  if (pre.length + suf.length >= Math.min(...names.map(n => n.length))) return names.slice();
  return names.map(n => n.slice(pre.length, n.length - suf.length).trim() || n);
}
function classTabs() {
  let h = `<div class="foldertabs">
    <button class="ftab" data-class="all" aria-pressed="${classFilter === 'all'}">總</button>`;
  GROUPS.forEach(g => {
    const names = shortLabels(g.ids.map(cid => (CLASSES.find(x => x.id === cid) || {}).name || cid));
    h += `<span class="fdiv"></span>
      <button class="ftab grpmain" data-class="${g.id}" title="${esc(g.name)}" aria-pressed="${classFilter === g.id}">${esc(g.short || g.name)}</button>`;
    g.ids.forEach((cid, i) => {
      const c = CLASSES.find(x => x.id === cid); if (!c) return;
      h += `<button class="ftab grpsub" data-class="${c.id}" style="--c:${colorOf(c)}" title="${esc(c.name)}" aria-pressed="${classFilter === c.id}">${esc(names[i])}</button>`;
    });
  });
  const grouped = new Set(GROUPS.flatMap(g => g.ids));
  CLASSES.filter(c => !grouped.has(c.id)).forEach(c => {
    h += `<button class="ftab grpsub" data-class="${esc(c.id)}" style="--c:${colorOf(c)}" title="${esc(c.name)}" aria-pressed="${classFilter === c.id}">${esc(c.name)}</button>`;
  });
  h += `</div>`;
  return h;
}
function statsOf(list) {
  const t = todayISO();
  let due = 0, done = 0, total = 0, lastDone = null, nextUp = null;
  const all = [];
  list.forEach(c => c.lessons.forEach(l => all.push(l)));
  all.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  all.forEach(l => {
    if (isOff(l)) return;
    const r = recOf(l); const st = r && r.s;
    if (st && STATES[st] && STATES[st].skip) return;
    total++;
    if (l.date <= t) due++;
    if (st && STATES[st]) done += madeUp(r) ? 1 : STATES[st].w;
    if (st === 'done' || st === 'part') lastDone = l;
    if (!st && !nextUp && l.date >= t) nextUp = l;
  });
  const off = Math.round((done - due) * 10) / 10;
  return { due, done, total, off, lastDone, nextUp, pct: total ? Math.round(done / total * 100) : 0 };
}

function planOf(l) { return (DATA.over[l.id] != null && DATA.over[l.id] !== '') ? DATA.over[l.id] : l.plan; }
function recOf(l) { return DATA.rec[l.id] || null; }

function tasksOfLesson(l) {
  const out = [];
  if (isOff(l)) return out;
  const lines = planOf(l).split('\n').map(s => s.trim()).filter(Boolean);
  lines.forEach(line => {
    for (const r of TASK_RULES) {
      if (r.re.test(line)) { out.push({ id: l.id + '#' + hashStr(r.type + ':' + line), text: line, type: r.type, tag: r.tag, date: l.date, cid: l.cid }); break; }
    }
  });
  return out;
}
function allTasks() {
  const out = [];
  CLASSES.forEach(c => c.lessons.forEach(l => out.push(...tasksOfLesson(l))));
  out.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  return out;
}

// ---------- 進度計算 ----------
function stats(c) { return statsOf([c]); }
function offPill(off) {
  if (off <= -0.5) return `<span class="pill behind">落後 ${Math.abs(off)} 節</span>`;
  if (off >= 0.5) return `<span class="pill ahead">領先 ${off} 節</span>`;
  return `<span class="pill on">如期</span>`;
}

// ---------- 週 ----------
function weekRange(offset) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7;              // 週一 = 0
  d.setDate(d.getDate() - dow + offset * 7);
  const days = [];
  for (let i = 0; i < 6; i++) {
    const x = new Date(d); x.setDate(d.getDate() + i);
    days.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`);
  }
  return days;
}

// ---------- 繪製零件 ----------
function tagsFor(l) {
  const out = [];
  if (l.src === '集備表推算') out.push('<span class="tag est">推算・可改</span>');
  else if (l.src === '排課板') out.push('<span class="tag">排課板</span>');
  else if (l.src === '測驗安排') out.push('<span class="tag test">測驗日</span>');
  else if (l.src === '待定') out.push('<span class="tag est">待定</span>');
  else if (l.src === '加開') out.push('<span class="tag">加開</span>');
  else if (l.src === '借堂') out.push('<span class="tag lend">借堂</span>');
  if (isOff(l)) out.push('<span class="tag off">已取消</span>');
  if (madeUp(recOf(l))) out.push('<span class="tag hw">已補回</span>');
  if (DATA.over[l.id]) out.push('<span class="tag">原定已改</span>');
  tasksOfLesson(l).forEach(t => {
    const cls = t.type === 'test' || t.type === 'quiz' ? 'test' : 'hw';
    out.push(`<span class="tag ${cls}">${esc(t.tag)}</span>`);
  });
  return out.length ? `<div class="tags">${out.join('')}</div>` : '';
}

function lessonRow(l, opts) {
  opts = opts || {};
  const c = CLASSES.find(x => x.id === l.cid);
  const r = recOf(l);
  const off = isOff(l);
  const st = r && r.s && STATES[r.s] ? STATES[r.s] : null;
  const isToday = l.date === todayISO();
  const meta = (opts.showDate === false && l.period)
    ? `<b>${esc(l.period)}</b>`
    : `<b>${fmtMD(l.date)}</b>${dowOf(l.date)}${l.period ? '<br>' + esc(l.period) : ''}`;
  return `<div class="lesson${isToday ? ' today' : ''}${off ? ' off' : ''}" data-lid="${esc(l.id)}" data-drag-id="${esc(l.id)}" draggable="true">
    <span class="lmark" style="background:${colorOf(c)}"></span>
    <div class="lmeta">${meta}</div>
    <div class="lbody">
      ${opts.showClass ? `<div class="tdate" style="margin-bottom:2px">${esc(c.name)}</div>` : ''}
      <div class="ltitle">${esc(planOf(l)) || '<span style="color:#8B979D">（未定內容）</span>'}</div>
      ${r && r.a ? `<div class="lactual">實際：${esc(r.a)}</div>` : ''}
      ${r && r.n ? `<div class="lnote">備註：${esc(r.n)}</div>` : ''}
      ${tagsFor(l)}
    </div>
    <div class="lact">
      <button class="drag-handle" data-edit="${esc(l.id)}" title="拖動調課；按一下編輯" aria-label="編輯或拖動課節">⠿</button>
      ${off ? '<button class="st off" data-edit="' + l.id + '">已取消</button>'
            : `<button class="st${st ? ' ' + st.cls : ''}${madeUp(r) ? ' made' : ''}" data-quick="${l.id}">${st ? st.label + (madeUp(r) ? '・已補回' : '') : '記錄'}</button>`}
      <button class="edit" data-edit="${l.id}">編輯</button>
    </div>
  </div>`;
}

// ---------- 視圖 ----------
function vToday() {
  const t = todayISO();
  const rows = [];
  CLASSES.forEach(c => c.lessons.filter(l => l.date === t).forEach(l => rows.push(l)));
  rows.sort(compareLessons);

  const soon = [];
  CLASSES.forEach(c => {
    const s = stats(c);
    if (s.nextUp && s.nextUp.date > t) soon.push({ c, l: s.nextUp });
  });
  soon.sort((a, b) => a.l.date < b.l.date ? -1 : 1);

  const pend = [];
  CLASSES.forEach(c => c.lessons.forEach(l => {
    if (l.date < t && !recOf(l) && !isOff(l)) pend.push(l);
  }));
  pend.sort((a, b) => a.date < b.date ? 1 : -1);

  let h = `<h2 class="sec">今日 ${fmtMD(t)}（星期${dowOf(t)}）${PLAN.calendar[t] ? '　· ' + esc(PLAN.calendar[t].join('、')) : ''}</h2>`;
  h += rows.length
    ? `<div class="card">${rows.map(l => lessonRow(l, { showClass: true, showDate: false })).join('')}</div>`
    : `<div class="empty">今日沒有排課</div>`;

  if (pend.length) {
    h += `<h2 class="sec">未記錄的過去課節（${pend.length}）</h2>
      <div class="card">${pend.slice(0, 12).map(l => lessonRow(l, { showClass: true })).join('')}</div>`;
    if (pend.length > 12) h += `<p class="hintx">還有 ${pend.length - 12} 節未記錄，可到「月曆」切到各班逐日補。</p>`;
  }

  if (soon.length) {
    h += `<h2 class="sec">各班下一節</h2><div class="card">
      ${soon.map(x => lessonRow(x.l, { showClass: true })).join('')}</div>`;
  }
  return h;
}

function monthGrid(base) {
  const first = new Date(base.getFullYear(), base.getMonth(), 1);
  const start = new Date(first);
  start.setDate(1 - ((first.getDay() + 6) % 7));          // 由星期一開始
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const x = new Date(start); x.setDate(start.getDate() + i);
    if (x.getDay() !== 0) cells.push(x);
    if (i >= 34 && x.getMonth() !== base.getMonth() && x.getDay() === 0) break;
  }
  return cells;
}
const isoOf = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function lessonsOn(dt) {
  const out = [];
  activeClasses().forEach(c => {
    c.lessons.filter(l => l.date === dt).forEach(l => out.push(l));
  });
  out.sort(compareLessons);
  return out;
}

function stateBtns(l) {
  const r = recOf(l); const st = r && r.s;
  return `<span class="stg">
    ${PICK.map(k => `<button class="sb sb-${k}${st === k ? ' on' : ''}" data-setid="${l.id}" data-sets="${k}" title="${STATES[k].label}">${STATES[k].sym}</button>`).join('')}
  </span>`;
}

function cellLesson(l) {
  const c = CLASSES.find(x => x.id === l.cid);
  const r = recOf(l) || {};
  const off = isOff(l);
  const st = r.s && STATES[r.s] ? r.s : '';
  const miss = !off && !st && l.date < todayISO();
  const short = c.name;
  const act = r.a || '';
  return `<div class="lz st-${st}${miss ? ' lz-miss' : ''}${off ? ' lz-off' : ''}${madeUp(r) ? ' lz-made' : ''}" style="--c:${colorOf(c)}" data-drag-id="${esc(l.id)}" draggable="true">
    <div class="lz-h">
      <span class="nm" title="${esc(short)}">${esc(short)}</span>
      ${l.period ? `<span class="pd">${esc(l.period)}</span>` : ''}
      ${off ? '<span class="stg offtag">已取消</span>' : stateBtns(l)}
      <button class="drag-handle" data-edit="${esc(l.id)}" title="拖動調課；按一下編輯課節" aria-label="編輯或拖動課節">⠿</button>
    </div>
    <div class="lz-content"><div class="lz-p" data-inl="p" data-lid="${l.id}" title="雙擊修改原定內容">${esc(planOf(l)) || '（未定）'}</div><button class="lz-edit" data-edit="${esc(l.id)}" title="修改日期、班級／科目及節次" aria-label="編輯課節">✎</button></div>
    <div class="lz-a${act ? '' : ' ph'}" data-inl="a" data-lid="${l.id}" title="雙擊輸入實際進度">${act ? esc(act) : '＋'}</div>
    ${r.n ? `<div class="lz-a" data-inl="n" data-lid="${l.id}" style="color:#8A6A1E">${esc(r.n)}</div>` : ''}
  </div>`;
}

const SCHOOL_HOLIDAYS = new Set([
  '教師節', '中秋節翌日', '國慶節', '重陽節', '追思節', '回歸紀念', '元旦',
  '鮑思高瞻禮', '聖若瞻禮暨感恩節', '復活節', '清明節', '勞動節', '佛誕節',
  '聖母進教之佑瞻禮', '端午節'
]);

function calendarDayType(events = []) {
  if (events.some(event => SCHOOL_HOLIDAYS.has(event.trim()) || /假期|補假|放假|休假/.test(event))) return ' holiday';
  if (events.some(event => /(?:考試|統測)(?:週|期間)?$/.test(event.trim()))) return ' exam';
  return '';
}

function calendarActions(mode, day) {
  return `<div class="cal-actions">
    <span class="seg"><button class="chip" data-cm="month" aria-pressed="${mode === 'month'}">月</button><button class="chip" data-cm="week" aria-pressed="${mode === 'week'}">週</button></span>
    <button type="button" class="chip cal-add" ${day ? `data-addday="${day}" title="加開 ${fmtMD(day)} 的課節"` : 'disabled title="先點選日期"'}>加開課節</button>
  </div>`;
}

function vCal() {
  if (calMode === 'week') return vWeekList();
  const base = new Date();
  base.setDate(1); base.setMonth(base.getMonth() + monthOffset);
  const cells = monthGrid(base);
  const t = todayISO();
  const day = cells.some(cell => isoOf(cell) === selDay) ? selDay : null;

  let h = `<div class="calbar">
    <button class="chip" data-mo="-1">←</button>
    <span class="mlab">${base.getFullYear()} 年 ${base.getMonth() + 1} 月</span>
    <button class="chip" data-mo="1">→</button>
    <button class="chip" data-mo="0">本月</button>
    ${calendarActions('month', day)}
  </div>`;
  h += classTabs();

  const hasSaturday = cells.some(x => x.getDay() === 6 && lessonsOn(isoOf(x)).length);
  h += `<div class="calwrap"><div class="cal${hasSaturday ? ' has-sat' : ''}">${['一', '二', '三', '四', '五', '六'].map(d => `<div class="dowh">${d}</div>`).join('')}`;
  cells.forEach(x => {
    const dt = isoOf(x);
    const out = x.getMonth() !== base.getMonth();
    const ls = lessonsOn(dt);
    const ev = PLAN.calendar[dt];
    const wk = PLAN.weeks && PLAN.weeks[dt];
    h += `<div class="day${out ? ' out' : ''}${dt === t ? ' today' : ''}${dt === selDay ? ' sel' : ''}${calendarDayType(ev)}" data-drop-day="${dt}">
      <button type="button" class="dnum" data-day="${dt}" aria-label="${fmtMD(dt)} 星期${dowOf(dt)}" aria-pressed="${dt === day}"><b>${x.getDate()}</b>${dt === t ? '今日' : ''}${wk ? `<span class="wk">第 ${wk[1]} 週</span>` : ''}</button>
      ${ev ? `<div class="ev" title="${esc(ev.join('、'))}">${esc(ev.join('、'))}</div>` : ''}
      ${ls.map(cellLesson).join('')}
    </div>`;
  });
  h += `</div></div>`;

  h += `<div class="legend">
    <span><em>✓</em>已上完</span><span><em>–</em>部分</span><span><em style="color:var(--bad)">↷</em>未完成（順延）</span>
    <span><i style="background:#FBEBD3"></i>過期未記錄</span>
    <span><i style="background:#EDEFEF;border:1px solid var(--rule)"></i>已取消課節</span>
    <span class="sep"></span>
    ${CLASSES.map(c => `<span><i style="background:${colorOf(c)}"></i>${esc(c.name)}</span>`).join('')}
  </div>
  <p class="hintx">拖動卡片到另一日期改日期；放到另一張卡上採用該卡的節次（兩節都會保留）；放到班級／科目分頁改歸屬。手機可拖動卡片右上角的把手。移動後可按「復原」。按「編輯」可修改日期、班級／科目及節次。<br>雙擊上半格改原定內容，雙擊下半格記實際進度（Enter 儲存、Esc 取消）。右上角 ✓／–／↷ 按一下直接設定，再按一下清除。
  點選日期後，可在右上按「加開課節」，也可在下方查看該日的全部課節。</p>`;

  if (day) {
    const ls = lessonsOn(day);
    h += `<h2 class="sec">${fmtMD(day)}　星期${dowOf(day)}${PLAN.calendar[day] ? '　<span class="tag">' + esc(PLAN.calendar[day].join('、')) + '</span>' : ''}</h2>`;
    h += ls.length ? `<div class="card">${ls.map(l => lessonRow(l, { showClass: true, showDate: false })).join('')}</div>`
      : `<div class="empty">這一日沒有排課</div>`;
  }
  return h;
}

function vWeekList() {
  const days = weekRange(weekOffset);
  const day = days.includes(selDay) ? selDay : null;
  let h = `<div class="calbar">
    <button class="chip" data-wk="-1">←</button>
    <span class="mlab">${fmtMD(days[0])} – ${fmtMD(days[days.length - 1])}</span>
    <button class="chip" data-wk="1">→</button>
    <button class="chip" data-wk="0">本週</button>
    ${calendarActions('week', day)}
  </div>`;
  h += classTabs();
  days.forEach(dt => {
    h += `<section class="week-day${dt === day ? ' sel' : ''}" data-drop-day="${dt}">`;
    const rows = lessonsOn(dt);
    const ev = PLAN.calendar[dt];
    h += `<h2 class="sec"><button type="button" class="week-date" data-day="${dt}" aria-pressed="${dt === day}">${fmtMD(dt)}　星期${dowOf(dt)}</button>${ev ? `　<span class="tag">${esc(ev.join('、'))}</span>` : ''}${dt === todayISO() ? '　<span class="pill on">今日</span>' : ''}</h2>`;
    h += rows.length
      ? `<div class="card">${rows.map(l => lessonRow(l, { showClass: true, showDate: false })).join('')}</div>`
      : `<div class="empty">沒有排課</div>`;
    h += '</section>';
  });
  return h;
}

function vTodo() {
  const t = todayISO();
  const okIds = new Set(activeClasses().map(c => c.id));
  const items = allTasks().filter(x => okIds.has(x.cid));
  const groups = [
    { k: 'over', title: '逾期未完成', f: x => x.date < t && !(DATA.task[x.id] || {}).done },
    { k: 'soon', title: '未來三十天', f: x => x.date >= t && dObj(x.date) - dObj(t) <= 30 * 864e5 && !(DATA.task[x.id] || {}).done },
    { k: 'later', title: '之後', f: x => x.date >= t && dObj(x.date) - dObj(t) > 30 * 864e5 && !(DATA.task[x.id] || {}).done },
    { k: 'done', title: '已完成', f: x => (DATA.task[x.id] || {}).done }
  ];
  let h = `<div class="bar2">
    <select id="selClass">${classOptions()}</select></div>`;
  groups.forEach(g => {
    const rows = items.filter(g.f);
    if (!rows.length) return;
    if (g.k === 'later' && rows.length > 40) rows.length = 40;
    h += `<h2 class="sec">${g.title}（${items.filter(g.f).length}）</h2><div class="card">`;
    h += rows.map(x => {
      const st = DATA.task[x.id] || {};
      const c = CLASSES.find(y => y.id === x.cid);
      return `<div class="todo${st.done ? ' done' : ''}">
        <input type="checkbox" data-task="${x.id}"${st.done ? ' checked' : ''}>
        <div class="tmain">
          <div>${esc(x.text)}</div>
          <div class="tdate"><span class="cdot" style="display:inline-block;background:${colorOf(c)}"></span>
            ${esc(c.name)}　${fmtMD(x.date)}（${dowOf(x.date)}）</div>
          ${st.n ? `<div class="lnote">${esc(st.n)}</div>` : ''}
        </div>
        <button class="edit" data-tnote="${x.id}">備註</button>
      </div>`;
    }).join('');
    h += `</div>`;
  });
  if (!items.length) h += `<div class="empty">沒有項目</div>`;
  return h;
}

function vPrint() {
  const all = Object.keys(DATA.print).map(id => Object.assign({ id }, DATA.print[id]));
  all.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  const list = printClassFilter === 'all' ? all : all.filter(p => printClassOf(p.cid).id === printClassFilter);

  const prDate = prLast.date || todayISO();
  const prCid0 = (printClassFilter !== 'all' ? printClassFilter : prLast.cid) || PRINT_CLASSES[0].id;
  let h = `<div class="bar2">
    <select id="prFilter">
      <option value="all"${printClassFilter === 'all' ? ' selected' : ''}>全部班別</option>
      ${PRINT_CLASSES.map(c => `<option value="${c.id}"${printClassFilter === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}
    </select>
  </div>
  <p class="hintx" style="margin-top:0">像 Excel 一樣一列一列填，Tab 從左到右換欄，Enter 直接加入這筆——新的一筆會出現在下面第一列。</p>
  <div class="calwrap" style="margin-bottom:14px"><table class="pr-tbl"><thead><tr>
    <th>日期</th><th>班別</th><th>印了什麼</th><th class="n">版數</th><th class="n">份數</th><th>顏色</th><th>備註</th><th class="n">金額</th><th></th>
  </tr></thead><tbody>
    <tr class="pr-new">
      <td><input type="date" id="prDate" value="${prDate}"></td>
      <td><select id="prCid">${PRINT_CLASSES.map(c => `<option value="${c.id}"${c.id === prCid0 ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></td>
      <td><input type="text" id="prName" placeholder="例如：3.2 工作紙"></td>
      <td class="n"><input type="number" id="prSheets" min="1" value="1" title="印了幾版"></td>
      <td class="n"><input type="number" id="prCopies" min="1" value="${CLASS_SIZE[prCid0] || 1}"></td>
      <td><select id="prColor">
        <option value="bw"${prLast.color === 'bw' ? ' selected' : ''}>黑白</option>
        <option value="color"${prLast.color === 'color' ? ' selected' : ''}>彩色</option>
      </select></td>
      <td><input type="text" id="prNote" placeholder="可留空"></td>
      <td class="n">—</td><td></td>
      <td><button class="btn" id="prAdd" style="padding:6px 12px;white-space:nowrap">加入</button></td>
    </tr>`;
  list.forEach(p => {
    const c = printClassOf(p.cid);
    const cost = printCost(p);
    if (p.id === editingPrintId) {
      h += `<tr class="pr-new">
        <td><input type="date" data-f="date" value="${esc(p.date)}"></td>
        <td><select data-f="cid">${PRINT_CLASSES.map(x => `<option value="${x.id}"${x.id === p.cid ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></td>
        <td><input type="text" data-f="name" value="${esc(p.name || '')}"></td>
        <td class="n"><input type="number" data-f="sheets" min="1" value="${p.sheets}" title="印了幾版"></td>
        <td class="n"><input type="number" data-f="copies" min="1" value="${p.copies}"></td>
        <td><select data-f="color">
          <option value="bw"${p.color !== 'color' ? ' selected' : ''}>黑白</option>
          <option value="color"${p.color === 'color' ? ' selected' : ''}>彩色</option>
        </select></td>
        <td><input type="text" data-f="note" value="${esc(p.note || '')}"></td>
        <td class="n">—</td>
        <td style="white-space:nowrap">
          <button class="btn" data-predsave="${p.id}" style="padding:5px 10px">存</button>
          <button class="edit" data-predcancel="${p.id}">取消</button>
        </td>
      </tr>`;
      return;
    }
    h += `<tr>
      <td>${fmtMD(p.date)}</td>
      <td><span class="cdot" style="display:inline-block;background:${c.color}"></span>${esc(c.name)}</td>
      <td>${esc(p.name || '（未寫內容）')}</td>
      <td class="n">${p.sheets}</td>
      <td class="n">${p.copies}</td>
      <td>${p.color === 'color' ? '彩色' : '黑白'}</td>
      <td>${esc(p.note || '')}</td>
      <td class="n">$${cost.toFixed(2)}</td>
      <td style="white-space:nowrap">
        <button class="edit" data-predit="${p.id}">編輯</button>
        <button class="edit" data-prdel="${p.id}">刪除</button>
      </td>
    </tr>`;
  });
  h += `</tbody></table></div>`;

  const totals = {};
  let grandTotal = 0;
  all.forEach(p => {
    const cost = printCost(p);
    const cid = printClassOf(p.cid).id;
    totals[cid] = (totals[cid] || 0) + cost;
    grandTotal += cost;
  });
  h += `<h2 class="sec">各班應收（學期末跟催用）　<button class="chip" id="expPrint" style="font-weight:400">匯出 CSV</button></h2><div class="card" style="padding:6px 10px 10px">
    <table class="cmp"><thead><tr><th>班別</th><th class="n">應收</th></tr></thead><tbody>`;
  PRINT_CLASSES.forEach(c => {
    const t = totals[c.id] || 0;
    if (!t) return;
    h += `<tr>
      <td><span class="cdot" style="display:inline-block;background:${c.color}"></span> ${esc(c.name)}</td>
      <td class="n">$${t.toFixed(2)}</td>
    </tr>`;
  });
  h += `<tr style="font-weight:600"><td>合計</td><td class="n">$${grandTotal.toFixed(2)}</td></tr>`;
  h += `</tbody></table></div>`;
  return h;
}

function vOverview() {
  const t = todayISO();
  let totDue = 0, totDone = 0, totAll = 0;
  const rows = CLASSES.map(c => { const s = stats(c); totDue += s.due; totDone += s.done; totAll += s.total; return { c, s }; });
  const overdueTasks = allTasks().filter(x => x.date < t && !(DATA.task[x.id] || {}).done).length;
  const worst = rows.slice().sort((a, b) => a.s.off - b.s.off)[0];

  let h = `<div class="grid">
    <div class="kpi"><h3>全年完成度</h3><div class="num">${totAll ? Math.round(totDone / totAll * 100) : 0}%</div>
      <div class="sub">全年 ${totAll} 節，已記錄 ${totDone} 節</div></div>
    <div class="kpi"><h3>對比原定</h3><div class="num">${Math.round((totDone - totDue) * 10) / 10}</div>
      <div class="sub">應上 ${totDue} 節　${(totDone - totDue) < 0 ? '合計落後' : '合計領先'}</div></div>
    <div class="kpi"><h3>逾期未完成事項</h3><div class="num" style="color:${overdueTasks ? 'var(--bad)' : 'var(--ok)'}">${overdueTasks}</div>
      <div class="sub">測驗、堂課、功課、工作紙、實驗</div></div>
    <div class="kpi"><h3>最需要追的班</h3><div class="num" style="font-size:20px">${worst ? esc(worst.c.name) : '—'}</div>
      <div class="sub">${worst ? offPill(worst.s.off) : ''}</div></div>
  </div>`;

  h += `<h2 class="sec">跨班對照</h2><div class="card" style="padding:6px 10px 10px">
    <table class="cmp"><thead><tr>
      <th>班別</th><th class="n">已上</th><th class="n">應上</th><th class="n">差</th><th style="width:34%">完成度</th><th>目前進度</th>
    </tr></thead><tbody>`;
  GROUPS.forEach(g => {
    const gs = statsOf(CLASSES.filter(c => g.ids.includes(c.id)));
    h += `<tr style="background:#FAFBFB">
      <td style="font-weight:600">${esc(g.name)}</td>
      <td class="n">${gs.done}</td><td class="n">${gs.due}</td>
      <td class="n" style="color:${gs.off < -0.4 ? 'var(--bad)' : gs.off > 0.4 ? 'var(--ok)' : 'var(--soft)'}">${gs.off > 0 ? '+' : ''}${gs.off}</td>
      <td><div class="bar"><i style="width:${gs.pct}%;background:var(--ink)"></i></div>
        <span class="tdate">${gs.pct}%　${gs.total} 節</span></td>
      <td style="font-size:13px">${gs.lastDone ? esc(planOf(gs.lastDone).split('\n')[0]) : '<span style="color:#8B979D">—</span>'}</td>
    </tr>`;
  });
  rows.forEach(({ c, s }) => {
    h += `<tr>
      <td><span class="cdot" style="display:inline-block;background:${colorOf(c)}"></span> ${esc(c.name)}</td>
      <td class="n">${s.done}</td><td class="n">${s.due}</td>
      <td class="n" style="color:${s.off < -0.4 ? 'var(--bad)' : s.off > 0.4 ? 'var(--ok)' : 'var(--soft)'}">${s.off > 0 ? '+' : ''}${s.off}</td>
      <td><div class="bar"><i style="width:${s.pct}%;background:${colorOf(c)}"></i></div>
        <span class="tdate">${s.pct}%　${s.total} 節</span></td>
      <td style="font-size:13px">${s.lastDone ? esc(planOf(s.lastDone).split('\n')[0]) : '<span style="color:#8B979D">—</span>'}</td>
    </tr>`;
  });
  h += `</tbody></table></div>`;

  h += `<h2 class="sec">資料</h2><div class="card" style="padding:14px">
    <div class="bar2" style="margin:0">
      <button class="chip" id="expCsv">匯出 CSV</button>
      <button class="chip" id="expJson">匯出 JSON 備份</button>
      <button class="chip" id="impJson">匯入 JSON</button>
    </div>
    <p class="hintx">原定進度版本 ${esc(PLAN.version)}（產生於 ${esc(PLAN.generated)}）。原定內容改了要整批更新時，把新的課節表給 Claude，叫它更新你的課程設定 Gist 就好，實際記錄不會動到。</p>
  </div>`;
  return h;
}

// ---------- 主繪製 ----------
function render() {
  document.body.classList.toggle('calendar-view', view === 'cal');
  document.querySelectorAll('#nav button').forEach(b => b.setAttribute('aria-selected', b.dataset.v === view));
  if (inlineOpen) { updateSyncUI(); return; }
  const m = $('view');
  if (!PLAN) { m.innerHTML = vSetup(); updateSyncUI(); return; }
  m.innerHTML = view === 'today' ? vToday()
    : view === 'cal' ? vCal()
      : view === 'todo' ? vTodo()
        : view === 'print' ? vPrint()
          : vOverview();
  updateSyncUI();
  const bs = $('brandSub');
  if (bs) bs.textContent = `${PLAN.year || ''}　${PLAN.school || ''}　${PLAN.teacher || ''}`.trim();
}
function vSetup() {
  return `<div class="card" style="padding:20px">
    <h2 style="margin:0 0 10px">還沒有課程設定</h2>
    <p class="hintx" style="margin-top:0">這個 app 本身不含任何課表資料——班別、課節表存在你自己的私有 GitHub Gist 裡。
    第一次用需要設定一次，之後開啟就會自動讀取，不用再管。你需要準備兩樣東西：</p>
    <ol class="steps hintx" style="font-size:13.5px">
      <li><b>一個 GitHub Token</b>（給這個網頁用的專屬鑰匙，不是你的登入密碼）——${tokenHelpHtml()}</li>
      <li><b>一個「課程設定」私有 Gist</b>（存你的班別和課表）——${planGistHelpHtml()}</li>
    </ol>
    <p class="hintx">兩樣都準備好之後，按下面「開啟設定」把 Token 和 Gist ID 貼進去就完成了。</p>
    <div class="mfoot"><button class="btn" id="btnSetGo">開啟設定</button></div>
  </div>`;
}

// ---------- 編輯 ----------
function openLesson(id) {
  const l = byId[id]; if (!l) return;
  const c = CLASSES.find(x => x.id === l.cid);
  const r = recOf(l) || {};
  const off = isOff(l);
  const extra = Boolean(DATA.extra[id]);
  const baseClass = PLAN.classes.find(c => c.lessons.some(lesson => lesson.id === id));
  const baseLesson = baseClass?.lessons.find(lesson => lesson.id === id);
  const original = baseLesson ? { ...baseLesson, cid: baseClass.id } : DATA.extra[id];
  const canRestore = original && JSON.stringify(scheduleOf(l)) !== JSON.stringify(scheduleOf(original));
  $('modal').innerHTML = `
    <h3>${esc(c.name)}　${fmtMD(l.date)}（${dowOf(l.date)}）${l.period ? '　' + esc(l.period) : ''}</h3>
    <div class="ref">原定：${esc(l.plan) || '（未定）'}${l.src ? `\n來源：${esc(l.src)}` : ''}</div>
    ${off ? '<p class="hintx" style="color:var(--bad);margin:0">這一節已取消，不計入應上節數與完成度。</p>' : ''}
    <label class="f" for="fCid">班級／科目</label>
    <select id="fCid">${CLASSES.map(x => `<option value="${esc(x.id)}"${x.id === l.cid ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
    <div class="schedule-fields">
      <div><label class="f" for="fDate">日期</label><input type="date" id="fDate" value="${esc(l.date)}" required></div>
      <div><label class="f" for="fPeriod">節次</label><input type="text" id="fPeriod" value="${esc(l.period || '')}" placeholder="例如：第 1 節"></div>
    </div>
    ${canRestore ? '<button class="edit restore-schedule" id="mRestore">還原原定日期、班級／科目及節次</button>' : ''}
    <label class="f">狀態</label>
    <div class="states" id="stRow">
      ${PICK.map(k => `<button data-s="${k}" aria-pressed="${r.s === k}">${STATES[k].sym}　${STATES[k].label}</button>`).join('')}
      <button data-s="" aria-pressed="${!r.s}">清除</button>
    </div>
    <label class="mrow" id="mRow"${MAKEUP.includes(r.s) ? '' : ' hidden'}>
      <input type="checkbox" id="fM"${r.m ? ' checked' : ''}>
      已補回——缺的進度已排進後面的課節，這一節不再算落後</label>
    <label class="f">實際教到哪裡</label>
    <textarea id="fA" placeholder="例如：只講到 1.2，例題 3 未做">${esc(r.a || '')}</textarea>
    <label class="f">備註（學生反應、要補的、下次注意）</label>
    <textarea id="fN" placeholder="例如：丙班對數軸還很生，下節先補 5 分鐘">${esc(r.n || '')}</textarea>
    <label class="f">修改原定內容（改了會蓋過課節表，留空即還原）</label>
    <textarea id="fO" placeholder="${esc(l.plan)}">${esc(DATA.over[l.id] || '')}</textarea>
    <div class="mfoot">
      <button class="btn ghost" id="mCancel">取消</button>
      <button class="btn" id="mSave">儲存</button>
    </div>
    <div class="mfoot">
      <button class="btn danger" id="mOff">${off ? '復原本節課' : '取消本節課'}</button>
      <button class="btn danger" id="mDel">刪除本節</button>
    </div>
    <p class="hintx" style="margin-top:6px">「取消本節課」保留課表上的位置，隨時可以復原。「刪除本節」會永久從課表移除這一節。</p>`;
  let pick = r.s || '';
  let restoringSchedule = false;
  ['fCid', 'fDate', 'fPeriod'].forEach(key => {
    $(key).addEventListener('input', () => { restoringSchedule = false; });
  });
  $('stRow').onclick = e => {
    const b = e.target.closest('button[data-s]'); if (!b) return;
    pick = b.dataset.s;
    $('mRow').hidden = !MAKEUP.includes(pick);
    $('stRow').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x.dataset.s === pick));
  };
  $('mCancel').onclick = closeModal;
  if (canRestore) $('mRestore').onclick = () => {
    $('fCid').value = original.cid;
    $('fDate').value = original.date;
    $('fPeriod').value = original.period || '';
    restoringSchedule = true;
  };
  $('mSave').onclick = () => {
    const schedule = { cid: $('fCid').value, date: $('fDate').value, period: $('fPeriod').value.trim() };
    if (!validSchedule(schedule)) { toast('請選擇有效日期及班級／科目'); $('fDate').focus(); return; }
    const a = $('fA').value.trim(), n = $('fN').value.trim(), o = $('fO').value.trim();
    if (!pick && !a && !n) delete DATA.rec[l.id];
    else DATA.rec[l.id] = { s: pick || undefined, a: a || undefined, n: n || undefined,
      m: MAKEUP.includes(pick) && $('fM').checked ? 1 : undefined };
    if (o) DATA.over[l.id] = o; else delete DATA.over[l.id];
    if (restoringSchedule) setSchedule(id, { reset: true });
    else if (JSON.stringify(schedule) !== JSON.stringify(scheduleOf(l))) setSchedule(id, schedule);
    selDay = schedule.date;
    closeModal(); touch(); toast('已儲存');
  };
  $('mOff').onclick = () => { closeModal(); setOff(l.id, !off); toast(off ? '已復原' : '已取消本節課'); };
  $('mDel').onclick = () => {
    if (!extra && !window.confirm('確定從課表刪除本節？這項操作會同步到其他裝置。')) return;
    closeModal();
    if (extra) removeExtraLesson(l.id);
    else removePlanLesson(l.id);
    toast('已刪除本節');
  };
  openModal();
}

function openAddLesson(date) {
  $('modal').innerHTML = `
    <h3>加開課節　${fmtMD(date)}（星期${dowOf(date)}）</h3>
    <label class="f">班別</label>
    <select id="naCid">${CLASSES.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
    <label class="f">節次（例如：第3節，可留空）</label>
    <input type="text" id="naPeriod" placeholder="例如：第3節">
    <label class="f">內容</label>
    <textarea id="naPlan" placeholder="這節課要教什麼"></textarea>
    <div class="mfoot">
      <button class="btn ghost" id="mCancel">取消</button>
      <button class="btn" id="mSave">加入</button>
    </div>`;
  $('mCancel').onclick = closeModal;
  $('mSave').onclick = () => {
    const cid = $('naCid').value, period = $('naPeriod').value.trim(), plan = $('naPlan').value.trim();
    if (!plan) { toast('請輸入內容'); return; }
    selDay = date;
    addExtraLesson(cid, date, period, plan);
    closeModal(); toast('已加入');
  };
  openModal();
}

function openTaskNote(tid) {
  const st = DATA.task[tid] || {};
  const text = (allTasks().find(x => x.id === tid) || {}).text || '';
  $('modal').innerHTML = `<h3>事項備註</h3><div class="ref">${esc(text)}</div>
    <label class="f">備註</label><textarea id="tN">${esc(st.n || '')}</textarea>
    <div class="mfoot"><button class="btn ghost" id="mCancel">取消</button><button class="btn" id="mSave">儲存</button></div>`;
  $('mCancel').onclick = closeModal;
  $('mSave').onclick = () => {
    const n = $('tN').value.trim();
    DATA.task[tid] = Object.assign({}, DATA.task[tid], { n: n || undefined });
    if (!DATA.task[tid].done && !n) delete DATA.task[tid];
    closeModal(); touch();
  };
  openModal();
}

function openSettings() {
  const tok = localStorage.getItem(LS_TOKEN) || '';
  const gid = localStorage.getItem(LS_GIST) || '';
  const pgid = localStorage.getItem(LS_PGIST) || '';
  $('modal').innerHTML = `<h3>設定</h3>
    <p class="hintx" style="margin-top:2px">這個 app 不含任何課表資料。班別、課節表存在你自己的「課程設定」私有 Gist；
    你上課記的實際進度存在另一個「進度記錄」私有 Gist。兩個 Gist 用同一組 Token，只存在這部裝置的瀏覽器，不會進 repo。</p>

    <label class="f">GitHub Token（需要 gist 權限）</label>
    <input type="password" id="sTok" value="${esc(tok)}" placeholder="ghp_… 或 github_pat_…" autocomplete="off">
    <p class="hintx" style="margin-top:6px">${tokenHelpHtml()}</p>

    <label class="f">課程設定 Gist ID（班別、課節表）</label>
    <input type="text" id="sPgid" value="${esc(pgid)}" placeholder="貼你的課程設定 Gist ID" autocomplete="off">
    <p class="hintx" style="margin-top:6px">${planGistHelpHtml()}</p>

    <label class="f">進度記錄 Gist ID（留空會自動建立一個私有 Gist）</label>
    <input type="text" id="sGid" value="${esc(gid)}" placeholder="留空即自動建立" autocomplete="off">
    <p class="hintx" style="margin-top:6px">第一次可以留空，存檔後 app 會自動幫你建一個私有 Gist 存實際記錄；
      存檔後重新打開設定就會看到這個欄位填上了。換別的裝置時把這組 ID 也貼過去，兩邊記錄才會同步，
      或到 <a href="https://gist.github.com" target="_blank" rel="noopener">gist.github.com</a> 找檔名 <code>progress.json</code> 的那個。</p>

    <div class="mfoot">
      <button class="btn ghost" id="mCancel">取消</button>
      <button class="btn" id="mSave">儲存並同步</button>
    </div>
    <div class="mfoot"><button class="btn danger" id="mClear">清除連線設定</button></div>`;
  $('mCancel').onclick = closeModal;
  $('mClear').onclick = () => {
    localStorage.removeItem(LS_TOKEN); localStorage.removeItem(LS_GIST); localStorage.removeItem(LS_PGIST);
    syncState = 'off'; closeModal(); render(); toast('已清除');
  };
  $('mSave').onclick = async () => {
    const t = $('sTok').value.trim(), g = $('sGid').value.trim(), pg = $('sPgid').value.trim();
    if (t) localStorage.setItem(LS_TOKEN, t); else localStorage.removeItem(LS_TOKEN);
    if (g) localStorage.setItem(LS_GIST, g); else localStorage.removeItem(LS_GIST);
    if (pg) localStorage.setItem(LS_PGIST, pg); else localStorage.removeItem(LS_PGIST);
    closeModal();
    if (pg) await refreshPlan(false);
    await syncNow(true);
  };
  openModal();
}

function openModal() {
  clearTimeout(toast._t); $('toast').classList.remove('show');
  $('mask').classList.add('open'); $('modal').scrollTop = 0;
}
function closeModal() { $('mask').classList.remove('open'); $('modal').innerHTML = ''; }
$('mask').addEventListener('click', e => { if (e.target === $('mask')) closeModal(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

// ---------- 同步 ----------
function updateSyncUI() {
  const d = $('dot'), t = $('syncTxt');
  d.className = 'dot' + (syncState === 'ok' ? ' on' : syncState === 'busy' ? ' busy' : syncState === 'err' ? ' err' : '');
  t.textContent = syncState === 'ok' ? '已同步' : syncState === 'busy' ? '同步中' : syncState === 'err' ? '同步失敗' : '本機';
}
async function gh(path, opts) {
  const token = localStorage.getItem(LS_TOKEN);
  if (!token) throw new Error('未設定 token');
  const res = await fetch(API + path, Object.assign({
    headers: {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json'
    }
  }, opts || {}));
  if (!res.ok) throw new Error('GitHub ' + res.status + ' ' + (await res.text()).slice(0, 120));
  return res.json();
}
let syncTimer = null;
function queueSync() {
  if (!localStorage.getItem(LS_TOKEN)) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow(true), 1500);
}
async function syncNow(pull) {
  if (!localStorage.getItem(LS_TOKEN)) { toast('未設定同步，先按「設定」'); return; }
  syncState = 'busy'; updateSyncUI();
  try {
    let gid = localStorage.getItem(LS_GIST);
    if (!gid) {
      const g = await gh('/gists', {
        method: 'POST',
        body: JSON.stringify({
          description: '教學進度記錄' + (PLAN && PLAN.teacher ? '（' + PLAN.teacher + '）' : ''), public: false,
          files: { [GIST_FILE]: { content: JSON.stringify(DATA, null, 1) } }
        })
      });
      gid = g.id; localStorage.setItem(LS_GIST, gid);
      syncState = 'ok'; updateSyncUI(); toast('已建立私有 Gist：' + gid.slice(0, 8));
      return;
    }
    if (pull) {
      const g = await gh('/gists/' + gid);
      const f = g.files && g.files[GIST_FILE];
      if (f) {
        const txt = f.truncated ? await (await fetch(f.raw_url)).text() : f.content;
        const remote = JSON.parse(txt);
        DATA = mergeData(DATA, remote);
        saveLocal();
        if (PLAN) initPlan(PLAN);
      }
    }
    await gh('/gists/' + gid, {
      method: 'PATCH',
      body: JSON.stringify({ files: { [GIST_FILE]: { content: JSON.stringify(DATA, null, 1) } } })
    });
    syncState = 'ok';
  } catch (e) {
    console.error(e); syncState = 'err'; toast('同步失敗：' + e.message);
  }
  updateSyncUI(); render();
}
function mergeData(a, b) {
  // 較新的 updated 勝出，逐筆合併
  const newer = (!a.updated || (b.updated && b.updated > a.updated)) ? b : a;
  const older = newer === b ? a : b;
  const out = { v: 1, updated: newer.updated, rec: {}, task: {}, over: {}, extra: {}, print: {}, tomb: {}, off: {}, schedule: {} };
  ['rec', 'task', 'over', 'extra', 'print', 'tomb', 'off'].forEach(k => {
    out[k] = Object.assign({}, older[k] || {}, newer[k] || {});
  });
  // 調課逐節比較修改時間，另一裝置新增備註不會令較舊的調課蓋過新設定。
  const scheduleIds = new Set([...Object.keys(a.schedule || {}), ...Object.keys(b.schedule || {})]);
  scheduleIds.forEach(id => {
    const x = (a.schedule || {})[id], y = (b.schedule || {})[id];
    out.schedule[id] = !x ? y : !y ? x : (y.updated || '') > (x.updated || '') ? y : x;
  });
  // extra／print 的 id 不會重用，只要任一邊記過刪除的墓碑，就不讓它從另一邊復活
  Object.keys(out.tomb).forEach(tk => {
    const i = tk.indexOf(':'), coll = tk.slice(0, i), id = tk.slice(i + 1);
    if ((coll === 'extra' || coll === 'print') && out[coll]) delete out[coll][id];
  });
  return out;
}

// ---------- 匯出 ----------
function download(name, text, type) {
  const b = new Blob([text], { type: type || 'text/plain;charset=utf-8' });
  const u = URL.createObjectURL(b);
  const a = document.createElement('a'); a.href = u; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
}
function exportCsv() {
  const rows = [['班別', '日期', '星期', '節次', '學期', '週次', '原定內容', '狀態', '實際內容', '備註', '來源']];
  CLASSES.forEach(c => c.lessons.forEach(l => {
    const r = recOf(l) || {};
    const wk = PLAN.weeks && PLAN.weeks[l.date];
    rows.push([c.name, l.date, dowOf(l.date), l.period || '', wk ? wk[0] : '', wk ? wk[1] : '',
      planOf(l).replace(/\n/g, ' / '), isOff(l) ? '已取消' : r.s ? STATES[r.s].label + (madeUp(r) ? '（已補回）' : '') : '', r.a || '', r.n || '', l.src || '']);
  }));
  const csv = '﻿' + rows.map(r => r.map(x => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  download(`教學進度_${todayISO()}.csv`, csv, 'text/csv;charset=utf-8');
}
function exportPrintCsv() {
  const rows = [['日期', '班別', '內容', '版數', '份數', '顏色', '金額', '備註']];
  Object.keys(DATA.print).map(id => DATA.print[id]).sort((a, b) => a.date < b.date ? -1 : 1).forEach(p => {
    const c = printClassOf(p.cid);
    rows.push([p.date, c.name, p.name || '', p.sheets, p.copies,
      p.color === 'color' ? '彩色' : '黑白',
      printCost(p).toFixed(2), p.note || '']);
  });
  const csv = '﻿' + rows.map(r => r.map(x => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  download(`代印記錄_${todayISO()}.csv`, csv, 'text/csv;charset=utf-8');
}

// ---------- 拖動調課（原生滑鼠拖曳；觸控由把手開始，保留月曆滑動及原位編輯） ----------
let dragId = null, dropTarget = null, touchDrag = null, suppressClickUntil = 0;
function targetForDrop(el) {
  if (!el || !dragId) return null;
  const tab = el.closest('[data-class]');
  if (tab) return CLASSES.some(c => c.id === tab.dataset.class) ? tab : null;
  const card = el.closest('[data-drag-id]');
  if (card && card.dataset.dragId !== dragId) return card;
  return el.closest('[data-drop-day]');
}
function highlightDrop(el) {
  const next = targetForDrop(el);
  if (dropTarget === next) return;
  if (dropTarget) dropTarget.classList.remove('drop-target');
  dropTarget = next;
  if (dropTarget) dropTarget.classList.add('drop-target');
}
function finishDrop(target) {
  if (!dragId || !target) return;
  if (target.dataset.class) moveLesson(dragId, { cid: target.dataset.class });
  else if (target.dataset.dragId) {
    const dest = byId[target.dataset.dragId];
    if (dest) moveLesson(dragId, { date: dest.date, period: dest.period || '' });
  } else if (target.dataset.dropDay) moveLesson(dragId, { date: target.dataset.dropDay });
}
function clearDrag() {
  document.querySelectorAll('.dragging,.drop-target').forEach(el => el.classList.remove('dragging', 'drop-target'));
  if (touchDrag) {
    cancelAnimationFrame(touchDrag.frame);
    if (touchDrag.ghost) touchDrag.ghost.remove();
  }
  dragId = null; dropTarget = null; touchDrag = null;
}
$('view').addEventListener('dragstart', e => {
  const card = e.target.closest('[data-drag-id]');
  if (!card || inlineOpen || (e.target.closest('button,input,textarea,select') && !e.target.closest('.drag-handle'))) {
    e.preventDefault(); return;
  }
  dragId = card.dataset.dragId;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragId);
  card.classList.add('dragging');
});
$('view').addEventListener('dragover', e => {
  if (!dragId) return;
  highlightDrop(e.target);
  if (dropTarget) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
});
$('view').addEventListener('drop', e => {
  if (!dragId) return;
  e.preventDefault();
  const target = targetForDrop(e.target);
  finishDrop(target); clearDrag(); suppressClickUntil = Date.now() + 350;
});
document.addEventListener('dragend', clearDrag);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && dragId) { clearDrag(); suppressClickUntil = Date.now() + 350; }
});
$('view').addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse' || !e.isPrimary || !e.target.closest('.drag-handle') || inlineOpen) return;
  const card = e.target.closest('[data-drag-id]'); if (!card) return;
  touchDrag = { id: card.dataset.dragId, pointer: e.pointerId, card, x: e.clientX, y: e.clientY,
    startX: e.clientX, startY: e.clientY, active: false };
  e.target.setPointerCapture(e.pointerId);
});
function touchDragFrame() {
  const d = touchDrag; if (!d || !d.active) return;
  d.ghost.style.left = (d.x + 12) + 'px'; d.ghost.style.top = (d.y + 12) + 'px';
  const under = document.elementFromPoint(d.x, d.y);
  highlightDrop(under);
  const wrap = under && under.closest('.calwrap,.foldertabs');
  if (wrap) {
    const box = wrap.getBoundingClientRect();
    if (d.x < box.left + 36) wrap.scrollLeft -= 10;
    else if (d.x > Math.min(box.right, innerWidth) - 36) wrap.scrollLeft += 10;
  }
  if (d.y < 65) window.scrollBy(0, -10);
  else if (d.y > innerHeight - 65) window.scrollBy(0, 10);
  d.frame = requestAnimationFrame(touchDragFrame);
}
document.addEventListener('pointermove', e => {
  const d = touchDrag; if (!d || e.pointerId !== d.pointer) return;
  d.x = e.clientX; d.y = e.clientY;
  if (!d.active && Math.hypot(d.x - d.startX, d.y - d.startY) > 8) {
    d.active = true; dragId = d.id; d.card.classList.add('dragging');
    d.ghost = document.createElement('div'); d.ghost.className = 'drag-preview';
    const l = byId[d.id];
    d.ghost.textContent = CLASSES.find(c => c.id === l.cid).name + ' · ' + (l.period || '課節');
    document.body.appendChild(d.ghost); touchDragFrame();
  }
  if (d.active) e.preventDefault();
}, { passive: false });
document.addEventListener('pointerup', e => {
  if (!touchDrag || e.pointerId !== touchDrag.pointer) return;
  if (touchDrag.active) {
    finishDrop(targetForDrop(document.elementFromPoint(e.clientX, e.clientY)));
    suppressClickUntil = Date.now() + 500;
  }
  clearDrag();
});
document.addEventListener('pointercancel', () => { if (touchDrag) clearDrag(); });

// ---------- 事件 ----------
$('nav').addEventListener('click', e => {
  const b = e.target.closest('button[data-v]'); if (!b) return;
  view = b.dataset.v; localStorage.setItem(LS_VIEW, view); render();
});
$('btnSet').onclick = openSettings;
$('btnSync').onclick = () => syncNow(true);

$('view').addEventListener('click', e => {
  if (Date.now() < suppressClickUntil) { e.preventDefault(); return; }
  const q = e.target.closest('[data-quick]');
  if (q) {
    const id = q.dataset.quick, r = DATA.rec[id] || {};
    const i = CYCLE.indexOf(r.s || '');
    const next = CYCLE[(i < 0 ? 0 : i + 1) % CYCLE.length];
    if (!next && !r.a && !r.n) delete DATA.rec[id];
    else DATA.rec[id] = Object.assign({}, r, { s: next || undefined });
    touch(); return;
  }
  const sb = e.target.closest('[data-setid]');
  if (sb) {
    const id = sb.dataset.setid, s = sb.dataset.sets, r = DATA.rec[id] || {};
    const ns = r.s === s ? '' : s;
    if (!ns && !r.a && !r.n) delete DATA.rec[id];
    else DATA.rec[id] = Object.assign({}, r, { s: ns || undefined });
    touch(); return;
  }
  const ed = e.target.closest('[data-edit]');
  if (ed) { openLesson(ed.dataset.edit); return; }
  const tn = e.target.closest('[data-tnote]');
  if (tn) { openTaskNote(tn.dataset.tnote); return; }
  const wk = e.target.closest('[data-wk]');
  if (wk) { weekOffset = wk.dataset.wk === '0' ? 0 : weekOffset + Number(wk.dataset.wk); selDay = null; render(); return; }
  const mo = e.target.closest('[data-mo]');
  if (mo) { monthOffset = mo.dataset.mo === '0' ? 0 : monthOffset + Number(mo.dataset.mo); selDay = null; render(); return; }
  const cm = e.target.closest('[data-cm]');
  if (cm) { calMode = cm.dataset.cm; localStorage.setItem('tp.calmode', calMode); render(); return; }
  const ct = e.target.closest('[data-class]');
  if (ct) { classFilter = ct.dataset.class; localStorage.setItem(LS_CLASS, classFilter); render(); return; }
  const ad = e.target.closest('[data-addday]');
  if (ad) { openAddLesson(ad.dataset.addday); return; }
  const pd = e.target.closest('[data-prdel]');
  if (pd) { removePrint(pd.dataset.prdel); toast('已刪除'); return; }
  const ped = e.target.closest('[data-predit]');
  if (ped) { editingPrintId = ped.dataset.predit; render(); return; }
  const pec = e.target.closest('[data-predcancel]');
  if (pec) { editingPrintId = null; render(); return; }
  const pes = e.target.closest('[data-predsave]');
  if (pes) { savePrintEdit(pes.dataset.predsave, pes.closest('tr')); return; }
  if (e.target.id === 'prAdd') { addPrintFromForm(); return; }
  if (e.target.id === 'expPrint') { exportPrintCsv(); return; }
  if (e.target.id === 'btnSetGo') { openSettings(); return; }
  if (e.target.closest('.lz')) return;
  const dayCell = e.target.closest('[data-day]');
  if (dayCell) {
    const { day } = dayCell.dataset;
    const scrollLeft = $('view').querySelector('.calwrap')?.scrollLeft;
    selDay = selDay === day ? null : day;
    render();
    if (scrollLeft != null) $('view').querySelector('.calwrap').scrollLeft = scrollLeft;
    $('view').querySelector(`[data-day="${day}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (e.target.id === 'expCsv') { exportCsv(); return; }
  if (e.target.id === 'expJson') { download(`教學進度備份_${todayISO()}.json`, JSON.stringify(DATA, null, 1), 'application/json'); return; }
  if (e.target.id === 'impJson') {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json';
    inp.onchange = () => {
      const f = inp.files[0]; if (!f) return;
      const fr = new FileReader();
      fr.onload = () => {
        try { DATA = mergeData(DATA, JSON.parse(fr.result)); saveLocal(); if (PLAN) initPlan(PLAN); render(); toast('已匯入'); }
        catch (err) { toast('檔案讀不到：' + err.message); }
      };
      fr.readAsText(f);
    };
    inp.click(); return;
  }
});
$('view').addEventListener('change', e => {
  if (e.target.id === 'selClass') { classFilter = e.target.value; localStorage.setItem(LS_CLASS, classFilter); render(); return; }
  if (e.target.id === 'prFilter') { printClassFilter = e.target.value; localStorage.setItem('tp.pclass', printClassFilter); render(); return; }
  if (e.target.id === 'prCid') {
    const sz = CLASS_SIZE[e.target.value];
    if (sz) $('prCopies').value = sz;
    return;
  }
  const t = e.target.closest('[data-task]');
  if (t) {
    const id = t.dataset.task, st = DATA.task[id] || {};
    st.done = t.checked || undefined;
    if (!st.done && !st.n) delete DATA.task[id]; else DATA.task[id] = st;
    touch(); return;
  }
});
$('view').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.closest('.pr-new')) { e.preventDefault(); addPrintFromForm(); }
});
// ---------- 原位編輯（雙擊） ----------
function startInline(el) {
  if (el.querySelector('textarea')) return;
  const l = byId[el.dataset.lid]; if (!l) return;
  const f = el.dataset.inl;
  const r = recOf(l) || {};
  const cur = f === 'p' ? planOf(l) : f === 'a' ? (r.a || '') : (r.n || '');
  const ta = document.createElement('textarea');
  ta.className = 'inl'; ta.value = cur;
  ta.rows = Math.max(2, Math.min(6, cur.split('\n').length + 1));
  el.textContent = ''; el.classList.remove('ph'); el.appendChild(ta);
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  inlineOpen = true;
  let closed = false;
  const save = () => { if (closed) return; closed = true; inlineOpen = false; commitInline(l, f, ta.value); };
  ta.addEventListener('blur', save);
  ta.addEventListener('keydown', ev => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { closed = true; inlineOpen = false; ta.removeEventListener('blur', save); render(); }
    else if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); ta.blur(); }
  });
  ta.addEventListener('click', ev => ev.stopPropagation());
}
function commitInline(l, f, val) {
  val = val.replace(/\s+$/, '');
  if (f === 'p') {
    if (val && val !== l.plan) DATA.over[l.id] = val; else delete DATA.over[l.id];
  } else {
    const r = Object.assign({}, DATA.rec[l.id]);
    if (val) r[f] = val; else delete r[f];
    if (!r.s && !r.a && !r.n) delete DATA.rec[l.id]; else DATA.rec[l.id] = r;
  }
  touch();
}
$('view').addEventListener('dblclick', e => {
  const el = e.target.closest('[data-inl]');
  if (el) { e.preventDefault(); startInline(el); }
});

// ---------- 啟動 ----------
loadLocal();
loadPlanCache();
render();
if (localStorage.getItem(LS_PGIST)) refreshPlan(true);
if (localStorage.getItem(LS_TOKEN)) syncNow(true);
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => { }));
}
