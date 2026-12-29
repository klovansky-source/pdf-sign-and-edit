/* PDF sign and edit: the page's interface. Files never leave the device. */
{
'use strict';
const $ = id => document.getElementById(id);
const L = window.pdfjsLib, PL = window.PDFLib, C = window.PdfCore;
const inClaude = () => !!(window.claude && window.claude.use);
let framed = true; try { framed = window.self !== window.top; } catch (e) { framed = true; }

const S = {
  docs: [], pages: [], items: {}, zoom: 1, fit: true, tool: 'select', sel: null,
  undo: [], redo: [], tick: new Set(), cur: 0, name: 'document.pdf',
  style: { color: '#111111', hl: '#ffe14d', size: 12, width: 2, font: 'Helvetica', dateFmt: 'mdy' }
};
let uid = 1;
const nid = () => 'i' + Date.now().toString(36) + (uid++).toString(36);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- small helpers ---------- */
let toastT;
function toast(msg, ms = 3200) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, ms);
}
const busy = on => $('busy').hidden = !on;
function ask(msg, ok = 'OK', cancel = 'Cancel') {
  return new Promise(res => {
    const d = document.createElement('div'); d.className = 'dlg';
    d.innerHTML = `<div class="card"><h2></h2><div class="row"><div class="sp"></div><button class="btn" data-v="0"></button><button class="btn pri" data-v="1"></button></div></div>`;
    d.querySelector('h2').textContent = msg;
    d.querySelector('[data-v="0"]').textContent = cancel;
    d.querySelector('[data-v="1"]').textContent = ok;
    d.onclick = e => { const b = e.target.closest('[data-v]'); if (b || e.target === d) { d.remove(); res(b ? b.dataset.v === '1' : false); } };
    document.body.append(d); d.querySelector('.pri').focus();
  });
}
const readFile = f => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(new Uint8Array(r.result)); r.onerror = rej; r.readAsArrayBuffer(f); });
const readUrl = f => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); });
const loadImg = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
const todayStr = fmt => {
  const d = new Date(), y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate(), p = n => String(n).padStart(2, '0');
  if (fmt === 'iso') return `${y}-${p(m)}-${p(day)}`;
  if (fmt === 'dmy') return `${p(day)}/${p(m)}/${y}`;
  if (fmt === 'us') return `${p(m)}/${p(day)}/${y}`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
};

/* ---------- pdf.js setup ---------- */
if (L) { try { L.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.js'; } catch (e) {} }
const pdfOpts = bytes => ({ data: bytes.slice(), useSystemFonts: true, isEvalSupported: false, disableFontFace: false });

/* ---------- page geometry ---------- */
const docOf = pg => S.docs[pg.src];
const rotOf = pg => C.norm((pg.orot || 0) + (pg.rot || 0));
function dims(pg) { const r = rotOf(pg); return r % 180 ? [pg.ph, pg.pw] : [pg.pw, pg.ph]; }
const boxOf = pg => ({ ox: pg.ox || 0, oy: pg.oy || 0, W: pg.pw, H: pg.ph });
const pgById = id => S.pages.find(p => p.id === id);
const itemsOf = id => S.items[id] || (S.items[id] = []);

/* ---------- undo ---------- */
const snap = () => JSON.stringify({ pages: S.pages, items: S.items, values: S.docs.map(d => d.values) });
function pushUndo() { S.undo.push(snap()); if (S.undo.length > 80) S.undo.shift(); S.redo = []; updUndo(); }
function restore(json) {
  const o = JSON.parse(json);
  S.pages = o.pages; S.items = o.items; o.values.forEach((v, i) => { if (S.docs[i]) S.docs[i].values = v; });
  S.sel = null; buildViewer(); buildThumbs(); renderProps(); dirty(false);
}
function undo() { if (!S.undo.length) return; S.redo.push(snap()); restore(S.undo.pop()); updUndo(); }
function redo() { if (!S.redo.length) return; S.undo.push(snap()); restore(S.redo.pop()); updUndo(); }
function updUndo() { $('bUndo').disabled = !S.undo.length; $('bRedo').disabled = !S.redo.length; }

/* ---------- autosave on this device ---------- */
const idb = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    try {
      const r = indexedDB.open('pdf-sign-edit', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('s');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    } catch (e) { rej(e); }
  }));
  const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction('s', mode); const q = fn(t.objectStore('s')); t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); }); };
  return { get: k => tx('readonly', s => s.get(k)).catch(() => null), put: (k, v) => tx('readwrite', s => s.put(v, k)).catch(() => null) };
})();
let saveT, edited = false;
function dirty(changed = true) {
  if (changed) edited = true;
  updUndo();
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    if (!S.docs.length) return;
    idb.put('last', { name: S.name, ts: Date.now(), docs: S.docs.map(d => ({ name: d.name, bytes: d.bytes })), state: snap() });
  }, 1200);
}

/* ---------- opening ---------- */
function askPassword(again) {
  return new Promise(res => {
    busy(false);
    const d = $('dPw'); d.hidden = false; $('pw').value = '';
    $('pwTitle').textContent = again ? 'That password did not work. Try again' : 'This PDF has a password';
    setTimeout(() => $('pw').focus(), 50);
    $('pwForm').onsubmit = e => { e.preventDefault(); d.hidden = true; busy(true); res($('pw').value); };
    $('pwCancel').onclick = () => { d.hidden = true; res(null); };
  });
}
async function loadDoc(bytes, name) {
  const task = L.getDocument(pdfOpts(bytes));
  task.onPassword = (cb, reason) => askPassword(reason === 2).then(pw => pw == null ? task.destroy() : cb(pw));
  const pdf = await task.promise;
  let locked = false, fields = [];
  try { await PL.PDFDocument.load(bytes, { updateMetadata: false }); } catch (e) { locked = true; }
  try { fields = await C.listFields(PL, bytes); } catch (e) { fields = []; }
  const values = {};
  const doc = { name, bytes, pdf, fields, values, init: {}, locked, info: [] };
  fields.forEach(f => { if (!(f.name in doc.init)) doc.init[f.name] = f.value; values[f.name] = f.value; });
  for (let i = 1; i <= pdf.numPages; i++) {
    const p = await pdf.getPage(i);
    const v = p.view;
    doc.info.push({ pw: v[2] - v[0], ph: v[3] - v[1], ox: v[0], oy: v[1], orot: p.rotate || 0 });
  }
  return doc;
}
function pagesFor(srcIndex) {
  return S.docs[srcIndex].info.map((inf, i) => ({ id: nid(), src: srcIndex, index: i, rot: 0, ...inf }));
}
async function openFile(file, bytes) {
  if (edited && S.docs.length) {
    if (!(await ask('Open a new file? The edits to the current one are not saved.', 'Open new file'))) return;
  }
  busy(true);
  try {
    bytes = bytes || await readFile(file);
    const doc = await loadDoc(bytes, file.name || 'document.pdf');
    S.docs = [doc]; S.items = {}; S.undo = []; S.redo = []; S.sel = null; S.tick.clear();
    S.pages = pagesFor(0);
    S.name = (file.name || 'document.pdf').replace(/\.pdf$/i, '');
    S.fit = true; edited = false; textCache.clear(); hits = [];
    showDoc();
    if (doc.locked) toast('This PDF is locked against changes, so the saved copy will have its pages as pictures.', 6000);
    else if (doc.fields.length) toast(`This PDF has ${new Set(doc.fields.map(f => f.name)).size} form fields. Tap a blue box to fill it in.`, 4500);
    dirty(false);
  } catch (e) {
    console.error(e);
    toast(/password/i.test(e && e.name || '') ? 'The PDF stayed closed because it needs its password.' : 'That file could not be opened as a PDF.', 5000);
  } finally { busy(false); }
}
async function mergeFiles(files) {
  busy(true);
  try {
    pushUndo();
    for (const f of files) {
      const bytes = await readFile(f);
      const doc = await loadDoc(bytes, f.name);
      S.docs.push(doc);
      S.pages.push(...pagesFor(S.docs.length - 1));
    }
    buildViewer(); buildThumbs(); dirty();
    toast(files.length > 1 ? `Added ${files.length} PDFs at the end.` : `Added the pages of ${files[0].name} at the end.`);
  } catch (e) { console.error(e); toast('That file could not be added.'); }
  finally { busy(false); }
}
function showDoc() {
  $('welcome').hidden = true; $('tools').hidden = false; $('zoombar').hidden = false;
  ['bSave', 'bPages', 'bFind'].forEach(id => $(id).disabled = false);
  buildTools(); buildViewer(); buildThumbs(); renderProps();
}

/* ---------- tools ---------- */
const IC = {
  select: '<path d="M5 3l13 8-6 1.5L9 19z"/>',
  sign: '<path d="M3 17c3 0 4-9 6-9s0 8 2 8 2-4 4-4 1 3 3 3"/><path d="M3 21h18"/>',
  init: '<path d="M4 18V6l5 8 5-8v12"/><path d="M17 18h4"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  date: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  check: '<path d="M4 12l5 5L20 6"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  hl: '<path d="M9 15l-4 4h6"/><path d="M8 14l7-9 4 3-7 9z"/>',
  ul: '<path d="M7 4v7a5 5 0 0 0 10 0V4"/><path d="M5 20h14"/>',
  st: '<path d="M16 6a4 3 0 0 0-8 1c0 4 8 3 8 7a4 3 0 0 1-8 1"/><path d="M4 12h16"/>',
  pen: '<path d="M3 19c4-1 5-6 8-9s6-4 8-2-2 6-6 8"/>',
  rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="9" ry="7"/>',
  line: '<path d="M5 19 19 5"/>',
  arrow: '<path d="M5 19 19 5M10 5h9v9"/>',
  white: '<rect x="4" y="6" width="16" height="12" rx="1"/><path d="M8 10h8M8 14h5" stroke-dasharray="2 2"/>',
  note: '<path d="M4 4h16v12H9l-5 4z"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 17-5-5-9 8"/>'
};
const TOOLS = [
  ['select', 'Select'], 0, ['sign', 'Sign'], ['init', 'Initials'], ['text', 'Text'], ['date', 'Date'], ['check', 'Check'], ['x', 'X mark'], 0,
  ['edit', 'Edit text'], ['white', 'Whiteout'], ['hl', 'Highlight'], ['ul', 'Underline'], ['st', 'Strike'], 0,
  ['pen', 'Pen'], ['rect', 'Box'], ['ellipse', 'Circle'], ['line', 'Line'], ['arrow', 'Arrow'], 0, ['note', 'Comment'], ['image', 'Image']
];
const HINT = {
  select: 'Tap a mark to move it, or a blue box to fill it in.',
  text: 'Tap where the text goes.', date: 'Tap where the date goes.', check: 'Tap to place a checkmark.', x: 'Tap to place an X.',
  edit: 'Tap a word or line in the PDF to change it. The old text is covered and new text goes on top.',
  white: 'Drag over what you want to cover up. The words underneath are hidden from view but not removed from the file.', hl: 'Drag across text to highlight it.', ul: 'Drag across text to underline it.',
  st: 'Drag across text to strike it out.', pen: 'Draw with your finger or mouse.', rect: 'Drag to draw a box.', ellipse: 'Drag to draw a circle.',
  line: 'Drag to draw a line.', arrow: 'Drag to draw an arrow.', note: 'Tap where the comment goes.'
};
const DRAG = new Set(['white', 'hl', 'ul', 'st', 'pen', 'rect', 'ellipse', 'line', 'arrow']);
const TAP = new Set(['text', 'date', 'check', 'x', 'note', 'edit']);
const svg = (p, cls = '') => `<svg viewBox="0 0 24 24" class="${cls}">${p}</svg>`;
function buildTools() {
  $('tools').innerHTML = TOOLS.map(t => t ? `<button class="tb" data-tool="${t[0]}" aria-pressed="${S.tool === t[0]}" title="${t[1]}"${t[0] === 'sign' ? ' aria-haspopup="menu"' : ''}>${svg(IC[t[0]])}<span>${t[1]}${t[0] === 'sign' ? ' ▾' : ''}</span></button>` : '<div class="sep"></div>').join('');
}
$('tools').addEventListener('click', e => {
  const b = e.target.closest('[data-tool]'); if (!b) return;
  const t = b.dataset.tool;
  if (t === 'sign') { openSignMenu(b); return; }
  if (t === 'init') { openSig(t); return; }
  if (t === 'image') { $('fImg').click(); return; }
  setTool(t);
});
function setTool(t) {
  S.tool = t;
  document.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === t));
  document.querySelectorAll('.pg').forEach(p => p.classList.toggle('drawing', t !== 'select'));
  document.querySelectorAll('.ov').forEach(o => { o.classList.toggle('draw', DRAG.has(t)); o.classList.toggle('place', TAP.has(t)); });
  if (t !== 'select') select(null); else renderProps();
}

