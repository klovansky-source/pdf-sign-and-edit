/* Core PDF logic: coordinate mapping, form field listing and the export that
   writes every mark into the saved PDF. Runs in the browser and in Node tests. */
(function (root) {
  'use strict';

  // Display space: points, origin top-left of the page as shown (after rotation).
  // box: {ox, oy, W, H} is the page's unrotated crop box. r: 0, 90, 180 or 270.
  function toPdf(x, y, box, r) {
    const { ox, oy, W, H } = box;
    if (r === 90) return [ox + y, oy + x];
    if (r === 180) return [ox + W - x, oy + y];
    if (r === 270) return [ox + W - y, oy + H - x];
    return [ox + x, oy + H - y];
  }
  function fromPdf(X, Y, box, r) {
    const { ox, oy, W, H } = box;
    const u = X - ox, v = Y - oy;
    if (r === 90) return [v, u];
    if (r === 180) return [W - u, v];
    if (r === 270) return [H - v, W - u];
    return [u, H - v];
  }
  const norm = a => ((Math.round(a / 90) * 90) % 360 + 360) % 360;

  function hexRgb(PDFLib, hex) {
    const h = (hex || '#000000').replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
    return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
  }

  function dataUrlBytes(url) {
    const b64 = url.slice(url.indexOf(',') + 1);
    if (typeof atob === 'function') {
      const s = atob(b64); const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return out;
    }
    return Uint8Array.from(Buffer.from(b64, 'base64'));
  }

  // Class names are lost in minified builds, so compare with instanceof.
  function kindOf(PDFLib, f) {
    for (const k of ['PDFTextField', 'PDFCheckBox', 'PDFDropdown', 'PDFRadioGroup', 'PDFOptionList', 'PDFSignature', 'PDFButton'])
      if (PDFLib[k] && f instanceof PDFLib[k]) return k;
    return '';
  }

  // List form fields with where their widgets sit, in unrotated PDF coordinates.
  async function listFields(PDFLib, bytes) {
    const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    let form; try { form = doc.getForm(); } catch (e) { return []; }
    const pages = doc.getPages();
    const refIndex = new Map(pages.map((p, i) => [p.ref.toString(), i]));
    const annotIndex = new Map();
    pages.forEach((p, i) => {
      const annots = p.node.Annots();
      if (!annots) return;
      for (let k = 0; k < annots.size(); k++) {
        const a = annots.get(k);
        if (a && a.toString) annotIndex.set(a.toString(), i);
      }
    });
    const out = [];
    let fields = [];
    try { fields = form.getFields(); } catch (e) { return []; }
    for (const f of fields) {
      const kind = kindOf(PDFLib, f);
      let type = null, value = null, options = null;
      try {
        if (kind === 'PDFTextField') { type = 'text'; value = f.getText() || ''; }
        else if (kind === 'PDFCheckBox') { type = 'check'; value = f.isChecked(); }
        else if (kind === 'PDFDropdown') { type = 'select'; options = f.getOptions(); value = (f.getSelected() || [])[0] || ''; }
        else if (kind === 'PDFRadioGroup') { type = 'radio'; options = f.getOptions(); value = f.getSelected() || ''; }
        else if (kind === 'PDFOptionList') { type = 'select'; options = f.getOptions(); value = (f.getSelected() || [])[0] || ''; }
      } catch (e) { type = null; }
      if (!type) continue;
      let readOnly = false; try { readOnly = f.isReadOnly(); } catch (e) {}
      let multiline = false; try { multiline = type === 'text' && f.isMultiline(); } catch (e) {}
      const widgets = f.acroField.getWidgets();
      widgets.forEach((w, wi) => {
        let pi = -1;
        const P = w.P && w.P();
        if (P && refIndex.has(P.toString())) pi = refIndex.get(P.toString());
        if (pi < 0) {
          const ref = doc.context.getObjectRef(w.dict);
          if (ref && annotIndex.has(ref.toString())) pi = annotIndex.get(ref.toString());
        }
        if (pi < 0) pi = 0;
        const rc = w.getRectangle();
        out.push({
          name: f.getName(), type, value, options, readOnly, multiline, page: pi,
          rect: [rc.x, rc.y, rc.width, rc.height],
          option: type === 'radio' && options ? options[wi] : null
        });
      });
    }
    return out;
  }

  function fillForm(PDFLib, doc, values) {
    let form; try { form = doc.getForm(); } catch (e) { return; }
    let fields = []; try { fields = form.getFields(); } catch (e) { return; }
    if (!fields.length) return;
    for (const [name, val] of Object.entries(values || {})) {
      let f; try { f = form.getField(name); } catch (e) { continue; }
      const kind = kindOf(PDFLib, f);
      try {
        if (kind === 'PDFTextField') f.setText(String(val));
        else if (kind === 'PDFCheckBox') val ? f.check() : f.uncheck();
        else if (kind === 'PDFDropdown' || kind === 'PDFOptionList') { if (val) f.select(val); }
        else if (kind === 'PDFRadioGroup') { if (val) f.select(val); }
      } catch (e) { /* skip a field that will not take the value */ }
    }
    try { form.flatten({ updateFieldAppearances: true }); }
    catch (e) { try { form.updateFieldAppearances(); } catch (e2) {} }
  }

  const FONT = {
    Helvetica: ['Helvetica', 'HelveticaBold'],
    Times: ['TimesRoman', 'TimesRomanBold'],
    Courier: ['Courier', 'CourierBold']
  };

  // pages: [{src, index, rot, blank:{w,h}, raster:{url,w,h}}], items: {pageKey: [...]}
  async function exportPdf(PDFLib, opts) {
    const { sources, pages, items, keyOf } = opts;
    const { PDFDocument, degrees, StandardFonts, LineCapStyle, BlendMode } = PDFLib;
    const out = await PDFDocument.create();
    const loaded = new Map();
    const getSrc = async i => {
      if (!loaded.has(i)) {
        const s = sources[i];
        const d = await PDFDocument.load(s.bytes, { ignoreEncryption: false, updateMetadata: false });
        fillForm(PDFLib, d, s.values);
        loaded.set(i, d);
      }
      return loaded.get(i);
    };
    const fonts = {};
    const font = async name => fonts[name] || (fonts[name] = await out.embedFont(StandardFonts[name]));
    const imgs = new Map();
    const img = async url => {
      if (!imgs.has(url)) {
        const b = dataUrlBytes(url);
        imgs.set(url, /^data:image\/jpe?g/.test(url) ? await out.embedJpg(b) : await out.embedPng(b));
      }
      return imgs.get(url);
    };

    for (const pg of pages) {
      let page, box, r;
      if (pg.raster) {
        page = out.addPage([pg.raster.w, pg.raster.h]);
        const im = await img(pg.raster.url);
        page.drawImage(im, { x: 0, y: 0, width: pg.raster.w, height: pg.raster.h });
        box = { ox: 0, oy: 0, W: pg.raster.w, H: pg.raster.h }; r = 0;
      } else if (pg.blank) {
        page = out.addPage([pg.blank.w, pg.blank.h]);
        r = norm(pg.rot || 0); page.setRotation(degrees(r));
        box = { ox: 0, oy: 0, W: pg.blank.w, H: pg.blank.h };
      } else {
        const d = await getSrc(pg.src);
        const [cp] = await out.copyPages(d, [pg.index]);
        page = out.addPage(cp);
        r = norm(page.getRotation().angle + (pg.rot || 0));
        page.setRotation(degrees(r));
        const cb = page.getCropBox();
        box = { ox: cb.x, oy: cb.y, W: cb.width, H: cb.height };
      }
      const P = (x, y) => { const [X, Y] = toPdf(x, y, box, r); return { x: X, y: Y }; };
      const rot = degrees(r);
      const list = (items && items[keyOf ? keyOf(pg) : pg.id]) || [];
      for (const it of list) {
        const color = hexRgb(PDFLib, it.color);
        const op = it.opacity == null ? 1 : it.opacity;
        if (it.t === 'img') {
          const im = await img(it.src);
          const a = P(it.x, it.y + it.h);
          page.drawImage(im, { x: a.x, y: a.y, width: it.w, height: it.h, rotate: rot, opacity: op });
        } else if (it.t === 'rect') {
          const a = P(it.x, it.y + it.h);
          const o = { x: a.x, y: a.y, width: it.w, height: it.h, rotate: rot };
          if (it.fill) { o.color = hexRgb(PDFLib, it.fill); o.opacity = it.fillOpacity == null ? 1 : it.fillOpacity; }
          if (it.stroke) { o.borderColor = hexRgb(PDFLib, it.stroke); o.borderWidth = it.width || 1; o.borderOpacity = op; }
          page.drawRectangle(o);
        } else if (it.t === 'ellipse') {
          const c = P(it.x + it.w / 2, it.y + it.h / 2);
          const o = { x: c.x, y: c.y, xScale: it.w / 2, yScale: it.h / 2, rotate: rot };
          if (it.fill) { o.color = hexRgb(PDFLib, it.fill); o.opacity = it.fillOpacity == null ? 1 : it.fillOpacity; }
          if (it.stroke) { o.borderColor = hexRgb(PDFLib, it.stroke); o.borderWidth = it.width || 1; o.borderOpacity = op; }
          page.drawEllipse(o);
        } else if (it.t === 'line' || it.t === 'pen') {
          const pts = it.t === 'line' ? [[it.x1, it.y1], [it.x2, it.y2]] : it.pts;
          const th = it.width || 2;
          const seg = (p, q) => page.drawLine({ start: P(p[0], p[1]), end: P(q[0], q[1]), thickness: th, color, opacity: op, lineCap: LineCapStyle.Round });
          for (let i = 1; i < pts.length; i++) seg(pts[i - 1], pts[i]);
          if (pts.length === 1) seg(pts[0], [pts[0][0] + 0.01, pts[0][1]]);
          if (it.t === 'line' && it.arrow) {
            const ang = Math.atan2(it.y2 - it.y1, it.x2 - it.x1), L = Math.max(8, th * 4);
            for (const s of [-0.45, 0.45]) seg([it.x2, it.y2], [it.x2 - L * Math.cos(ang + s), it.y2 - L * Math.sin(ang + s)]);
          }
        } else if (it.t === 'hl') {
          for (const q of it.rects) {
            if (it.mode === 'hl') {
              const a = P(q[0], q[1] + q[3]);
              page.drawRectangle({ x: a.x, y: a.y, width: q[2], height: q[3], rotate: rot, color, opacity: 0.4, blendMode: BlendMode.Multiply });
            } else {
              const yy = it.mode === 'ul' ? q[1] + q[3] - Math.max(1, q[3] * 0.06) : q[1] + q[3] * 0.55;
              page.drawLine({ start: P(q[0], yy), end: P(q[0] + q[2], yy), thickness: Math.max(1, q[3] * 0.08), color });
            }
          }
        } else if (it.t === 'mark') {
          const th = Math.max(1.2, it.w * 0.12);
          const seg = (a, b) => page.drawLine({ start: P(it.x + a[0] * it.w, it.y + a[1] * it.h), end: P(it.x + b[0] * it.w, it.y + b[1] * it.h), thickness: th, color, lineCap: LineCapStyle.Round });
          if (it.sym === 'check') { seg([0.12, 0.55], [0.4, 0.84]); seg([0.4, 0.84], [0.9, 0.16]); }
          else if (it.sym === 'x') { seg([0.15, 0.15], [0.85, 0.85]); seg([0.85, 0.15], [0.15, 0.85]); }
          else { const c = P(it.x + it.w / 2, it.y + it.h / 2); page.drawEllipse({ x: c.x, y: c.y, xScale: it.w * 0.32, yScale: it.h * 0.32, color }); }
        } else if (it.t === 'text') {
          const fam = FONT[it.font] || FONT.Helvetica;
          const f = await font(fam[it.bold ? 1 : 0]);
          const size = it.size || 12;
          const clean = s => Array.from(s).map(ch => { try { f.encodeText(ch); return ch; } catch (e) { return '?'; } }).join('');
          const lines = String(it.text || '').split('\n');
          lines.forEach((ln, i) => {
            if (!ln) return;
            const a = P(it.x + 2, it.y + 2 + size * 0.95 + i * size * 1.2);
            page.drawText(clean(ln), { x: a.x, y: a.y, size, font: f, color, rotate: rot });
          });
        } else if (it.t === 'note') {
          const a = P(it.x, it.y);
          const ctx = out.context;
          const annot = ctx.obj({
            Type: 'Annot', Subtype: 'Text', Name: 'Comment', F: 4, Open: false,
            Rect: [a.x, a.y - 18, a.x + 18, a.y],
            C: [1, 0.82, 0.2],
            Contents: PDFLib.PDFHexString.fromText(it.text || ''),
            T: PDFLib.PDFHexString.fromText(it.author || 'Note'),
            M: PDFLib.PDFString.fromDate(new Date())
          });
          const ap = ctx.stream('1 0.82 0.25 rg 0.55 0.4 0 RG 0.8 w 1 4 16 13 re B 0.55 0.4 0 rg 1 4 m 1 0 l 5 4 l f 0.35 0.25 0 RG 1 w 4 13 m 14 13 l S 4 10 m 14 10 l S 4 7 m 11 7 l S',
            { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 18, 18] });
          annot.set(PDFLib.PDFName.of('AP'), ctx.obj({ N: ctx.register(ap) }));
          const ref = ctx.register(annot);
          const existing = page.node.Annots();
          if (existing) existing.push(ref); else page.node.set(PDFLib.PDFName.of('Annots'), ctx.obj([ref]));
        }
      }
    }
    return out.save();
  }

  // A sample field ticket with a few fillable fields, to try the tools on.
  async function makeSample(PDFLib) {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const d = await PDFDocument.create();
    d.setTitle('Sample field ticket');
    const p = d.addPage([612, 792]);
    const f = await d.embedFont(StandardFonts.Helvetica), b = await d.embedFont(StandardFonts.HelveticaBold);
    const ink = rgb(0.08, 0.14, 0.18), mute = rgb(0.4, 0.45, 0.5), line = rgb(0.7, 0.74, 0.76);
    p.drawRectangle({ x: 0, y: 742, width: 612, height: 50, color: rgb(0.08, 0.14, 0.18) });
    p.drawText('FIELD TICKET', { x: 40, y: 760, size: 20, font: b, color: rgb(1, 1, 1) });
    p.drawText('Sample company, for trying the editor', { x: 330, y: 762, size: 11, font: f, color: rgb(0.8, 0.9, 0.95) });
    const form = d.getForm();
    const label = (t, x, y) => p.drawText(t, { x, y, size: 9, font: b, color: mute });
    const field = (name, x, y, w, h, multi) => {
      const tf = form.createTextField(name);
      if (multi) tf.enableMultiline();
      tf.addToPage(p, { x, y, width: w, height: h, borderWidth: 0.6, borderColor: line, backgroundColor: rgb(1, 1, 1), font: f });
      tf.setFontSize(10);
    };
    label('DATE', 40, 712); field('date', 40, 688, 160, 20);
    label('TICKET NO.', 220, 712); field('ticket', 220, 688, 160, 20);
    label('CUSTOMER', 40, 668); field('customer', 40, 644, 340, 20);
    label('LOCATION / LSD', 40, 624); field('location', 40, 600, 340, 20);
    label('DESCRIPTION OF WORK', 40, 578); field('work', 40, 470, 532, 100, true);
    p.drawText('Labour and equipment', { x: 40, y: 440, size: 13, font: b, color: ink });
    const cols = [40, 300, 380, 460, 572];
    ['Item', 'Hours', 'Rate', 'Amount'].forEach((t, i) => p.drawText(t, { x: cols[i] + 4, y: 420, size: 10, font: b, color: ink }));
    const rows = [['Foreman', '10', '95.00', '950.00'], ['Labourer', '10', '62.00', '620.00'], ['Excavator, 200 class', '8', '185.00', '1,480.00'], ['Pickup truck', '10', '25.00', '250.00']];
    rows.forEach((r, k) => {
      const y = 400 - k * 22;
      p.drawLine({ start: { x: 40, y: y + 14 }, end: { x: 572, y: y + 14 }, thickness: 0.5, color: line });
      r.forEach((t, i) => p.drawText(t, { x: cols[i] + 4, y, size: 10, font: f, color: ink }));
    });
    p.drawLine({ start: { x: 40, y: 326 }, end: { x: 572, y: 326 }, thickness: 0.5, color: line });
    p.drawText('Total', { x: 384, y: 310, size: 11, font: b, color: ink });
    p.drawText('3,300.00', { x: 464, y: 310, size: 11, font: b, color: ink });
    const cb = form.createCheckBox('safety');
    cb.addToPage(p, { x: 40, y: 268, width: 14, height: 14, borderWidth: 0.8, borderColor: ink });
    p.drawText('Safety meeting held and hazard assessment signed', { x: 62, y: 271, size: 10, font: f, color: ink });
    p.drawLine({ start: { x: 40, y: 170 }, end: { x: 280, y: 170 }, thickness: 0.8, color: ink });
    p.drawText('Supervisor signature', { x: 40, y: 156, size: 9, font: f, color: mute });
    p.drawLine({ start: { x: 330, y: 170 }, end: { x: 572, y: 170 }, thickness: 0.8, color: ink });
    p.drawText('Customer approval', { x: 330, y: 156, size: 9, font: f, color: mute });
    p.drawText('Sample document made by the editor. Not a real ticket.', { x: 40, y: 50, size: 8, font: f, color: mute });
    return d.save();
  }

  const api = { toPdf, fromPdf, norm, listFields, exportPdf, dataUrlBytes, makeSample };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PdfCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