/* ---------- properties bar ---------- */
const INK = ['#111111', '#1a3fb0', '#c8102e', '#1b7f3b', '#d6127e'];
const HLC = ['#ffe14d', '#8ef58a', '#ff9ecb', '#8fd3ff'];
function selItem() { if (!S.sel) return null; return itemsOf(S.sel.pg).find(i => i.id === S.sel.id) || null; }
function renderProps() {
  const p = $('props'); const it = selItem(); const t = it ? it.t : S.tool;
  let h = '';
  const swatches = (list, cur) => list.map(c => `<button class="sw" data-color="${c}" style="background:${c}" aria-label="Colour ${c}" aria-pressed="${cur === c}"></button>`).join('');
  const kind = it ? (it.t === 'mark' ? 'mark' : it.t === 'rect' && it.fill === '#ffffff' && !it.stroke ? 'white' : it.t) : S.tool;
  if (['text', 'date', 'edit'].includes(kind)) {
    const cur = it || S.style;
    h += swatches(INK, it ? it.color : S.style.color);
    h += `<label>Size <input type="number" id="pSize" min="5" max="96" step="1" value="${Math.round((it ? it.size : S.style.size) * 10) / 10}"></label>`;
    h += `<label>Font <select id="pFont">${['Helvetica', 'Times', 'Courier'].map(f => `<option ${cur.font === f ? 'selected' : ''}>${f}</option>`).join('')}</select></label>`;
    h += `<label><input type="checkbox" id="pBold" ${cur.bold ? 'checked' : ''}> Bold</label>`;
    if (kind === 'date' && !it) h += `<label>Format <select id="pDate">${[['mdy', todayStr('mdy')], ['iso', todayStr('iso')], ['dmy', todayStr('dmy')], ['us', todayStr('us')]].map(o => `<option value="${o[0]}" ${S.style.dateFmt === o[0] ? 'selected' : ''}>${o[1]}</option>`).join('')}</select></label>`;
  } else if (['pen', 'line', 'arrow', 'rect', 'ellipse'].includes(kind)) {
    h += swatches(INK, it ? (it.stroke || it.color) : S.style.color);
    h += `<label>Width <input type="number" id="pWidth" min="0.5" max="20" step="0.5" value="${it ? it.width : S.style.width}"></label>`;
    if (kind === 'rect' || kind === 'ellipse') h += `<label><input type="checkbox" id="pFill" ${it && it.fill ? 'checked' : ''}> Filled</label>`;
  } else if (['hl', 'ul', 'st'].includes(kind)) {
    h += swatches(kind === 'hl' || (it && it.mode === 'hl') ? HLC : INK, it ? it.color : (kind === 'hl' ? S.style.hl : S.style.color));
  } else if (kind === 'mark' || kind === 'check' || kind === 'x') {
    h += swatches(INK, it ? it.color : S.style.color);
  }
  if (it) {
    h += '<div class="sp"></div>';
    if (it.t === 'note') h += `<button class="tb" id="pNote">Edit comment</button>`;
    if (it.t === 'img' || it.t === 'text') h += `<button class="tb" id="pAll" title="Put a copy in the same spot on every page">Every page</button>`;
    h += `<button class="tb" id="pDup" title="Duplicate">Copy</button><button class="tb" id="pDel" title="Delete">${svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>')}Delete</button>`;
  } else if (HINT[S.tool]) {
    h += `<span class="small">${esc(HINT[S.tool])}</span>`;
  }
  p.innerHTML = h; p.hidden = !h || !S.docs.length;
}
$('props').addEventListener('click', e => {
  const sw = e.target.closest('[data-color]'); const it = selItem();
  if (sw) {
    const c = sw.dataset.color;
    if (it) {
      pushUndo();
      if (it.t === 'rect' || it.t === 'ellipse') { if (it.stroke) it.stroke = c; if (it.fill && it.fill !== '#ffffff') it.fill = c; it.color = c; }
      else it.color = c;
      redrawItem(S.sel.pg, it); dirty();
    } else if (S.tool === 'hl') S.style.hl = c; else S.style.color = c;
    renderProps(); return;
  }
  if (!it) return;
  if (e.target.closest('#pDel')) delSel();
  else if (e.target.closest('#pDup')) dupSel();
  else if (e.target.closest('#pAll')) everyPage();
  else if (e.target.closest('#pNote')) editNote(S.sel.pg, it);
});
$('props').addEventListener('change', e => {
  const it = selItem(); const id = e.target.id;
  const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  if (it) pushUndo();
  if (id === 'pSize') { const n = Math.max(5, Math.min(96, parseFloat(v) || 12)); if (it) it.size = n; else S.style.size = n; }
  if (id === 'pFont') { if (it) it.font = v; else S.style.font = v; }
  if (id === 'pBold') { if (it) it.bold = v; else S.style.bold = v; }
  if (id === 'pDate') S.style.dateFmt = v;
  if (id === 'pWidth') { const n = Math.max(0.5, Math.min(20, parseFloat(v) || 2)); if (it) it.width = n; else S.style.width = n; }
  if (id === 'pFill' && it) { it.fill = v ? (it.stroke || it.color || '#111111') : null; it.fillOpacity = 0.25; if (!it.stroke && !it.fill) it.stroke = it.color || '#111111'; }
  if (it) { if (it.t === 'text') fitText(it); redrawItem(S.sel.pg, it); dirty(); }
});

/* ---------- viewer ---------- */
const viewer = $('viewer');
let io, renderQ = new Map();
function fitZoom() {
  const w = viewer.clientWidth - 24;
  const maxW = Math.max(...S.pages.map(p => dims(p)[0]), 100);
  return Math.max(0.25, Math.min(1.5, w / maxW));
}
function setZoom(z, keep = true) {
  const old = S.zoom; const ratio = viewer.scrollTop / Math.max(1, viewer.scrollHeight);
  S.zoom = Math.max(0.25, Math.min(5, z));
  $('zInfo').textContent = Math.round(S.zoom * 100) + '%';
  if (old !== S.zoom || !keep) { buildViewer(); viewer.scrollTop = ratio * viewer.scrollHeight; }
}
function buildViewer() {
  if (S.fit) S.zoom = fitZoom();
  $('zInfo').textContent = Math.round(S.zoom * 100) + '%';
  if (io) io.disconnect();
  renderQ.forEach(t => { try { t.cancel(); } catch (e) {} }); renderQ.clear();
  const z = S.zoom;
  viewer.innerHTML = '<div id="pages"></div>';
  const wrap = $('pages');
  io = new IntersectionObserver(es => es.forEach(en => { if (en.isIntersecting) paintPage(en.target); }), { root: viewer, rootMargin: '600px 0px' });
  S.pages.forEach((pg, i) => {
    const [dw, dh] = dims(pg);
    const d = document.createElement('div');
    d.className = 'pg' + (S.tool !== 'select' ? ' drawing' : ''); d.dataset.id = pg.id; d.dataset.n = i;
    d.style.width = dw * z + 'px'; d.style.height = dh * z + 'px';
    d.innerHTML = `<canvas></canvas><div class="ov${DRAG.has(S.tool) ? ' draw' : ''}${TAP.has(S.tool) ? ' place' : ''}"></div><div class="fl"></div><div class="its"></div>`;
    d.setAttribute('aria-label', 'Page ' + (i + 1));
    wrap.append(d);
    renderFields(d, pg); renderItems(pg.id);
    io.observe(d);
  });
  showHits();
}
async function paintPage(div) {
  const pg = pgById(div.dataset.id); if (!pg) return;
  const z = S.zoom, key = z + '|' + rotOf(pg);
  if (div.dataset.painted === key) return;
  div.dataset.painted = key;
  const cv = div.querySelector('canvas');
  const [dw, dh] = dims(pg);
  let dpr = Math.min(window.devicePixelRatio || 1, 3);
  const maxPx = 16e6; if (dw * dh * z * z * dpr * dpr > maxPx) dpr = Math.sqrt(maxPx / (dw * dh * z * z));
  const w = Math.floor(dw * z * dpr), h = Math.floor(dh * z * dpr);
  if (pg.blank) { cv.width = w; cv.height = h; const c = cv.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, w, h); return; }
  try {
    const page = await docOf(pg).pdf.getPage(pg.index + 1);
    const vp = page.getViewport({ scale: z * dpr, rotation: rotOf(pg) });
    const off = document.createElement('canvas'); off.width = Math.floor(vp.width); off.height = Math.floor(vp.height);
    const old = renderQ.get(pg.id); if (old) try { old.cancel(); } catch (e) {}
    const task = page.render({ canvasContext: off.getContext('2d'), viewport: vp, annotationMode: L.AnnotationMode ? L.AnnotationMode.ENABLE : 1 });
    renderQ.set(pg.id, task);
    await task.promise;
    renderQ.delete(pg.id);
    if (div.dataset.painted !== key) return;
    cv.width = off.width; cv.height = off.height; cv.getContext('2d').drawImage(off, 0, 0);
    getText(pg);
  } catch (e) { if (!(e && e.name === 'RenderingCancelledException')) console.warn(e); div.dataset.painted = ''; }
}
function pageDiv(id) { return viewer.querySelector(`.pg[data-id="${id}"]`); }
function curPage() { return S.pages[Math.min(S.cur, S.pages.length - 1)] || S.pages[0]; }
viewer.addEventListener('scroll', () => {
  const mid = viewer.getBoundingClientRect().top + viewer.clientHeight / 2;
  let best = 0, bd = 1e9;
  viewer.querySelectorAll('.pg').forEach((d, i) => { const r = d.getBoundingClientRect(); const dd = Math.abs((r.top + r.bottom) / 2 - mid); if (dd < bd) { bd = dd; best = i; } });
  if (best !== S.cur) { S.cur = best; markThumb(); }
}, { passive: true });
window.addEventListener('resize', () => { if (S.fit && S.docs.length) { clearTimeout(window._rz); window._rz = setTimeout(buildViewer, 150); } });
$('zIn').onclick = () => { S.fit = false; setZoom(S.zoom * 1.25); };
$('zOut').onclick = () => { S.fit = false; setZoom(S.zoom / 1.25); };
$('zFit').onclick = () => { S.fit = true; setZoom(fitZoom(), false); };
viewer.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); S.fit = false; setZoom(S.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)); }, { passive: false });
// pinch to zoom on touch screens
let pinch = null;
viewer.addEventListener('touchstart', e => {
  if (e.touches.length === 2) {
    const [a, b] = e.touches; pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), z: S.zoom, s: 1 };
    const r = viewer.getBoundingClientRect();
    $('pages').style.transformOrigin = `${(a.clientX + b.clientX) / 2 - r.left + viewer.scrollLeft}px ${(a.clientY + b.clientY) / 2 - r.top + viewer.scrollTop}px`;
  }
}, { passive: true });
viewer.addEventListener('touchmove', e => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();
  const [a, b] = e.touches; pinch.s = Math.max(0.3, Math.min(4, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / pinch.d));
  $('pages').style.transform = `scale(${pinch.s})`;
}, { passive: false });
viewer.addEventListener('touchend', () => {
  if (!pinch) return; const p = pinch; pinch = null;
  $('pages').style.transform = '';
  if (Math.abs(p.s - 1) > 0.05) { S.fit = false; setZoom(p.z * p.s); }
});

/* ---------- text in the PDF (for find, highlight and edit) ---------- */
const textCache = new Map();
function getText(pg) {
  if (pg.blank) return Promise.resolve([]);
  const key = pg.src + '|' + pg.index + '|' + rotOf(pg);
  if (!textCache.has(key)) textCache.set(key, (async () => {
    const page = await docOf(pg).pdf.getPage(pg.index + 1);
    const vp = page.getViewport({ scale: 1, rotation: rotOf(pg) });
    const tc = await page.getTextContent();
    const out = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const t = L.Util.transform(vp.transform, it.transform);
      const fh = Math.hypot(t[2], t[3]) || 10, a = Math.atan2(t[1], t[0]);
      const ca = Math.cos(a), sa = Math.sin(a), w = it.width || fh * it.str.length * 0.5;
      const up = [sa * fh * 0.88, -ca * fh * 0.88], dn = [-sa * fh * 0.22, ca * fh * 0.22];
      const p0 = [t[4], t[5]], p1 = [t[4] + ca * w, t[5] + sa * w];
      const pts = [[p0[0] + up[0], p0[1] + up[1]], [p1[0] + up[0], p1[1] + up[1]], [p0[0] + dn[0], p0[1] + dn[1]], [p1[0] + dn[0], p1[1] + dn[1]]];
      const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
      const st = tc.styles[it.fontName] || {};
      out.push({ str: it.str, x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), fh, flat: Math.abs(sa) < 0.02 && ca > 0, base: t[5], bx: t[4], fam: st.fontFamily || '' });
    }
    return out;
  })().catch(() => []));
  return textCache.get(key);
}

/* ---------- form fields ---------- */
function renderFields(div, pg) {
  const fl = div.querySelector('.fl'); fl.innerHTML = '';
  if (pg.blank) return;
  const doc = docOf(pg); const z = S.zoom, r = rotOf(pg), box = boxOf(pg);
  doc.fields.filter(f => f.page === pg.index && !f.readOnly).forEach(f => {
    const [X, Y, W, H] = f.rect;
    const c1 = C.fromPdf(X, Y, box, r), c2 = C.fromPdf(X + W, Y + H, box, r);
    const x = Math.min(c1[0], c2[0]), y = Math.min(c1[1], c2[1]), w = Math.abs(c2[0] - c1[0]), h = Math.abs(c2[1] - c1[1]);
    let el;
    const key = pg.src + ':' + f.name;
    if (f.type === 'text') {
      el = document.createElement(f.multiline ? 'textarea' : 'input');
      el.value = doc.values[f.name] || '';
      el.style.fontSize = Math.max(8, Math.min(h * 0.62, f.multiline ? 12 : 16) * z) + 'px';
      el.oninput = () => { doc.values[f.name] = el.value; syncField(key, el); dirty(); };
      el.onfocus = () => { if (!el._u) { pushUndo(); el._u = 1; } };
      el.onblur = () => { el._u = 0; };
    } else if (f.type === 'check') {
      el = document.createElement('input'); el.type = 'checkbox'; el.checked = !!doc.values[f.name];
      el.onchange = () => { pushUndo(); doc.values[f.name] = el.checked; syncField(key, el); dirty(); };
    } else if (f.type === 'radio') {
      el = document.createElement('input'); el.type = 'radio'; el.name = 'r_' + key; el.value = f.option || ''; el.checked = doc.values[f.name] === f.option;
      el.onchange = () => { pushUndo(); doc.values[f.name] = f.option; syncField(key, el); dirty(); };
    } else {
      el = document.createElement('select');
      el.innerHTML = '<option value=""></option>' + (f.options || []).map(o => `<option>${esc(o)}</option>`).join('');
      el.value = doc.values[f.name] || '';
      el.style.fontSize = Math.max(8, Math.min(h * 0.6, 14) * z) + 'px';
      el.onchange = () => { pushUndo(); doc.values[f.name] = el.value; syncField(key, el); dirty(); };
    }
    el.className = 'fld'; el.dataset.key = key; el.title = f.name; el.setAttribute('aria-label', f.name);
    Object.assign(el.style, { left: x * z + 'px', top: y * z + 'px', width: w * z + 'px', height: h * z + 'px' });
    fl.append(el);
  });
}
function syncField(key, src) {
  const [si, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
  const v = S.docs[si].values[name];
  viewer.querySelectorAll(`.fld[data-key="${CSS.escape(key)}"]`).forEach(el => {
    if (el === src) return;
    if (el.type === 'checkbox') el.checked = !!v; else if (el.type === 'radio') el.checked = el.value === v; else el.value = v;
  });
}

/* ---------- marks on the page ---------- */
const FAM = { Helvetica: 'Helvetica, Arial, sans-serif', Times: '"Times New Roman", Times, serif', Courier: '"Courier New", Courier, monospace' };
const mctx = document.createElement('canvas').getContext('2d');
function fitText(it) {
  mctx.font = `${it.bold ? 700 : 400} ${it.size}px ${FAM[it.font] || FAM.Helvetica}`;
  const lines = String(it.text || '').split('\n');
  it.w = Math.max(12, ...lines.map(l => mctx.measureText(l || ' ').width)) + 8;
  it.h = lines.length * it.size * 1.2 + 4;
}
function bb(it) {
  if (it.t === 'line') { const p = Math.max(it.width * 2, 6) + (it.arrow ? 10 : 0); return { x: Math.min(it.x1, it.x2) - p, y: Math.min(it.y1, it.y2) - p, w: Math.abs(it.x2 - it.x1) + 2 * p, h: Math.abs(it.y2 - it.y1) + 2 * p }; }
  if (it.t === 'pen') { const xs = it.pts.map(q => q[0]), ys = it.pts.map(q => q[1]), p = it.width + 2; return { x: Math.min(...xs) - p, y: Math.min(...ys) - p, w: Math.max(...xs) - Math.min(...xs) + 2 * p, h: Math.max(...ys) - Math.min(...ys) + 2 * p }; }
  if (it.t === 'hl') { const x = Math.min(...it.rects.map(q => q[0])), y = Math.min(...it.rects.map(q => q[1])); return { x: x - 1, y: y - 1, w: Math.max(...it.rects.map(q => q[0] + q[2])) - x + 2, h: Math.max(...it.rects.map(q => q[1] + q[3])) - y + 2 }; }
  if (it.t === 'note') return { x: it.x, y: it.y, w: 18, h: 18 };
  if (it.t === 'rect' || it.t === 'ellipse') { const p = it.stroke ? it.width / 2 : 0; return { x: it.x - p, y: it.y - p, w: it.w + 2 * p, h: it.h + 2 * p }; }
  return { x: it.x, y: it.y, w: it.w, h: it.h };
}
function inner(it, b) {
  const vb = `viewBox="${b.x} ${b.y} ${b.w} ${b.h}" preserveAspectRatio="none"`;
  const c = esc(it.color || '#111111');
  switch (it.t) {
    case 'img': return `<img src="${esc(it.src)}" alt="">`;
    case 'text': return '';
    case 'note': return `<div class="note" title="Comment">${svg('<path d="M4 5h16v11H9l-5 4z"/>')}</div>`;
    case 'rect': return `<svg ${vb}><rect x="${it.x}" y="${it.y}" width="${it.w}" height="${it.h}" fill="${it.fill ? esc(it.fill) : 'none'}" fill-opacity="${it.fill === '#ffffff' ? 1 : (it.fillOpacity ?? 1)}" stroke="${it.stroke ? esc(it.stroke) : 'none'}" stroke-width="${it.width || 1}"/></svg>`;
    case 'ellipse': return `<svg ${vb}><ellipse cx="${it.x + it.w / 2}" cy="${it.y + it.h / 2}" rx="${it.w / 2}" ry="${it.h / 2}" fill="${it.fill ? esc(it.fill) : 'none'}" fill-opacity="${it.fillOpacity ?? 1}" stroke="${it.stroke ? esc(it.stroke) : 'none'}" stroke-width="${it.width || 1}"/></svg>`;
    case 'line': {
      let s = `<line x1="${it.x1}" y1="${it.y1}" x2="${it.x2}" y2="${it.y2}" stroke="${c}" stroke-width="${it.width}" stroke-linecap="round"/>`;
      if (it.arrow) {
        const a = Math.atan2(it.y2 - it.y1, it.x2 - it.x1), Lh = Math.max(8, it.width * 4);
        const p = s2 => `${it.x2 - Lh * Math.cos(a + s2)},${it.y2 - Lh * Math.sin(a + s2)}`;
        s += `<polyline points="${p(-0.45)} ${it.x2},${it.y2} ${p(0.45)}" fill="none" stroke="${c}" stroke-width="${it.width}" stroke-linecap="round" stroke-linejoin="round"/>`;
      }
      return `<svg ${vb}>${s}</svg>`;
    }
    case 'pen': return `<svg ${vb}><polyline points="${it.pts.map(q => q.join(',')).join(' ')}" fill="none" stroke="${c}" stroke-width="${it.width}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case 'hl': return `<svg ${vb}>${it.rects.map(q => it.mode === 'hl'
      ? `<rect x="${q[0]}" y="${q[1]}" width="${q[2]}" height="${q[3]}" fill="${c}" fill-opacity="0.45"/>`
      : `<line x1="${q[0]}" x2="${q[0] + q[2]}" y1="${it.mode === 'ul' ? q[1] + q[3] - Math.max(1, q[3] * 0.06) : q[1] + q[3] * 0.55}" y2="${it.mode === 'ul' ? q[1] + q[3] - Math.max(1, q[3] * 0.06) : q[1] + q[3] * 0.55}" stroke="${c}" stroke-width="${Math.max(1, q[3] * 0.08)}"/>`).join('')}</svg>`;
    case 'mark': {
      const P = (a, bq) => `${it.x + a * it.w},${it.y + bq * it.h}`, sw = Math.max(1.2, it.w * 0.12);
      const d = it.sym === 'check' ? `<polyline points="${P(0.12, 0.55)} ${P(0.4, 0.84)} ${P(0.9, 0.16)}"/>` : `<line x1="${it.x + 0.15 * it.w}" y1="${it.y + 0.15 * it.h}" x2="${it.x + 0.85 * it.w}" y2="${it.y + 0.85 * it.h}"/><line x1="${it.x + 0.85 * it.w}" y1="${it.y + 0.15 * it.h}" x2="${it.x + 0.15 * it.w}" y2="${it.y + 0.85 * it.h}"/>`;
      return `<svg ${vb}><g fill="none" stroke="${c}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${d}</g></svg>`;
    }
  }
  return '';
}
const GRIP = `<div class="grip" title="Drag to move">${svg('<path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/>')}</div>`;
const HDL = `<div class="hdl" title="Drag to resize">${svg('<path d="M8 20h12V8"/>')}</div>`;
function itemEl(it, pgId) {
  const z = S.zoom, b = bb(it);
  const d = document.createElement('div');
  d.className = 'it ' + it.t + (S.sel && S.sel.id === it.id ? ' sel' : '');
  d.dataset.id = it.id; d.dataset.pg = pgId;
  Object.assign(d.style, { left: b.x * z + 'px', top: b.y * z + 'px', width: b.w * z + 'px', height: b.h * z + 'px' });
  if (it.t === 'hl' && it.mode === 'hl') d.style.mixBlendMode = 'multiply';
  d.innerHTML = inner(it, b) + (it.t === 'text' || it.t === 'note' ? GRIP : '') + (['img', 'text', 'rect', 'ellipse', 'mark'].includes(it.t) ? HDL : '');
  if (it.t === 'note') { d.style.width = d.style.height = '24px'; }
  if (it.t === 'text') {
    const ta = document.createElement('textarea');
    ta.value = it.text; ta.wrap = 'off'; ta.spellcheck = false; ta.setAttribute('aria-label', 'Text');
    Object.assign(ta.style, { fontSize: it.size * z + 'px', fontFamily: FAM[it.font] || FAM.Helvetica, fontWeight: it.bold ? 700 : 400, color: it.color, padding: 2 * z + 'px' });
    ta.addEventListener('focus', () => { if (!S.sel || S.sel.id !== it.id) select({ pg: pgId, id: it.id }); ta._u = 0; });
    ta.addEventListener('input', () => {
      if (!ta._u) { S.undo.push(ta._before || snap()); S.redo = []; ta._u = 1; }
      it.text = ta.value; fitText(it);
      d.style.width = it.w * z + 'px';
      if (ta.scrollWidth > ta.clientWidth + 1) it.w = ta.scrollWidth / z + 2;
      d.style.width = it.w * z + 'px'; d.style.height = it.h * z + 'px'; dirty();
    });
    ta.addEventListener('pointerdown', () => { ta._before = snap(); });
    ta.addEventListener('blur', () => {
      if (!it.text.trim()) { const arr = itemsOf(pgId), i = arr.indexOf(it); if (i >= 0) { arr.splice(i, 1); d.remove(); if (S.sel && S.sel.id === it.id) select(null); dirty(); } }
    });
    d.prepend(ta);
  }
  return d;
}
function renderItems(pgId) {
  const div = pageDiv(pgId); if (!div) return;
  const lay = div.querySelector('.its');
  lay.querySelectorAll('.it').forEach(e => e.remove());
  itemsOf(pgId).forEach(it => lay.append(itemEl(it, pgId)));
}
function redrawItem(pgId, it) {
  const div = pageDiv(pgId); if (!div) return;
  const old = div.querySelector(`.it[data-id="${it.id}"]`);
  const nu = itemEl(it, pgId);
  if (old) {
    const ta = old.querySelector('textarea'), focused = ta && document.activeElement === ta;
    old.replaceWith(nu);
    if (focused) nu.querySelector('textarea').focus();
  } else div.querySelector('.its').append(nu);
}
function select(sel) {
  const prev = S.sel; S.sel = sel;
  if (prev) { const p = viewer.querySelector(`.it[data-id="${prev.id}"]`); if (p) p.classList.remove('sel'); }
  if (sel) { const n = viewer.querySelector(`.it[data-id="${sel.id}"]`); if (n) n.classList.add('sel'); }
  renderProps();
}
function addItem(pgId, it, opts = {}) {
  if (!opts.noUndo) pushUndo();
  it.id = it.id || nid();
  itemsOf(pgId).push(it);
  redrawItem(pgId, it);
  if (opts.select !== false) { if (S.tool !== 'select' && !opts.keepTool) setTool('select'); select({ pg: pgId, id: it.id }); }
  dirty();
  return it;
}
function delSel() {
  const it = selItem(); if (!it) return;
  pushUndo(); const arr = itemsOf(S.sel.pg); arr.splice(arr.indexOf(it), 1);
  const el = viewer.querySelector(`.it[data-id="${it.id}"]`); if (el) el.remove();
  select(null); dirty();
}
function moveIt(it, dx, dy) {
  if ('x' in it) { it.x += dx; it.y += dy; }
  if (it.t === 'line') { it.x1 += dx; it.y1 += dy; it.x2 += dx; it.y2 += dy; }
  if (it.pts) it.pts = it.pts.map(q => [q[0] + dx, q[1] + dy]);
  if (it.rects) it.rects = it.rects.map(q => [q[0] + dx, q[1] + dy, q[2], q[3]]);
}
// Keep a mark on the same spot of the page when the page turns a quarter.
function turnItem(it, cw, dw, dh) {
  const f = cw ? (x, y) => [dh - y, x] : (x, y) => [y, dw - x];
  if (it.t === 'line') { [it.x1, it.y1] = f(it.x1, it.y1); [it.x2, it.y2] = f(it.x2, it.y2); return; }
  if (it.pts) { it.pts = it.pts.map(q => f(q[0], q[1])); return; }
  if (it.rects) { it.rects = it.rects.map(q => { const a = f(q[0], q[1]), b = f(q[0] + q[2], q[1] + q[3]); return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])]; }); return; }
  const w = it.w || 18, h = it.h || 18;
  if (it.t === 'rect' || it.t === 'ellipse') { const a = f(it.x, it.y), b = f(it.x + w, it.y + h); it.x = Math.min(a[0], b[0]); it.y = Math.min(a[1], b[1]); it.w = Math.abs(b[0] - a[0]); it.h = Math.abs(b[1] - a[1]); return; }
  const c = f(it.x + w / 2, it.y + h / 2); it.x = c[0] - w / 2; it.y = c[1] - h / 2;
}
function dupSel() {
  const it = selItem(); if (!it) return;
  const c = JSON.parse(JSON.stringify(it)); c.id = nid(); moveIt(c, 12, 12);
  addItem(S.sel.pg, c);
}
function everyPage() {
  const it = selItem(); if (!it) return;
  pushUndo();
  const src = pgById(S.sel.pg); let n = 0;
  S.pages.forEach(pg => {
    if (pg.id === src.id) return;
    const c = JSON.parse(JSON.stringify(it)); c.id = nid();
    const [dw, dh] = dims(pg);
    c.x = Math.min(c.x, Math.max(0, dw - c.w)); c.y = Math.min(c.y, Math.max(0, dh - c.h));
    itemsOf(pg.id).push(c); renderItems(pg.id); n++;
  });
  dirty(); toast(n ? `Copied to ${n} more page${n > 1 ? 's' : ''}.` : 'There is only one page.');
}

/* ---------- pointer work on pages ---------- */
let drag = null;
const ptOf = (e, div) => { const r = div.getBoundingClientRect(); return [(e.clientX - r.left) / S.zoom, (e.clientY - r.top) / S.zoom]; };
viewer.addEventListener('pointerdown', e => {
  if (pinch) return;
  const div = e.target.closest('.pg'); if (!div) return;
  const pgId = div.dataset.id, p = ptOf(e, div);
  const itEl = e.target.closest('.it');
  if (S.tool === 'select' || !DRAG.has(S.tool) && itEl && S.tool !== 'edit') {
    if (e.target.closest('.fld')) { select(null); return; }
    if (!itEl) { select(null); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return; }
    const it = itemsOf(itEl.dataset.pg).find(i => i.id === itEl.dataset.id); if (!it) return;
    if (S.tool !== 'select') setTool('select');
    select({ pg: itEl.dataset.pg, id: it.id });
    if (it.t === 'text' && e.target.tagName === 'TEXTAREA') return;
    if (it.t === 'note' && !e.target.closest('.grip')) { drag = { mode: 'note', it, pgId: itEl.dataset.pg, p, moved: false, id: e.pointerId }; div.setPointerCapture(e.pointerId); e.preventDefault(); return; }
    drag = { mode: e.target.closest('.hdl') ? 'resize' : 'move', it, pgId: itEl.dataset.pg, p, moved: false, id: e.pointerId, start: JSON.parse(JSON.stringify(it)) };
    div.setPointerCapture(e.pointerId); e.preventDefault();
    return;
  }
  if (TAP.has(S.tool)) { if (e.pointerType !== 'mouse') e.preventDefault(); drag = { mode: 'tap', pgId, p, id: e.pointerId }; return; }
  if (DRAG.has(S.tool)) {
    e.preventDefault(); div.setPointerCapture(e.pointerId);
    const box = document.createElement('div'); box.className = 'dragbox';
    drag = { mode: 'draw', pgId, p, q: p, pts: [p], id: e.pointerId, box };
    if (S.tool === 'pen' || S.tool === 'line' || S.tool === 'arrow') {
      drag.tmp = { id: 'tmp', t: S.tool === 'pen' ? 'pen' : 'line', pts: [p], x1: p[0], y1: p[1], x2: p[0], y2: p[1], arrow: S.tool === 'arrow', color: S.style.color, width: S.style.width };
    } else div.querySelector('.its').append(box);
  }
});
viewer.addEventListener('pointermove', e => {
  if (!drag || e.pointerId !== drag.id) return;
  const div = pageDiv(drag.pgId); if (!div) return;
  const q = ptOf(e, div), z = S.zoom;
  if (drag.mode === 'move' || drag.mode === 'note') {
    const dx = q[0] - drag.p[0], dy = q[1] - drag.p[1];
    if (!drag.moved && Math.hypot(dx, dy) * z < 3) return;
    if (!drag.moved) { pushUndo(); drag.moved = true; }
    drag.p = q; moveIt(drag.it, dx, dy); redrawItem(drag.pgId, drag.it);
  } else if (drag.mode === 'resize') {
    if (!drag.moved) { pushUndo(); drag.moved = true; }
    const it = drag.it, s0 = drag.start, dx = q[0] - drag.p[0], dy = q[1] - drag.p[1];
    if (it.t === 'text') { const k = Math.max(0.2, (s0.w + dx) / s0.w); it.size = Math.max(5, Math.min(96, s0.size * k)); fitText(it); }
    else if (it.t === 'img' || it.t === 'mark') { const k = Math.max(0.05, Math.max((s0.w + dx) / s0.w, (s0.h + dy) / s0.h)); it.w = Math.max(6, s0.w * k); it.h = Math.max(6, s0.h * k); }
    else { it.w = Math.max(4, s0.w + dx); it.h = Math.max(4, s0.h + dy); }
    redrawItem(drag.pgId, it);
  } else if (drag.mode === 'draw') {
    drag.q = q;
    if (drag.tmp) {
      if (drag.tmp.t === 'pen') { const last = drag.tmp.pts[drag.tmp.pts.length - 1]; if (Math.hypot(q[0] - last[0], q[1] - last[1]) * z > 1.5) drag.tmp.pts.push(q); }
      else { drag.tmp.x2 = q[0]; drag.tmp.y2 = q[1]; }
      redrawItem(drag.pgId, drag.tmp);
    } else {
      const x = Math.min(drag.p[0], q[0]), y = Math.min(drag.p[1], q[1]);
      Object.assign(drag.box.style, { left: x * z + 'px', top: y * z + 'px', width: Math.abs(q[0] - drag.p[0]) * z + 'px', height: Math.abs(q[1] - drag.p[1]) * z + 'px' });
    }
  }
});
const endDrag = async e => {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag; drag = null;
  const div = pageDiv(d.pgId);
  if (d.mode === 'note' && !d.moved) { editNote(d.pgId, d.it); return; }
  if (d.mode === 'move' || d.mode === 'resize' || d.mode === 'note') { if (d.moved) dirty(); return; }
  if (e.type === 'pointercancel') { if (d.box) d.box.remove(); if (d.tmp) { const el = viewer.querySelector('.it[data-id="tmp"]'); if (el) el.remove(); } return; }
  if (d.mode === 'tap') {
    const q = div ? ptOf(e, div) : d.p;
    if (Math.hypot(q[0] - d.p[0], q[1] - d.p[1]) * S.zoom > 10) return;
    placeAt(d.pgId, d.p);
    return;
  }
  if (d.mode === 'draw') {
    if (d.box) d.box.remove();
    const tmpEl = viewer.querySelector('.it[data-id="tmp"]'); if (tmpEl) tmpEl.remove();
    const p = d.p, q = d.q, x = Math.min(p[0], q[0]), y = Math.min(p[1], q[1]), w = Math.abs(q[0] - p[0]), h = Math.abs(q[1] - p[1]);
    const t = S.tool;
    if (t === 'pen') { if (d.tmp.pts.length) addItem(d.pgId, { t: 'pen', pts: d.tmp.pts, color: S.style.color, width: S.style.width }, { select: false }); return; }
    if (t === 'line' || t === 'arrow') { if (w + h < 3) return; addItem(d.pgId, { t: 'line', x1: p[0], y1: p[1], x2: q[0], y2: q[1], arrow: t === 'arrow', color: S.style.color, width: S.style.width }, { select: false }); return; }
    if (t === 'rect' || t === 'ellipse') { if (w < 3 || h < 3) return; addItem(d.pgId, { t, x, y, w, h, stroke: S.style.color, color: S.style.color, width: S.style.width, fill: null }, { select: false }); return; }
    if (t === 'white') { if (w < 2 || h < 2) return; addItem(d.pgId, { t: 'rect', x, y, w, h, fill: '#ffffff', stroke: null, color: '#ffffff' }, { select: false }); return; }
    if (t === 'hl' || t === 'ul' || t === 'st') {
      const pg = pgById(d.pgId); const texts = await getText(pg);
      const rects = [];
      for (const tx of texts) {
        const ox = Math.min(x + w, tx.x + tx.w) - Math.max(x, tx.x);
        const oy = Math.min(y + Math.max(h, 1), tx.y + tx.h) - Math.max(y, tx.y);
        if (ox > 1 && oy > Math.min(tx.h * 0.25, 2) || (h < 2 && y >= tx.y && y <= tx.y + tx.h && ox > 1)) {
          const x0 = Math.max(x, tx.x), x1 = Math.min(x + w, tx.x + tx.w);
          rects.push([x0, tx.y, x1 - x0, tx.h]);
        }
      }
      if (!rects.length) { if (w < 3) return; const hh = Math.max(h, 10); rects.push([x, h < 10 ? y - hh / 2 : y, w, hh]); }
      addItem(d.pgId, { t: 'hl', mode: t, rects, color: t === 'hl' ? S.style.hl : S.style.color }, { select: false });
    }
  }
};
viewer.addEventListener('pointerup', endDrag);
viewer.addEventListener('pointercancel', endDrag);

async function placeAt(pgId, p) {
  const t = S.tool, st = S.style;
  if (t === 'text' || t === 'date') {
    const it = { t: 'text', x: p[0] - 2, y: p[1] - st.size * 0.6, text: t === 'date' ? todayStr(st.dateFmt) : '', size: st.size, color: st.color, font: st.font, bold: !!st.bold };
    fitText(it); addItem(pgId, it);
    const ta = viewer.querySelector(`.it[data-id="${it.id}"] textarea`); if (ta) { ta.focus(); if (t === 'date') ta.select(); }
  } else if (t === 'check' || t === 'x') {
    const s = Math.max(10, st.size * 1.1);
    addItem(pgId, { t: 'mark', sym: t, x: p[0] - s / 2, y: p[1] - s / 2, w: s, h: s, color: st.color }, { select: false });
  } else if (t === 'note') {
    const it = addItem(pgId, { t: 'note', x: p[0] - 9, y: p[1] - 9, text: '' });
    editNote(pgId, it, true);
  } else if (t === 'edit') {
    const pg = pgById(pgId); const texts = await getText(pg);
    const hit = texts.filter(tx => p[0] >= tx.x - 2 && p[0] <= tx.x + tx.w + 2 && p[1] >= tx.y - 2 && p[1] <= tx.y + tx.h + 2).sort((a, b) => a.w * a.h - b.w * b.h)[0];
    if (!hit) { toast('No text found there. Try tapping right on a word, or use Whiteout and Text.'); return; }
    if (!hit.flat) { toast('That text is turned sideways, so cover it with Whiteout and add new text instead.'); return; }
    pushUndo();
    addItem(pgId, { t: 'rect', x: hit.x - 1, y: hit.y - 1, w: hit.w + 2, h: hit.h + 2, fill: '#ffffff', stroke: null, color: '#ffffff' }, { noUndo: true, select: false });
    const fam = /mono|courier/i.test(hit.fam) ? 'Courier' : /sans/i.test(hit.fam) ? 'Helvetica' : /serif|times/i.test(hit.fam) ? 'Times' : 'Helvetica';
    const size = Math.round(hit.fh * 10) / 10;
    const it = { t: 'text', x: hit.bx - 2, y: hit.base - 2 - size * 0.95, text: hit.str, size, color: '#111111', font: fam, bold: false };
    fitText(it);
    addItem(pgId, it, { noUndo: true });
    const ta = viewer.querySelector(`.it[data-id="${it.id}"] textarea`); if (ta) { ta.focus(); ta.select(); }
  }
}

/* ---------- comments ---------- */
function editNote(pgId, it, fresh) {
  const d = $('dNote'); d.hidden = false; $('noteText').value = it.text || '';
  setTimeout(() => $('noteText').focus(), 50);
  const close = () => { d.hidden = true; };
  $('noteOk').onclick = () => { if (!fresh) pushUndo(); it.text = $('noteText').value; close(); if (!it.text.trim() && fresh) { S.undo.pop(); removeItem(pgId, it); } dirty(); updUndo(); };
  $('noteCancel').onclick = () => { close(); if (fresh) { S.undo.pop(); removeItem(pgId, it); updUndo(); } };
  $('noteDel').onclick = () => { close(); if (!fresh) pushUndo(); else S.undo.pop(); removeItem(pgId, it); dirty(); };
}
function removeItem(pgId, it) {
  const arr = itemsOf(pgId), i = arr.indexOf(it); if (i >= 0) arr.splice(i, 1);
  const el = viewer.querySelector(`.it[data-id="${it.id}"]`); if (el) el.remove();
  if (S.sel && S.sel.id === it.id) select(null);
}

/* ---------- placing an image near the middle of the page in view ---------- */
function placeImage(src, w0, h0, kind) {
  const pg = curPage(); if (!pg) return;
  const [dw, dh] = dims(pg);
  const want = kind === 'init' ? 60 : kind === 'sig' ? 160 : kind === 'stamp' ? Math.min(216, dw * 0.45) : Math.min(220, dw * 0.5);
  let w = want, h = want * h0 / w0;
  if (kind === 'sig' && h > 60) { h = 60; w = h * w0 / h0; }
  const div = pageDiv(pg.id);
  let cy = dh / 2;
  if (div) { const r = div.getBoundingClientRect(), vr = viewer.getBoundingClientRect(); cy = Math.max(h / 2, Math.min(dh - h / 2, ((vr.top + vr.bottom) / 2 - r.top) / S.zoom)); }
  addItem(pg.id, { t: 'img', kind, src, x: (dw - w) / 2, y: cy - h / 2, w, h });
  toast('Drag it into place. Use the corner handle to resize.');
}
$('fImg').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    let url = await readUrl(f); let im = await loadImg(url);
    const max = 2000, k = Math.min(1, max / Math.max(im.width, im.height));
    if (k < 1 || !/^data:image\/(png|jpe?g)/.test(url)) {
      const c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      url = /jpe?g/.test(f.type) ? c.toDataURL('image/jpeg', 0.9) : c.toDataURL('image/png');
      im = { width: c.width, height: c.height };
    }
    if (S.tool !== 'select') setTool('select');
    placeImage(url, im.width, im.height, 'img');
  } catch (err) { toast('That image could not be read.'); }
};

/* ---------- signatures ---------- */
let sigKind = 'sig', sigTab = 'draw', sigUpload = null, padColor = '#111111', typedFont = 0, strokes = [];
const SIG_FONTS = ['"Dancing Script", cursive', '"Great Vibes", cursive', 'Caveat, cursive'];
const sigKey = k => 'pdfsign.v1.' + k;
function openSig(kind) {
  sigKind = kind; $('sigTitle').textContent = kind === 'init' ? 'Your initials' : 'Your signature';
  $('typed').placeholder = kind === 'init' ? 'Type your initials' : 'Type your name';
  const saved = store.get(sigKey(kind)) || [];
  $('sigSaved').innerHTML = saved.length ? saved.map((u, i) => `<button data-saved="${i}" title="Use this one"><img src="${esc(u)}" alt="Saved ${kind === 'init' ? 'initials' : 'signature'} ${i + 1}"></button>`).join('') + '<span class="small" style="align-self:center">Tap one to use it, or make a new one below.</span>' : '';
  $('dSig').hidden = false; setTab(sigTab); clearPad(); drawTyped();
}
$('sigSaved').addEventListener('click', e => {
  const b = e.target.closest('[data-saved]'); if (!b) return;
  const url = (store.get(sigKey(sigKind)) || [])[+b.dataset.saved]; if (!url) return;
  $('dSig').hidden = true;
  loadImg(url).then(im => { if (S.tool !== 'select') setTool('select'); placeImage(url, im.width, im.height, sigKind); });
});
function setTab(t) {
  sigTab = t;
  document.querySelectorAll('#dSig [data-tab]').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === t));
  document.querySelectorAll('#dSig [data-pane]').forEach(p => p.hidden = p.dataset.pane !== t);
  if (t === 'draw') sizePad();
  if (t === 'type') setTimeout(() => $('typed').focus(), 30);
}
document.querySelectorAll('#dSig [data-tab]').forEach(b => b.onclick = () => setTab(b.dataset.tab));
const pad = $('pad');
function sizePad() {
  const r = pad.getBoundingClientRect(); if (!r.width) return;
  const dpr = window.devicePixelRatio || 1; pad.width = r.width * dpr; pad.height = r.height * dpr;
  redrawPad();
}
function redrawPad() {
  const c = pad.getContext('2d'), dpr = window.devicePixelRatio || 1;
  c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, pad.width, pad.height);
  c.lineCap = c.lineJoin = 'round'; c.strokeStyle = padColor;
  for (const s of strokes) {
    c.beginPath();
    s.forEach((p, i) => {
      c.lineWidth = p[2];
      if (i === 0) c.moveTo(p[0], p[1]);
      else { const m = s[i - 1]; c.quadraticCurveTo(m[0], m[1], (m[0] + p[0]) / 2, (m[1] + p[1]) / 2); }
    });
    if (s.length === 1) { c.arc(s[0][0], s[0][1], 1.5, 0, 7); c.fillStyle = padColor; c.fill(); }
    c.stroke();
  }
}
function clearPad() { strokes = []; redrawPad(); }
$('padClear').onclick = clearPad;
$('padColors').innerHTML = ['#111111', '#1a3fb0', '#0b2a6b'].map(c => `<button class="sw" data-pc="${c}" style="background:${c}" aria-label="Ink ${c}" aria-pressed="${c === padColor}"></button>`).join('');
$('padColors').onclick = e => { const b = e.target.closest('[data-pc]'); if (!b) return; padColor = b.dataset.pc; $('padColors').querySelectorAll('[data-pc]').forEach(x => x.setAttribute('aria-pressed', x === b)); redrawPad(); drawTyped(); };
let padDown = null;
pad.addEventListener('pointerdown', e => { e.preventDefault(); pad.setPointerCapture(e.pointerId); const r = pad.getBoundingClientRect(); padDown = { t: performance.now(), x: e.clientX - r.left, y: e.clientY - r.top }; strokes.push([[padDown.x, padDown.y, 2.6]]); redrawPad(); });
pad.addEventListener('pointermove', e => {
  if (!padDown) return; const r = pad.getBoundingClientRect(); const x = e.clientX - r.left, y = e.clientY - r.top;
  const now = performance.now(), dist = Math.hypot(x - padDown.x, y - padDown.y), v = dist / Math.max(1, now - padDown.t);
  const w = Math.max(1.4, Math.min(3.6, 3.6 - v * 1.4)) * (e.pressure && e.pointerType === 'pen' ? 0.6 + e.pressure : 1);
  strokes[strokes.length - 1].push([x, y, w]); padDown = { t: now, x, y }; redrawPad();
});
const padUp = () => { padDown = null; };
pad.addEventListener('pointerup', padUp); pad.addEventListener('pointercancel', padUp);
function trim(canvas) {
  const c = canvas.getContext('2d'), { width: w, height: h } = canvas, d = c.getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const p = 6, out = document.createElement('canvas'); out.width = x1 - x0 + 1 + 2 * p; out.height = y1 - y0 + 1 + 2 * p;
  out.getContext('2d').drawImage(canvas, x0 - p, y0 - p, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}
function drawTyped() {
  const name = $('typed').value || ($('typed').placeholder.includes('initials') ? 'AB' : 'Your name');
  $('typedFonts').innerHTML = SIG_FONTS.map((f, i) => `<button data-font="${i}" aria-pressed="${i === typedFont}" style="font-family:${f};color:${padColor}">${esc(name)}</button>`).join('');
}
$('typed').addEventListener('input', drawTyped);
$('typedFonts').addEventListener('click', e => { const b = e.target.closest('[data-font]'); if (!b) return; typedFont = +b.dataset.font; drawTyped(); });
$('sigPick').onclick = () => $('fSigImg').click();
$('fSigImg').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const im = await loadImg(await readUrl(f));
    const k = Math.min(1, 1400 / Math.max(im.width, im.height));
    const c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
    const x = c.getContext('2d'); x.drawImage(im, 0, 0, c.width, c.height);
    const id = x.getImageData(0, 0, c.width, c.height), d = id.data;
    for (let i = 0; i < d.length; i += 4) { const lum = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; if (lum > 215) d[i + 3] = 0; else if (lum > 160) d[i + 3] = Math.round(d[i + 3] * (215 - lum) / 55); }
    x.putImageData(id, 0, 0);
    sigUpload = trim(c) || c;
    $('sigPrev').src = sigUpload.toDataURL('image/png'); $('sigPrev').hidden = false;
  } catch (err) { toast('That image could not be read.'); }
};
async function makeSig() {
  if (sigTab === 'draw') {
    if (!strokes.length) return null;
    const dpr = window.devicePixelRatio || 1, scale = Math.max(2, dpr);
    const r = pad.getBoundingClientRect(); const c = document.createElement('canvas'); c.width = r.width * scale; c.height = r.height * scale;
    const x = c.getContext('2d'); x.setTransform(scale, 0, 0, scale, 0, 0); x.lineCap = x.lineJoin = 'round'; x.strokeStyle = x.fillStyle = padColor;
    for (const s of strokes) { x.beginPath(); s.forEach((p, i) => { x.lineWidth = p[2]; if (!i) x.moveTo(p[0], p[1]); else { const m = s[i - 1]; x.quadraticCurveTo(m[0], m[1], (m[0] + p[0]) / 2, (m[1] + p[1]) / 2); } }); if (s.length === 1) { x.arc(s[0][0], s[0][1], 1.5, 0, 7); x.fill(); } x.stroke(); }
    return trim(c);
  }
  if (sigTab === 'type') {
    const name = $('typed').value.trim(); if (!name) return null;
    const f = SIG_FONTS[typedFont];
    try { await document.fonts.load(`120px ${f}`, name); } catch (e) {}
    const c = document.createElement('canvas'); const x = c.getContext('2d'); x.font = `120px ${f}`;
    c.width = Math.ceil(x.measureText(name).width + 80); c.height = 220;
    x.font = `120px ${f}`; x.fillStyle = padColor; x.textBaseline = 'middle'; x.fillText(name, 40, 115);
    return trim(c);
  }
  return sigUpload;
}
$('sigCancel').onclick = () => { $('dSig').hidden = true; };
$('dSig').addEventListener('click', e => { if (e.target === $('dSig')) $('dSig').hidden = true; });
$('sigOk').onclick = async () => {
  const c = await makeSig();
  if (!c) { toast(sigTab === 'draw' ? 'Draw your signature in the white box first.' : sigTab === 'type' ? 'Type your name first.' : 'Choose an image first.'); return; }
  const url = c.toDataURL('image/png');
  if ($('sigRemember').checked) {
    const list = (store.get(sigKey(sigKind)) || []).filter(u => u !== url); list.unshift(url);
    if (!store.set(sigKey(sigKind), list.slice(0, 3))) toast('This browser would not keep the signature, so it is used this time only.');
  }
  $('dSig').hidden = true;
  if (S.tool !== 'select') setTool('select');
  placeImage(url, c.width, c.height, sigKind);
};

/* ---------- sign menu and approve / reject stamps ---------- */
const menu = $('signMenu');
function openSignMenu(btn) {
  const r = btn.getBoundingClientRect();
  menu.hidden = false;
  const w = menu.offsetWidth;
  menu.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + 'px';
  menu.style.top = r.bottom + 4 + 'px';
  menu.querySelector('button').focus();
}
menu.addEventListener('click', e => {
  const b = e.target.closest('[data-m]'); if (!b) return;
  menu.hidden = true;
  if (b.dataset.m === 'sig') openSig('sig'); else openStamp(b.dataset.m);
});
document.addEventListener('pointerdown', e => { if (!menu.hidden && !e.target.closest('#signMenu') && !e.target.closest('[data-tool=sign]')) menu.hidden = true; }, true);
menu.addEventListener('keydown', e => {
  const items = [...menu.querySelectorAll('button')], i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  if (e.key === 'Escape') menu.hidden = true;
});

// The stamp is drawn in a 432 x 318 box, the same layout as a common approval stamp.
const SW = 432, SH = 318.06, RED = '#c8102e', STAMP_KEY = 'pdfsign.v1.stamp';
let stampKind = 'approve', stampImg = null;
const stampSaved = () => store.get(STAMP_KEY) || {};
const ACK_DEFAULT = 'By signing, I acknowledge this invoice is accurate and reflective of the services and materials received.';
function wrapLines(ctx, text, maxW, maxLines) {
  const out = [];
  for (const para of String(text || '').split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const t = line ? line + ' ' + word : word;
      if (ctx.measureText(t).width > maxW && line) { out.push(line); line = word; } else line = t;
    }
    out.push(line);
  }
  if (out.length > maxLines) { out.length = maxLines; out[maxLines - 1] = out[maxLines - 1].replace(/\s*\S*$/, '') + '…'; }
  return out;
}
function fitFont(ctx, text, font, size, maxW) {
  ctx.font = `${font.replace('$', size)}`;
  const w = ctx.measureText(text).width;
  if (w <= maxW) return size;
  const n = size * maxW / w; ctx.font = font.replace('$', n); return n;
}
async function stampData() {
  const v = id => $(id).value.trim();
  const d = { kind: stampKind, co: v('stCo'), who: v('stWho'), po: v('stPo'), date: $('stDate').value, b: [0, 1, 2].map(i => $('stB' + i).checked), note: $('stNote').value.trim(), sigHow: $('stSigHow').value, sig: v('stSig'), ack: $('stAck').value.trim(), imgFields: $('stImpF').checked };
  if (d.sigHow === 'saved') { const u = (store.get(sigKey('sig')) || [])[0]; d.sigImg = u ? await loadImg(u) : null; }
  return d;
}
const fmtDate = iso => { if (!iso) return ''; const [y, m, dd] = iso.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); };
function drawStamp(ctx, d, k) {
  const H = 'Helvetica, Arial, sans-serif';
  ctx.save(); ctx.scale(k, k); ctx.clearRect(0, 0, SW, SH);
  const rr = (x, y, w, h, r) => { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); };
  ctx.fillStyle = '#fff'; rr(4, 4, SW - 8, SH - 8, 14); ctx.fill();
  const reject = d.kind === 'reject';
  if (!reject && stampImg) ctx.drawImage(stampImg, 0, 0, SW, SH);
  else {
    ctx.strokeStyle = RED; ctx.fillStyle = RED;
    ctx.lineWidth = 4.4; rr(6, 6, SW - 12, SH - 12, 14); ctx.stroke();
    ctx.lineWidth = 1.3; rr(13.5, 13.5, SW - 27, SH - 27, 7); ctx.stroke();
    ctx.textBaseline = 'alphabetic';
    fitFont(ctx, reject ? 'REJECTED' : 'APPROVED', `800 $px ${H}`, 34, 200); ctx.fillText(reject ? 'REJECTED' : 'APPROVED', 30.5, 56.8);
    if (d.co) { fitFont(ctx, d.co, `400 $px ${H}`, 13.5, 180); ctx.textAlign = 'right'; ctx.fillText(d.co, 401.5, 46.5); ctx.textAlign = 'left'; }
    const rule = (y, w) => { ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(30, y); ctx.lineTo(401.5, y); ctx.stroke(); };
    const lineAt = y => { ctx.lineWidth = 0.9; ctx.beginPath(); ctx.moveTo(146.7, y); ctx.lineTo(401.5, y); ctx.stroke(); };
    rule(68.8, 1.3);
    ctx.font = `700 13.6px ${H}`;
    if (!reject) {
      [['Approver Name:', 99], ['Company PO #:', 128.9], ['Date Approved:', 158.7]].forEach(([t, y]) => { ctx.fillText(t, 30, y); lineAt(y + 2.8); });
      rule(175.2, 0.6);
      ctx.lineWidth = 1.1;
      [[30.3, 186], [195, 186], [30.3, 213]].forEach(([x, y]) => ctx.strokeRect(x, y, 13.4, 13.4));
      ctx.font = `700 13.8px ${H}`;
      ctx.fillText('Billable', 51.5, 198.2); ctx.fillText('Non-Billable', 216.2, 198.2); ctx.fillText('Overhead (SG&A)', 51.5, 225.2);
      rule(236.6, 0.6);
      ctx.font = `700 13.6px ${H}`; ctx.fillText('Signature:', 30, 263.8); lineAt(266.6);
      if (d.ack) { ctx.font = `italic 400 8.6px ${H}`; ctx.textAlign = 'center'; wrapLines(ctx, d.ack, 300, 2).forEach((l, i) => ctx.fillText(l, 216, 288 + i * 11)); ctx.textAlign = 'left'; }
    } else {
      [['Rejected By:', 99], ['Date Rejected:', 128.9], ['Reason:', 158.7]].forEach(([t, y]) => { ctx.fillText(t, 30, y); lineAt(y + 2.8); });
      [181.5, 204.3, 227.1].forEach(y => { ctx.lineWidth = 0.9; ctx.beginPath(); ctx.moveTo(30, y); ctx.lineTo(401.5, y); ctx.stroke(); });
      rule(240.5, 0.6);
      ctx.fillText('Signature:', 30, 263.8); lineAt(266.6);
      if (d.ack) { ctx.font = `italic 400 8.6px ${H}`; ctx.textAlign = 'center'; wrapLines(ctx, d.ack, 300, 2).forEach((l, i) => ctx.fillText(l, 216, 288 + i * 11)); ctx.textAlign = 'left'; }
    }
  }
  if (!reject && stampImg && !d.imgFields) { ctx.restore(); return; }
  // what was filled in, in black
  ctx.fillStyle = '#111'; ctx.strokeStyle = '#111';
  const put = (t, y) => { if (!t) return; fitFont(ctx, t, `400 $px ${H}`, 10.5, 248); ctx.fillText(t, 151, y); };
  put(d.who, 96); put(reject ? fmtDate(d.date) : d.po, 125.9); if (!reject) put(fmtDate(d.date), 155.7);
  if (!reject) {
    ctx.lineWidth = 1.3; ctx.lineCap = 'round';
    [[30.3, 186], [195, 186], [30.3, 213]].forEach(([x, y], i) => { if (!d.b[i]) return; ctx.beginPath(); ctx.moveTo(x + 2.4, y + 2.4); ctx.lineTo(x + 11, y + 11); ctx.moveTo(x + 11, y + 2.4); ctx.lineTo(x + 2.4, y + 11); ctx.stroke(); });
  } else if (d.note) {
    ctx.font = `400 10.5px ${H}`;
    const first = wrapLines(ctx, d.note, 248, 1)[0] || '';
    const all = wrapLines(ctx, d.note, 248, 99);
    ctx.fillText(all[0] || '', 151, 155.7);
    const rest = all.slice(1).join(' ');
    if (rest) wrapLines(ctx, rest, 368, 3).forEach((l, i) => ctx.fillText(l, 31, 178.5 + i * 22.8));
    void first;
  }
  if (d.sigHow === 'saved' && d.sigImg) {
    const im = d.sigImg, h = 30, w = Math.min(245, h * im.width / im.height), hh = w * im.height / im.width;
    ctx.drawImage(im, 152, 264 - hh, w, hh);
  } else if (d.sig) { fitFont(ctx, d.sig, `600 $px "Dancing Script", cursive`, 19, 245); ctx.fillText(d.sig, 152, 259.5); }
  ctx.restore();
}
async function redrawStampPrev() {
  const d = await stampData(); const c = $('stampPrev'); drawStamp(c.getContext('2d'), d, c.width / SW);
}
function openStamp(kind) {
  stampKind = kind;
  const sv = stampSaved(), rej = kind === 'reject';
  $('stTitle').textContent = rej ? 'Rejected stamp' : 'Approval stamp';
  $('stWhoL').textContent = rej ? 'Rejected by' : 'Approver name';
  $('stDateL').textContent = rej ? 'Date rejected' : 'Date approved';
  $('stPoW').hidden = rej; $('stChecks').hidden = rej; $('stNoteW').hidden = !rej; $('stNoteCW').hidden = !rej; $('stImpW').hidden = rej;
  $('stCo').value = sv.co || ''; $('stWho').value = sv.who || ''; $('stSig').value = sv.sig || sv.who || '';
  $('stAck').value = rej ? (sv.ackR ?? '') : (sv.ack ?? ACK_DEFAULT);
  $('stDate').value = todayStr('iso'); if (!rej) { $('stPo').value = ''; [0, 1, 2].forEach(i => $('stB' + i).checked = false); } else $('stNote').value = '';
  const hasSig = !!(store.get(sigKey('sig')) || [])[0];
  $('stSigHow').querySelector('[value=saved]').disabled = !hasSig;
  $('stSigHow').value = hasSig && sv.sigHow === 'saved' ? 'saved' : 'type';
  $('stSigTW').hidden = $('stSigHow').value === 'saved';
  stampImg = null; $('stImpClr').hidden = true; $('stImpInfo').hidden = false; $('stImpFW').hidden = true; $('stImpF').checked = sv.imgFields !== false;
  if (!rej && sv.img) loadImg(sv.img).then(im => { stampImg = im; $('stImpClr').hidden = false; $('stImpInfo').hidden = true; $('stImpFW').hidden = false; redrawStampPrev(); }).catch(() => {});
  $('dStamp').hidden = false;
  document.fonts.load('600 20px "Dancing Script"').catch(() => {}).then(redrawStampPrev);
  redrawStampPrev();
  setTimeout(() => (rej ? $('stNote') : ($('stWho').value ? $('stPo') : $('stWho'))).focus(), 60);
}
$('dStamp').addEventListener('input', () => { redrawStampPrev(); });
$('dStamp').addEventListener('change', e => { if (e.target.id === 'stSigHow') $('stSigTW').hidden = e.target.value === 'saved'; redrawStampPrev(); });
$('stCancel').onclick = () => { $('dStamp').hidden = true; };
$('dStamp').addEventListener('click', e => { if (e.target === $('dStamp')) $('dStamp').hidden = true; });
$('stReset').onclick = () => { ['stWho', 'stPo', 'stSig', 'stNote'].forEach(id => $(id).value = ''); [0, 1, 2].forEach(i => $('stB' + i).checked = false); $('stDate').value = todayStr('iso'); redrawStampPrev(); };
$('stImp').onclick = () => $('fStampImg').click();
$('fStampImg').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const im = await loadImg(await readUrl(f));
    const c = document.createElement('canvas'), k = Math.min(1, 1800 / im.width); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
    const url = c.toDataURL('image/png'); stampImg = await loadImg(url);
    const sv = stampSaved(); sv.img = url; if (!store.set(STAMP_KEY, sv)) toast('This browser would not keep the picture, so it is used this time only.');
    $('stImpClr').hidden = false; $('stImpInfo').hidden = true; $('stImpFW').hidden = false;
    if (Math.abs(im.height / im.width - SH / SW) > 0.08) toast('That picture is a different shape from the stamp, so it is stretched to fit. Check the preview.', 5000);
    redrawStampPrev();
  } catch (err) { toast('That picture could not be read.'); }
};
$('stImpClr').onclick = () => { stampImg = null; const sv = stampSaved(); delete sv.img; store.set(STAMP_KEY, sv); $('stImpClr').hidden = true; $('stImpInfo').hidden = false; $('stImpFW').hidden = true; redrawStampPrev(); toast('Your stamp picture is removed from this device.'); };
$('stOk').onclick = async () => {
  const d = await stampData();
  const plainPic = d.kind !== 'reject' && stampImg && !d.imgFields;
  if (!plainPic && d.sigHow !== 'saved' && !d.sig) { toast('Type a name to sign the stamp with, or pick your saved signature.'); $('stSig').focus(); return; }
  const sv = stampSaved(); Object.assign(sv, { co: d.co, who: d.who, sig: d.sig, sigHow: d.sigHow, imgFields: d.imgFields }); if (d.kind === 'reject') sv.ackR = d.ack; else sv.ack = d.ack; store.set(STAMP_KEY, sv);
  if (plainPic) { $('dStamp').hidden = true; if (S.tool !== 'select') setTool('select'); placeImage(stampImg.src, stampImg.width, stampImg.height, 'stamp'); return; }
  const c = document.createElement('canvas'), k = 4; c.width = SW * k; c.height = Math.round(SH * k);
  drawStamp(c.getContext('2d'), d, k);
  const url = c.toDataURL('image/png');
  $('dStamp').hidden = true;
  if (S.tool !== 'select') setTool('select');
  const pg = curPage();
  placeImage(url, c.width, c.height, 'stamp');
  if (d.kind === 'reject' && d.note && $('stNoteC').checked) {
    const it = selItem();
    if (it) itemsOf(pg.id).push({ id: nid(), t: 'note', x: Math.max(0, it.x - 22), y: it.y, text: 'Rejected: ' + d.note }), renderItems(pg.id), select({ pg: pg.id, id: it.id });
  }
  const miss = d.kind === 'reject' ? [['who', 'name'], ['date', 'date'], ['note', 'reason']] : [['who', 'approver'], ['po', 'PO number'], ['date', 'date']];
  const blank = miss.filter(([key]) => !d[key]).map(m => m[1]);
  if (d.kind !== 'reject' && !d.b.some(Boolean)) blank.push('billable type');
  if (blank.length && !plainPic) toast('Stamp placed. Left blank: ' + blank.join(', ') + '.', 5000);
};

/* ---------- page thumbnails and page tools ---------- */
let thumbJob = 0;
function buildThumbs() {
  const box = $('thumbs'); const job = ++thumbJob;
  box.innerHTML = S.pages.map((pg, i) => `<div class="th" data-i="${i}"><canvas width="10" height="10"></canvas>
    <div class="n"><label><input type="checkbox" data-tick="${pg.id}" ${S.tick.has(pg.id) ? 'checked' : ''} aria-label="Tick page ${i + 1}"> ${i + 1}</label></div>
    <div class="acts"><button class="tb" data-act="rl" title="Rotate left">${svg('<path d="M3 4v6h6"/><path d="M4 10a8 8 0 1 1 2 6"/>')}</button>
    <button class="tb" data-act="rr" title="Rotate right">${svg('<path d="M21 4v6h-6"/><path d="M20 10a8 8 0 1 0-2 6"/>')}</button>
    <button class="tb" data-act="up" title="Move up" ${i ? '' : 'disabled'}>${svg('<path d="m6 15 6-6 6 6"/>')}</button>
    <button class="tb" data-act="dn" title="Move down" ${i < S.pages.length - 1 ? '' : 'disabled'}>${svg('<path d="m6 9 6 6 6-6"/>')}</button>
    <button class="tb" data-act="del" title="Delete page">${svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>')}</button></div></div>`).join('');
  markThumb();
  const cvs = box.querySelectorAll('canvas');
  (async () => {
    for (let i = 0; i < S.pages.length; i++) {
      if (job !== thumbJob || $('side').hidden) return;
      const pg = S.pages[i]; const cv = cvs[i]; const [dw, dh] = dims(pg); const k = 300 / Math.max(dw, dh);
      if (pg.blank) { cv.width = dw * k; cv.height = dh * k; const c = cv.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, cv.width, cv.height); continue; }
      try {
        const page = await docOf(pg).pdf.getPage(pg.index + 1);
        const vp = page.getViewport({ scale: k, rotation: rotOf(pg) });
        cv.width = vp.width; cv.height = vp.height;
        await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      } catch (e) {}
    }
  })();
}
function markThumb() { $('thumbs').querySelectorAll('.th').forEach((t, i) => t.classList.toggle('cur', i === S.cur)); }
$('thumbs').addEventListener('click', e => {
  const th = e.target.closest('.th'); if (!th) return; const i = +th.dataset.i;
  const act = e.target.closest('[data-act]');
  if (e.target.closest('[data-tick]')) return;
  if (!act) { const d = viewer.querySelectorAll('.pg')[i]; if (d) d.scrollIntoView({ block: 'start' }); if (innerWidth < 700) togglePages(false); return; }
  const a = act.dataset.act, pg = S.pages[i];
  if (a === 'del' && S.pages.length === 1) { toast('A PDF needs at least one page.'); return; }
  pushUndo();
  if (a === 'rl' || a === 'rr') { const [dw, dh] = dims(pg); (S.items[pg.id] || []).forEach(it => turnItem(it, a === 'rr', dw, dh)); pg.rot = C.norm((pg.rot || 0) + (a === 'rr' ? 90 : -90)); }
  if (a === 'up') [S.pages[i - 1], S.pages[i]] = [S.pages[i], S.pages[i - 1]];
  if (a === 'dn') [S.pages[i + 1], S.pages[i]] = [S.pages[i], S.pages[i + 1]];
  if (a === 'del') { S.pages.splice(i, 1); S.tick.delete(pg.id); toast(`Page ${i + 1} deleted. Undo brings it back.`); }
  if ((a === 'rl' || a === 'rr') && (S.items[pg.id] || []).some(i => i.t === 'text' || i.t === 'img')) toast('Rotated. Text and signatures stay upright, so check where they sit.', 4500);
  S.sel = null; buildViewer(); buildThumbs(); renderProps(); dirty();
});
$('thumbs').addEventListener('change', e => { const t = e.target.closest('[data-tick]'); if (!t) return; t.checked ? S.tick.add(t.dataset.tick) : S.tick.delete(t.dataset.tick); });
function togglePages(on) {
  const side = $('side'); on = on == null ? side.hidden : on; side.hidden = !on; $('bPages').setAttribute('aria-pressed', on);
  if (on) buildThumbs();
  if (S.fit && innerWidth >= 700) setTimeout(() => { S.zoom = fitZoom(); buildViewer(); }, 0);
}
$('bPages').onclick = () => togglePages();
$('bSelAll').onclick = () => { const all = S.tick.size === S.pages.length; S.tick = new Set(all ? [] : S.pages.map(p => p.id)); buildThumbs(); };
$('bDelSel').onclick = () => {
  if (!S.tick.size) { toast('Tick the pages to delete first.'); return; }
  if (S.tick.size >= S.pages.length) { toast('A PDF needs at least one page.'); return; }
  pushUndo(); const n = S.tick.size; S.pages = S.pages.filter(p => !S.tick.has(p.id)); S.tick.clear();
  buildViewer(); buildThumbs(); dirty(); toast(`${n} page${n > 1 ? 's' : ''} deleted. Undo brings them back.`);
};
$('bBlank').onclick = () => {
  const cur = curPage(); const [dw, dh] = cur ? dims(cur) : [612, 792];
  pushUndo(); S.pages.splice(S.cur + 1, 0, { id: nid(), blank: true, src: -1, index: 0, rot: 0, pw: dw, ph: dh, ox: 0, oy: 0, orot: 0 });
  buildViewer(); buildThumbs(); dirty(); toast(`Blank page added after page ${S.cur + 1}.`);
};
$('bAddPdf').onclick = () => $('fMerge').click();
$('fMerge').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) mergeFiles(fs); };

/* ---------- find ---------- */
let hits = [], hitI = -1;
$('bFind').onclick = () => { const s = $('search'); s.hidden = !s.hidden; $('bFind').setAttribute('aria-pressed', !s.hidden); if (!s.hidden) $('q').focus(); else { hits = []; showHits(); } };
async function runFind() {
  const q = $('q').value.trim().toLowerCase(); hits = []; hitI = -1;
  if (!q) { $('qInfo').textContent = ''; showHits(); return; }
  $('qInfo').textContent = 'Searching…';
  for (const pg of S.pages) {
    for (const tx of await getText(pg)) {
      const s = tx.str.toLowerCase(); let k = s.indexOf(q);
      while (k >= 0) {
        const f0 = k / s.length, f1 = (k + q.length) / s.length;
        hits.push({ pg: pg.id, r: tx.flat ? [tx.x + tx.w * f0, tx.y, tx.w * (f1 - f0), tx.h] : [tx.x, tx.y, tx.w, tx.h] });
        k = s.indexOf(q, k + 1);
      }
    }
  }
  $('qInfo').textContent = hits.length ? `${hits.length} found` : 'Not found';
  if (hits.length) goHit(0); else showHits();
}
function goHit(i) {
  if (!hits.length) return; hitI = (i + hits.length) % hits.length;
  $('qInfo').textContent = `${hitI + 1} of ${hits.length}`;
  showHits();
  const h = hits[hitI], d = pageDiv(h.pg);
  if (d) viewer.scrollTo({ top: d.offsetTop + h.r[1] * S.zoom - viewer.clientHeight / 3, left: Math.max(0, d.offsetLeft + h.r[0] * S.zoom - viewer.clientWidth / 2) });
}
function showHits() {
  viewer.querySelectorAll('.hit').forEach(e => e.remove());
  hits.forEach((h, i) => {
    const d = pageDiv(h.pg); if (!d) return; const z = S.zoom, e = document.createElement('div');
    e.className = 'hit' + (i === hitI ? ' cur' : ''); Object.assign(e.style, { left: h.r[0] * z + 'px', top: h.r[1] * z + 'px', width: h.r[2] * z + 'px', height: h.r[3] * z + 'px' });
    d.querySelector('.its').append(e);
  });
}
let findT; $('q').addEventListener('input', () => { clearTimeout(findT); findT = setTimeout(runFind, 350); });
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (hits.length) goHit(hitI + (e.shiftKey ? -1 : 1)); else runFind(); } });
$('qNext').onclick = () => goHit(hitI + 1); $('qPrev').onclick = () => goHit(hitI - 1);

/* ---------- saving ---------- */
let dlP = null;
function getDownloads() {
  if (!inClaude()) return Promise.resolve(null);
  if (!dlP) dlP = Promise.race([window.claude.use('downloads').catch(() => null), new Promise(r => setTimeout(() => r(null), 15000))]);
  return dlP;
}
function fieldItems(doc, pg) {
  const r = rotOf(pg), box = boxOf(pg), out = [];
  for (const f of doc.fields) {
    if (f.page !== pg.index) continue;
    const v = doc.values[f.name]; if (v === doc.init[f.name]) continue;
    const [X, Y, W, H] = f.rect; const c1 = C.fromPdf(X, Y, box, r), c2 = C.fromPdf(X + W, Y + H, box, r);
    const x = Math.min(c1[0], c2[0]), y = Math.min(c1[1], c2[1]), w = Math.abs(c2[0] - c1[0]), h = Math.abs(c2[1] - c1[1]);
    if (f.type === 'check') { if (v) out.push({ t: 'mark', sym: 'check', x, y, w: Math.min(w, h), h: Math.min(w, h), color: '#111111' }); }
    else if (f.type === 'radio') { if (v === f.option) out.push({ t: 'mark', sym: 'x', x, y, w: Math.min(w, h), h: Math.min(w, h), color: '#111111' }); }
    else if (v) { const size = Math.min(11, h * 0.7); out.push({ t: 'rect', x, y, w, h, fill: '#ffffff' }, { t: 'text', x, y: y + (f.multiline ? 0 : (h - size * 1.2) / 2 - 2), text: String(v), size, color: '#111111', font: 'Helvetica' }); }
  }
  return out;
}
async function rasterPage(pg) {
  const [dw, dh] = dims(pg);
  if (pg.blank) return null;
  const page = await docOf(pg).pdf.getPage(pg.index + 1);
  const vp = page.getViewport({ scale: 2, rotation: rotOf(pg) });
  const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: x, viewport: vp }).promise;
  return { url: c.toDataURL('image/jpeg', 0.88), w: dw, h: dh };
}
async function buildPdf(list, forceRaster) {
  const items = {}, pages = [];
  for (const pg of list) {
    const doc = pg.blank ? null : docOf(pg);
    const raster = !pg.blank && (forceRaster || doc.locked);
    const its = (S.items[pg.id] || []).filter(i => i.t !== 'text' || (i.text || '').trim());
    items[pg.id] = raster ? [...fieldItems(doc, pg), ...its] : its;
    if (pg.blank) pages.push({ id: pg.id, blank: { w: pg.pw, h: pg.ph }, rot: pg.rot });
    else if (raster) pages.push({ id: pg.id, raster: await rasterPage(pg) });
    else pages.push({ id: pg.id, src: pg.src, index: pg.index, rot: pg.rot });
  }
  const sources = S.docs.map(d => {
    const values = {}; for (const k in d.values) if (d.values[k] !== d.init[k]) values[k] = d.values[k];
    return { bytes: d.bytes, values };
  });
  return C.exportPdf(PL, { sources, pages, items });
}
async function deliver(bytes, name) {
  const dl = await getDownloads();
  if (dl) {
    try { await dl.save({ filename: name, data: new Blob([bytes], { type: 'application/pdf' }) }); return 'saved'; }
    catch (e) {
      const c = e && e.code;
      if (c === 'declined') return 'declined';
      if (c === 'rate_limited') return 'busy';
      if (c === 'host_unavailable') return 'host';
      if (c === 'too_large') return 'large';
      return 'none';
    }
  }
  if (inClaude() || framed) return 'none';
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return 'saved';
}
$('bSave').onclick = () => {
  document.activeElement && document.activeElement.blur && document.activeElement.blur();
  $('saveName').value = S.name + '-signed.pdf'; $('tickCount').textContent = S.tick.size; $('saveMsg').textContent = '';
  document.querySelector('input[name=saveWhich][value=all]').checked = true;
  $('dSave').hidden = false;
};
$('saveCancel').onclick = () => { $('dSave').hidden = true; };
$('saveOk').onclick = async () => {
  let name = ($('saveName').value || 'document-signed.pdf').trim().replace(/[\\/:*?"<>|]+/g, '-'); if (!/\.pdf$/i.test(name)) name += '.pdf';
  const which = document.querySelector('input[name=saveWhich]:checked').value;
  const list = which === 'ticked' ? S.pages.filter(p => S.tick.has(p.id)) : S.pages;
  if (!list.length) { $('saveMsg').textContent = 'Tick some pages in the Pages panel first.'; return; }
  $('saveOk').disabled = true; $('saveMsg').textContent = 'Building the PDF…';
  let bytes, flat = false;
  try { bytes = await buildPdf(list, false); }
  catch (e) {
    console.warn(e);
    try { bytes = await buildPdf(list, true); flat = true; } catch (e2) { console.error(e2); $('saveMsg').textContent = 'The PDF could not be built. Try again, or remove the last mark you added.'; $('saveOk').disabled = false; return; }
  }
  $('saveMsg').textContent = 'Saving…';
  const r = await deliver(bytes, name);
  $('saveOk').disabled = false;
  const msgs = {
    declined: 'Save was cancelled.', busy: 'Another save is waiting for an answer. Try again in a moment.',
    host: 'This app cannot save files here. Open this page in a web browser or on a computer to save.',
    large: 'The file is too large to save here.',
    none: 'Saving is not available in this view. Open this page in claude.ai in a web browser, or use the offline copy.'
  };
  if (r === 'saved') {
    $('dSave').hidden = true; edited = false;
    toast(`Saved ${name}${flat || S.docs.some(d => d.locked) ? '. This PDF was locked, so its pages were saved as pictures.' : '.'}`, 5000);
  } else $('saveMsg').textContent = msgs[r] || msgs.none;
};

/* ---------- open, drop, keys ---------- */
$('bOpen').onclick = $('bOpen2').onclick = () => $('fOpen').click();
$('fOpen').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('bSample').onclick = async () => { busy(true); try { const b = await C.makeSample(PL); busy(false); openFile({ name: 'sample-field-ticket.pdf' }, b); } catch (e) { busy(false); toast('The sample could not be made.'); } };
$('bResume').onclick = () => resume();
async function resume() {
  const last = await idb.get('last'); if (!last) { toast('Nothing to resume.'); return; }
  busy(true);
  try {
    S.docs = []; for (const d of last.docs) S.docs.push(await loadDoc(d.bytes, d.name));
    S.name = last.name; S.undo = []; S.redo = []; S.tick.clear(); textCache.clear();
    const o = JSON.parse(last.state); S.pages = o.pages; S.items = o.items; o.values.forEach((v, i) => { if (S.docs[i]) S.docs[i].values = v; });
    S.fit = true; edited = true; showDoc(); updUndo();
  } catch (e) { console.error(e); toast('The last file could not be reopened.'); }
  finally { busy(false); }
}
const drop = $('drop');
document.addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); drop.classList.add('over'); } });
document.addEventListener('dragleave', e => { if (!e.relatedTarget) drop.classList.remove('over'); });
document.addEventListener('drop', e => {
  e.preventDefault(); drop.classList.remove('over');
  const fs = [...(e.dataTransfer?.files || [])].filter(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
  if (!fs.length) { if (e.dataTransfer?.files?.length) toast('Only PDF files can be opened.'); return; }
  if (!S.docs.length) { openFile(fs[0]); if (fs.length > 1) setTimeout(() => mergeFiles(fs.slice(1)), 800); }
  else mergeFiles(fs);
});
$('bUndo').onclick = undo; $('bRedo').onclick = redo;
document.addEventListener('keydown', e => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === 'y' && !typing) { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 'f' && S.docs.length) { e.preventDefault(); $('search').hidden = false; $('bFind').setAttribute('aria-pressed', true); $('q').focus(); return; }
  if (mod && e.key.toLowerCase() === 's' && S.docs.length) { e.preventDefault(); $('bSave').click(); return; }
  if (e.key === 'Escape') { $('signMenu').hidden = true; document.querySelectorAll('.dlg').forEach(d => { if (d.id) d.hidden = true; else d.remove(); }); if (!typing) { select(null); setTool('select'); } return; }
  if (typing) return;
  const it = selItem();
  if (it && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); delSel(); return; }
  if (it && e.key.startsWith('Arrow')) {
    e.preventDefault(); const s = e.shiftKey ? 10 : 1;
    pushUndo(); moveIt(it, e.key === 'ArrowLeft' ? -s : e.key === 'ArrowRight' ? s : 0, e.key === 'ArrowUp' ? -s : e.key === 'ArrowDown' ? s : 0);
    redrawItem(S.sel.pg, it); dirty();
  }
});
window.addEventListener('beforeunload', e => { if (edited && S.docs.length) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- start ---------- */
function start(data) {
  if (!L || !PL || !C) {
    $('welcome').querySelector('p').textContent = 'The PDF tools did not load. Check the internet connection and reload, or use the offline copy.';
    return;
  }
  idb.get('last').then(last => {
    if (last && last.docs && last.docs.length) {
      const b = $('bResume'); b.hidden = false; b.textContent = 'Resume ' + (last.name || 'last file');
      if (data && data.resume) resume();
    }
  });
  try { window.claude?.hot?.snapshot?.(() => ({ resume: S.docs.length > 0 })); } catch (e) {}
  setTimeout(getDownloads, 0);
}
window.claude?.hot?.ready ? window.claude.hot.ready(start) : start(window.claude?.hot?.data ?? {});
window.__pdfApp = { S, buildPdf, setTool, placeAt, openFile, addItem };
}
