// Экспорт плана БВР на лист А4 (PNG / PDF) — офлайн, без сторонних библиотек.
// Лист рисуется в offscreen-canvas в листовых пикселях (200 DPI), затем
// сохраняется как PNG либо упаковывается в минимальный PDF 1.4 через JPEG.
import { STYLES, getStrPoint } from '../parsers/strParser.js';
import { loadSurvey } from '../surveyStore.js';

// ── Лист А4 (200 DPI) ────────────────────────────────────────────────────────
// Размеры листа в пикселях и в миллиметрах: миллиметры нужны для точного
// пересчёта масштаба 1:M (pxPerMm = ширина листа в px / ширина в мм).
const SHEETS = {
  portrait: { w: 1654, h: 2339, mmW: 210, mmH: 297 },
  landscape: { w: 2339, h: 1654, mmW: 297, mmH: 210 },
};

// Поля чертёжной рамки по ГОСТ 2.301: слева 20 мм (под подшивку листа),
// сверху, справа и снизу — по 5 мм. Перевод в пиксели — через pxPerMm листа.
const MARGIN_MM = { left: 20, top: 5, right: 5, bottom: 5 };

// Толщина линии чертёжной рамки, мм (ГОСТ 2.303: толстая основная ~0.6–0.7).
const FRAME_LINE_MM = 0.65;

// Нижний блок листа: полоса «Условные обозначения» и основная надпись (штамп).
const LEGEND_H_MM = 9;   // высота полосы условных обозначений
const STAMP_H_MM = 19;   // высота основной надписи (штампа)

// Фиксированное увеличение логического рендера: шрифты и линии чётче на печати.
const K = 2.2;

/**
 * Пикселей на метр при масштабе 1:scaleDenom.
 * pxPerMm = ширина листа в px / ширина листа в мм;
 * pxPerMeter = (1000 / M) * pxPerMm — единый масштаб по X и Y.
 */
function pxPerMeterFor(sheet, scaleDenom) {
  const denom = Math.max(1, Number(scaleDenom) || 500);
  const pxPerMm = sheet.w / sheet.mmW;
  return (1000 / denom) * pxPerMm;
}

/** Камера точного масштаба: центр (cx, cy) в метрах, s — логических px на метр. */
function scaleCamera(cx, cy, pxPerMeter) {
  return { cx, cy, s: pxPerMeter / K };
}

/**
 * Геометрия листа в листовых пикселях: рамка по ГОСТ, нижний блок
 * (условные обозначения + штамп) и область чертежа над ним.
 * Область чертежа (drawRect) ограничена строго сверху от нижнего блока —
 * линии и подписи скважин никогда не заходят на легенду и штамп.
 *
 * opts.legendHmm — высота полосы условных обозначений в мм (по умолчанию
 * LEGEND_H_MM); лист разреза передаёт увеличенную высоту под сетку 2×2.
 */
export function gostSheetLayout(sheet, opts = {}) {
  const pxPerMm = sheet.w / sheet.mmW;
  const frameLeft = MARGIN_MM.left * pxPerMm;
  const frameTop = MARGIN_MM.top * pxPerMm;
  const frameRight = sheet.w - MARGIN_MM.right * pxPerMm;
  const frameBottom = sheet.h - MARGIN_MM.bottom * pxPerMm;

  const stampH = STAMP_H_MM * pxPerMm;
  const legendH = (opts.legendHmm || LEGEND_H_MM) * pxPerMm;
  const stampTop = frameBottom - stampH;
  const legendTop = stampTop - legendH;

  const drawRect = {
    x: frameLeft,
    y: frameTop,
    w: frameRight - frameLeft,
    h: Math.max(10, legendTop - frameTop),
  };
  return {
    pxPerMm, frameLeft, frameTop, frameRight, frameBottom,
    stampTop, stampH, legendTop, legendH, drawRect,
  };
}

const BLACK = '#000000';
const WHITE = '#ffffff';
const RED = '#d32f2f';
const BLUE = '#1976d2';
const AUTHOR_KEY = 'section_export_author';

// Стили TXT-точек — те же, что в render2d.js.
const TXT_STYLE = { kind: 'points', color: '#d02020', size: 3 };
const TXT_LINE_STYLE = { kind: 'line', color: '#d02020', width: 2 };

// Ссылки на глобальный state и 2D-рендер, задаются в createPlanExport.
let appState = null;
let appR2 = null;

/** Число из поля .str. Пустые и «завал»/«не отбур» → null. */
function num(v) {
  if (v == null || v === '') return null;
  const n = +String(v).replace(',', '.');
  return Number.isFinite(n) ? n : null;
}

/**
 * Цвет для печати на белом листе: светлые линии тёмной темы → чёрный.
 * Тёмные цвета (контуры .str, TXT) остаются как есть.
 */
function printColor(c) {
  if (!c) return BLACK;
  const hex = c.startsWith('#') ? c : '#' + c;
  if (hex.length !== 7) return BLACK;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return BLACK;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.6 ? BLACK : hex;
}

// ── Слои ─────────────────────────────────────────────────────────────────────

function visibleDataLayers() {
  return (appState.layers || []).filter(L => (L.kind === 'str' || L.kind === 'txt') && L.visible);
}

/** Название блока — имя слоя без расширения файла (vi-976-90.str → vi-976-90). */
function blockNameFromLayer(L) {
  if (!L || !L.name) return '';
  return String(L.name).replace(/\.[^.]+$/, '').trim();
}

/**
 * Название блока для заголовка листа: имя видимого слоя, в котором найдены
 * скважины контурного ряда (точки со стволом `drill`). Пустая строка — если
 * скважин нет или имя слоя пустое (тогда подпись не выводится).
 */
function findBlockName() {
  for (const L of visibleDataLayers()) {
    if (L.flat) {
      for (const pi of L.drills.keys()) {
        if (!isStreamHidden({ id: L.ptIds[pi] }, L)) return blockNameFromLayer(L);
      }
      continue;
    }
    for (const gr of L.groups) {
      if (isStreamHidden(gr, L)) continue;
      for (const i of gr.idx) {
        const p = L.pts[i];
        if (p && p.drill) return blockNameFromLayer(L);
      }
    }
  }
  return '';
}

function visiblePdfLayers() {
  return (appState.layers || []).filter(L => L.kind === 'pdf' && L.visible && L.affine && L.canvas);
}

/** Скрыт ли стринг g в слое L? На заблокированных слоях — никогда. */
function isStreamHidden(g, L) {
  if (L.locked) return false;
  const hidden = appState.hiddenStreams;
  if (!hidden || !hidden.size) return false;
  return hidden.has(String(g.id));
}

/** Стиль группы — как в render2d.js, но без адаптации под тёмную тему. */
function styleFor(g) {
  let st = STYLES[g.id];
  if (!st) st = g.kind === 'line' ? TXT_LINE_STYLE : TXT_STYLE;
  if (g.kind === 'points' && st.kind === 'line') {
    st = { kind: 'points', color: st.color, size: 1 + (st.width || 1) };
  }
  return st;
}

// ── Данные промера БВР (вкладка «Промер») ────────────────────────────────────

// Кэш промера на один экспорт: localStorage читается один раз на слой.
let surveyCache = new Map();

/** Данные промера слоя: { [stringId]: { [wellKey]: {depth, angle} } }. */
function surveyFor(layerName) {
  if (!layerName) return {};
  if (!surveyCache.has(layerName)) surveyCache.set(layerName, loadSurvey(layerName));
  return surveyCache.get(layerName);
}

/**
 * Ключ скважины в промере — тот же, что в survey.js:
 * `n<номер>` при заполненном D3, иначе `i<индекс>` внутри стринга.
 */
function surveyWellKey(p, idx) {
  const n = p.d ? p.d[2] : null;
  return n != null && n !== '' ? `n${n}` : `i${idx}`;
}

/**
 * Текст факт. глубины для подписи на плане.
 * Число (в т.ч. с запятой) → «8.0»; непустой текст («завал», «не отбур») →
 * выводится как есть; пусто → null (подпись не рисуется).
 */
function factDepthText(raw) {
  const rawStr = raw == null ? '' : String(raw).trim();
  if (rawStr === '') return null;
  const n = +rawStr.replace(',', '.');
  return Number.isFinite(n) ? n.toFixed(1) : rawStr;
}

/**
 * Факт. глубина и факт. угол скважины — строго из модуля БВР (surveyStore).
 * Проектные поля .str (D10 — угол наклона, D23 — факт. глубина) НЕ используются:
 * если маркшейдер не ввёл значение в промере, оно остаётся пустым (null).
 * Глубина возвращается уже готовым текстом: числовые статусы вроде «завал»
 * не должны теряться при приведении к числу.
 */
function factValues(L, g, p, idx) {
  const strings = surveyFor(L.name);
  const vals = (strings[String(g.id)] || {})[surveyWellKey(p, idx)] || {};
  return { depthText: factDepthText(vals.depth), angle: num(vals.angle) };
}

// ── Габарит блока и камера ───────────────────────────────────────────────────

/** Накопитель габарита: add(x, y) расширяет прямоугольник. */
function makeBox() {
  const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  box.add = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < box.minX) box.minX = x;
    if (x > box.maxX) box.maxX = x;
    if (y < box.minY) box.minY = y;
    if (y > box.maxY) box.maxY = y;
  };
  box.valid = () => Number.isFinite(box.minX) && Number.isFinite(box.minY);
  return box;
}

/**
 * Габарит строго по видимым скважинам: устья и забои (траектории стволов).
 * Отбор точек — тот же, что в drawWellLabels: видимые .str/.txt слои,
 * не скрытые стринги, точки со стволом `drill`. Контуры карьера, бровки,
 * .dtm и PDF-подложки в габарит НЕ входят.
 *
 * Отступ: 12% от размера блока, но не меньше 8 м — чтобы даже 1–2 скважины
 * или узкий ряд не обрезались по краям и подписи влезали в кадр.
 */
function collectWellBounds() {
  const box = makeBox();
  let found = false;

  for (const L of visibleDataLayers()) {
    if (L.flat) {
      for (const [pi, drill] of L.drills) {
        if (isStreamHidden({ id: L.ptIds[pi] }, L)) continue;
        found = true;
        box.add(L.coords[pi * 3], L.coords[pi * 3 + 1]);
        if (drill.end) box.add(drill.end.x, drill.end.y);
      }
      continue;
    }
    for (const gr of L.groups) {
      if (isStreamHidden(gr, L)) continue;
      for (const i of gr.idx) {
        const p = L.pts[i];
        if (!p || !p.drill) continue;
        found = true;
        box.add(p.x, p.y);
        if (p.drill.end) box.add(p.drill.end.x, p.drill.end.y);
      }
    }
  }

  if (!found || !box.valid()) return null;

  const pad = Math.max(Math.max(box.maxX - box.minX, box.maxY - box.minY) * 0.12, 8);
  return {
    minX: box.minX - pad, maxX: box.maxX + pad,
    minY: box.minY - pad, maxY: box.maxY + pad,
  };
}

/**
 * Резервный габарит по всем видимым объектам (скважины, контуры, PDF-подложка)
 * с отступом 10% по краям. Используется, только если скважин нет вовсе.
 */
function collectAllBounds() {
  const box = makeBox();

  for (const L of visibleDataLayers()) {
    if (L.flat) {
      for (let g = 0; g < L.groupCount; g++) {
        if (isStreamHidden({ id: L.groupIds[g] }, L)) continue;
        const o = g * 4;
        box.add(L.groupBboxes[o], L.groupBboxes[o + 2]);
        box.add(L.groupBboxes[o + 1], L.groupBboxes[o + 3]);
      }
      continue;
    }
    for (const gr of L.groups) {
      if (isStreamHidden(gr, L)) continue;
      for (const i of gr.idx) {
        const p = L.pts[i];
        if (!p) continue;
        box.add(p.x, p.y);
        if (p.drill && p.drill.end) box.add(p.drill.end.x, p.drill.end.y);
      }
    }
  }

  // Видимая PDF-подложка тоже входит в резервный габарит.
  for (const L of visiblePdfLayers()) {
    const T = L.affine;
    for (const [u, v] of [[0, 0], [L.width, 0], [0, L.height], [L.width, L.height]]) {
      box.add(T.a * u + T.b * v + T.e, T.c * u + T.d * v + T.f);
    }
  }

  if (!box.valid()) return null;

  const padX = (box.maxX - box.minX) * 0.1 || 10;
  const padY = (box.maxY - box.minY) * 0.1 || 10;
  return {
    minX: box.minX - padX, maxX: box.maxX + padX,
    minY: box.minY - padY, maxY: box.maxY + padY,
  };
}

/**
 * Камера по произвольному габариту: вписываем bbox в логическую область 1:1.
 * Север всегда сверху: ось Y мира направлена вверх, поворота нет.
 * Используется только в режиме «вписать габарит» (без точного масштаба).
 */
function cameraForBounds(b, area) {
  if (!b) return null;

  const lw = area.w / K;
  const lh = area.h / K;
  const rangeX = Math.max(1e-6, b.maxX - b.minX);
  const rangeY = Math.max(1e-6, b.maxY - b.minY);
  const s = Math.min(lw / rangeX, lh / rangeY);

  return { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, s };
}

/** Камера «Весь блок»: габарит всех видимых скважин. */
function blockCamera(area) {
  return cameraForBounds(collectWellBounds() || collectAllBounds(), area);
}

// ── Разбивка плана на последовательные листы ─────────────────────────────────

/**
 * Упорядоченный список скважин контурного ряда текущего блока.
 * Порядок — как в .str: слои → стринги → точки. Дубликаты (одна и та же
 * точка в разных группах) отбрасываются по ссылке на объект.
 */
function collectWells() {
  const out = [];
  const seen = new Set();
  for (const L of visibleDataLayers()) {
    if (L.flat) {
      for (const pi of L.drills.keys()) {
        if (isStreamHidden({ id: L.ptIds[pi] }, L)) continue;
        out.push(getStrPoint(L, pi));
      }
      continue;
    }
    for (const gr of L.groups) {
      if (isStreamHidden(gr, L)) continue;
      for (const i of gr.idx) {
        const p = L.pts[i];
        if (!p || !p.drill) continue;
        if (seen.has(p)) continue;
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

/**
 * Габарит участка ряда скважин [a..b] по устьям и забоям (без отступа).
 * Возвращает null, если точек нет.
 */
function wellsBox(wells, a, b) {
  const box = makeBox();
  for (let i = a; i <= b; i++) {
    const p = wells[i];
    if (!p) continue;
    box.add(p.x, p.y);
    if (p.drill && p.drill.end) box.add(p.drill.end.x, p.drill.end.y);
  }
  return box.valid() ? box : null;
}

/**
 * Автоматическая разбивка плана на листы по точному масштабу.
 * Север всегда строго сверху (поворота нет).
 *
 * Если весь ряд скважин с отступом по краям (10% кадра, но не меньше 5 м)
 * помещается в один кадр viewW × viewH — рендерится один лист.
 * Иначе листы формируются последовательно вдоль ряда: берём первую
 * непоказанную скважину и набираем максимальное число подряд идущих, чей
 * габарит влезает в кадр; следующий лист начинается с нахлёстом 1–2 скважины.
 */
function planSheetsByScale(wells, viewW, viewH) {
  const n = wells.length;
  if (!n) return [{ start: 0, end: -1 }];

  const padX = Math.max(viewW * 0.1, 5);
  const padY = Math.max(viewH * 0.1, 5);

  /** Влезает ли участок [a..b] в кадр с учётом запаса по краям. */
  const fits = (a, b) => {
    const bx = wellsBox(wells, a, b);
    if (!bx) return true;
    return (bx.maxX - bx.minX) + padX * 2 <= viewW
        && (bx.maxY - bx.minY) + padY * 2 <= viewH;
  };

  // Весь ряд в один кадр — один лист.
  if (fits(0, n - 1)) return [{ start: 0, end: n - 1 }];

  const segs = [];
  let start = 0;
  while (start < n) {
    let end = start;
    while (end + 1 < n && fits(start, end + 1)) end++;
    segs.push({ start, end });
    if (end >= n - 1) break;
    // Нахлёст 1–2 скважины на стыке листов (не больше длины участка).
    const overlap = Math.min(2, end - start);
    start = Math.max(start + 1, end + 1 - overlap);
  }
  return segs;
}

/**
 * Габарит участка: устья и забои его скважин плюс отступ 18% от размера
 * участка, но не меньше 8 м — чтобы в кадр попали соседние бровки и все
 * подписи глубин/углов.
 */
function segmentBounds(wells, seg) {
  const box = makeBox();
  for (let i = seg.start; i <= seg.end; i++) {
    const p = wells[i];
    if (!p) continue;
    box.add(p.x, p.y);
    if (p.drill && p.drill.end) box.add(p.drill.end.x, p.drill.end.y);
  }
  if (!box.valid()) return null;

  const pad = Math.max(Math.max(box.maxX - box.minX, box.maxY - box.minY) * 0.18, 8);
  return {
    minX: box.minX - pad, maxX: box.maxX + pad,
    minY: box.minY - pad, maxY: box.maxY + pad,
  };
}

/** Камера «Текущий вид»: центр и охват берём с экрана плана (2D). */
function viewCamera(area) {
  const v = appR2 && appR2.getView ? appR2.getView() : null;
  if (!v || !v.s) return blockCamera(area);

  const W = window.innerWidth;
  const H = window.innerHeight;
  // Мировые координаты центра экрана с учётом панорамы (ox/oy).
  const cx = v.cx - v.ox / v.s;
  const cy = v.cy + v.oy / v.s;
  const worldW = W / v.s;
  const worldH = H / v.s;

  const lw = area.w / K;
  const lh = area.h / K;
  const s = Math.min(lw / Math.max(1e-6, worldW), lh / Math.max(1e-6, worldH));
  return { cx, cy, s };
}

// ── Отрисовка плана ──────────────────────────────────────────────────────────

/** PDF-подложка: композиция translate(area) · scale(K) · аффинная привязка. */
function drawPdfLayer(g, L, cam, lw, lh, area) {
  const T = L.affine;
  if (!T) return;
  g.save();
  g.globalAlpha = 0.85;
  // setTransform задаёт матрицу целиком, поэтому K и смещение области
  // учитываем вручную (иначе потеряется масштаб логического рендера).
  g.setTransform(
    K * cam.s * T.a, -K * cam.s * T.c,
    K * cam.s * T.b, -K * cam.s * T.d,
    area.x + K * ((T.e - cam.cx) * cam.s + lw / 2),
    area.y + K * (lh / 2 - (T.f - cam.cy) * cam.s)
  );
  g.drawImage(L.canvas, 0, 0);
  g.restore();
}

/** Плоский .str: линии, контурные подписи, стволы скважин и точки (устья). */
function drawFlatDataLayer(g, L, X, Y) {
  const coords = L.coords;
  const groupCount = L.groupCount;
  const groupIds = L.groupIds;
  const groupOffsets = L.groupOffsets;
  const drills = L.drills;

  // Pass 0: линии (полные точки, без liteIndices).
  for (let gr = 0; gr < groupCount; gr++) {
    const id = groupIds[gr];
    if (isStreamHidden({ id }, L)) continue;
    const st = styleFor({ id });
    if (st.kind !== 'line') continue;
    g.strokeStyle = printColor(st.color);
    g.lineWidth = st.width || 2;
    g.beginPath();
    let started = false;
    const start = groupOffsets[gr], end = groupOffsets[gr + 1];
    for (let pi = start; pi < end; pi++) {
      const sx = X(coords[pi * 3]), sy = Y(coords[pi * 3 + 1]);
      if (!started) { g.moveTo(sx, sy); started = true; }
      else g.lineTo(sx, sy);
    }
    g.stroke();
  }

  // Контурные подписи.
  if (L.groupTexts) {
    for (const gt of L.groupTexts) {
      if (!gt.text) continue;
      const id = groupIds[gt.gIdx];
      if (isStreamHidden({ id }, L)) continue;
      const st = styleFor({ id });
      if (st.kind !== 'line') continue;
      g.fillStyle = printColor(st.color);
      g.font = '15px "Times New Roman", Times, serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(gt.text, X(gt.x), Y(gt.y));
    }
  }

  // Стволы скважин: устье → забой.
  if (drills && drills.size > 0) {
    for (const [pi, drill] of drills) {
      const id = L.ptIds[pi];
      if (isStreamHidden({ id }, L)) continue;
      if (!drill.end) continue;
      const st = styleFor({ id });
      g.strokeStyle = printColor(st.color);
      g.lineWidth = st.width || 2;
      g.beginPath();
      g.moveTo(X(coords[pi * 3]), Y(coords[pi * 3 + 1]));
      g.lineTo(X(drill.end.x), Y(drill.end.y));
      g.stroke();
    }
  }

  // Pass 1: точки (устья скважин).
  for (let gr = 0; gr < groupCount; gr++) {
    const id = groupIds[gr];
    if (isStreamHidden({ id }, L)) continue;
    const st = styleFor({ id });
    if (st.kind !== 'points') continue;
    const start = groupOffsets[gr], end = groupOffsets[gr + 1];
    let isDrillGroup = false;
    for (let pi = start; pi < end; pi++) {
      if (drills.has(pi)) { isDrillGroup = true; break; }
    }
    g.fillStyle = printColor(st.color);
    for (let pi = start; pi < end; pi++) {
      if (isDrillGroup && !drills.has(pi)) continue;
      g.beginPath();
      g.arc(X(coords[pi * 3]), Y(coords[pi * 3 + 1]), st.size || 2, 0, Math.PI * 2);
      g.fill();
    }
  }
}

/** Слой .str/.txt: линии, стволы скважин и точки (устья). */
function drawDataLayer(g, L, X, Y) {
  if (L.flat) { drawFlatDataLayer(g, L, X, Y); return; }
  const { pts, groups } = L;
  const visibleGroups = groups.filter(gr => !isStreamHidden(gr, L));

  // Pass 0: линии и стволы скважин.
  for (const gr of visibleGroups) {
    const st = styleFor(gr);
    const color = printColor(st.color);

    if (st.kind === 'line') {
      g.strokeStyle = color;
      g.lineWidth = st.width || 2;
      g.beginPath();
      let started = false;
      for (const i of gr.idx) {
        const p = pts[i];
        if (!p) continue;
        const sx = X(p.x), sy = Y(p.y);
        if (!started) { g.moveTo(sx, sy); started = true; }
        else g.lineTo(sx, sy);
      }
      g.stroke();

      if (gr.text && gr.center) {
        g.fillStyle = color;
        g.font = '15px "Times New Roman", Times, serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(gr.text, X(gr.center.x), Y(gr.center.y));
      }
    }

    // Ствол скважины: устье → забой (проект или факт).
    for (const i of gr.idx) {
      const p = pts[i];
      if (!p || !p.drill || !p.drill.end) continue;
      g.strokeStyle = color;
      g.lineWidth = st.width || 2;
      g.beginPath();
      g.moveTo(X(p.x), Y(p.y));
      g.lineTo(X(p.drill.end.x), Y(p.drill.end.y));
      g.stroke();
    }
  }

  // Pass 1: точки (устья скважин).
  for (const gr of visibleGroups) {
    const st = styleFor(gr);
    if (st.kind !== 'points') continue;
    const color = printColor(st.color);
    const isDrillGroup = gr.idx.some(i => pts[i] && pts[i].drill);
    g.fillStyle = color;
    for (const i of gr.idx) {
      const p = pts[i];
      if (!p) continue;
      if (isDrillGroup && !p.drill) continue;
      g.beginPath();
      g.arc(X(p.x), Y(p.y), st.size || 2, 0, Math.PI * 2);
      g.fill();
    }
  }
}

/**
 * Подпись скважины на плане.
 *
 * Все подписи повёрнуты параллельно оси скважины (устье → забой) и разнесены
 * строго в одну строку вдоль оси, чтобы цифры не накладывались друг на друга:
 *  • номер скважины — без поворота, компактно у середины ствола;
 *  • проектная глубина (красная) — 5 px наружу от устья;
 *  • факт. глубина (синяя) и факт. угол (чёрный) — 5 px наружу от забоя,
 *    одной строкой через пробел.
 *
 * Фактические значения приходят только из модуля БВР (surveyStore): если
 * маркшейдер не ввёл их, соответствующие подписи не рисуются вовсе.
 *
 * @param bx,by — экранные координаты забоя (null, если ствола нет)
 * @param fact  — { depthText, angle } фактические значения (null-поля допустимы);
 *                depthText — уже готовый текст: число «8.0» либо статус «завал».
 */
function drawWellLabel(g, p, sx, sy, bx, by, fact) {
  const d = p.d || [];
  const numText = d[2] != null && d[2] !== '' ? String(d[2]) : '';
  const proj = num(d[3]);    // D4 — проектная глубина
  const fd = fact ? fact.depthText : null;
  const fa = fact ? fact.angle : null;

  if (!numText && proj == null && fd == null && fa == null) return;

  // ── Единичный вектор скважины на канвасе: устье → забой ──
  const hasEnd = bx != null && by != null;
  let ux = 0, uy = -1;   // по умолчанию — вертикаль вверх
  if (hasEnd) {
    const dx = bx - sx, dy = by - sy;
    const len = Math.hypot(dx, dy);
    if (len >= 1) { ux = dx / len; uy = dy / len; }
  }

  // Читаемый угол поворота текста: никогда не вверх ногами.
  let rot = Math.atan2(uy, ux);
  if (rot > Math.PI / 2) rot -= Math.PI;
  else if (rot <= -Math.PI / 2) rot += Math.PI;

  g.save();
  g.lineJoin = 'round';
  g.lineWidth = 2.5;
  g.strokeStyle = WHITE;

  // ── Номер скважины: без поворота, компактно у середины ствола ──
  if (numText) {
    const mx = hasEnd ? (sx + bx) / 2 : sx;
    const my = hasEnd ? (sy + by) / 2 : sy;
    // Смещение на 5 px по нормали к оси, чтобы не лечь на линию ствола.
    const nx = -uy, ny = ux;
    g.font = 'bold 9px sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.strokeText(numText, mx + nx * 5, my + ny * 5);
    g.fillStyle = BLACK;
    g.fillText(numText, mx + nx * 5, my + ny * 5);
  }

  // ── Проектная глубина: 5 px наружу от устья, вдоль оси ──
  if (proj != null) {
    const px = sx - ux * 5;
    const py = sy - uy * 5;
    g.save();
    g.translate(px, py);
    g.rotate(rot);
    g.font = '9px sans-serif';
    g.textBaseline = 'middle';
    // Направление «наружу от устья» в повёрнутой системе координат.
    const dir = (-ux) * Math.cos(rot) + (-uy) * Math.sin(rot);
    g.textAlign = dir >= 0 ? 'left' : 'right';
    const t = proj.toFixed(1);
    g.strokeText(t, 0, 0);
    g.fillStyle = RED;
    g.fillText(t, 0, 0);
    g.restore();
  }

  // ── Факт. глубина и факт. угол: 5 px наружу от забоя, одной строкой ──
  if (fd != null || fa != null) {
    const ex = hasEnd ? bx : sx;
    const ey = hasEnd ? by : sy;
    const tx = ex + ux * 5;
    const ty = ey + uy * 5;

    g.save();
    g.translate(tx, ty);
    g.rotate(rot);
    g.font = '9px sans-serif';
    g.textBaseline = 'middle';
    g.textAlign = 'left';

    // fd — уже отформатированный текст (число или статус «завал»/«не отбур»).
    const factText = fd != null ? fd : '';
    const angleText = fa != null ? `${fa.toFixed(0)}°` : '';
    const wDepth = fd != null ? g.measureText(factText).width : 0;
    const wSpace = (fd != null && fa != null) ? g.measureText(' ').width : 0;
    const wAngle = fa != null ? g.measureText(angleText).width : 0;
    const totalW = wDepth + wSpace + wAngle;

    // Направление «наружу от забоя» в повёрнутой системе координат.
    const dir = ux * Math.cos(rot) + uy * Math.sin(rot);
    let x = dir >= 0 ? 0 : -totalW;

    if (fd != null) {
      g.strokeText(factText, x, 0);
      g.fillStyle = BLUE;
      g.fillText(factText, x, 0);
      x += wDepth;
    }
    if (fa != null) {
      if (fd != null) x += wSpace;
      g.strokeText(angleText, x, 0);
      g.fillStyle = BLACK;
      g.fillText(angleText, x, 0);
    }

    g.restore();
  }

  g.restore();
}

/** Подписи всех видимых скважин (точки со стволом drill). */
function drawWellLabels(g, X, Y) {
  const seen = new Set();
  for (const L of visibleDataLayers()) {
    if (L.flat) {
      if (!L.drills || L.drills.size === 0) continue;
      for (let gr = 0; gr < L.groupCount; gr++) {
        const id = L.groupIds[gr];
        if (isStreamHidden({ id }, L)) continue;
        // Индекс скважины внутри стринга — часть ключа промера (см. survey.js).
        let wellIdx = 0;
        const start = L.groupOffsets[gr], end = L.groupOffsets[gr + 1];
        for (let pi = start; pi < end; pi++) {
          if (!L.drills.has(pi)) continue;
          const idx = wellIdx++;
          const p = getStrPoint(L, pi);
          const fact = factValues(L, { id }, p, idx);
          const drill = L.drills.get(pi);
          const endPt = drill && drill.end;
          drawWellLabel(
            g, p, X(p.x), Y(p.y),
            endPt ? X(endPt.x) : null, endPt ? Y(endPt.y) : null,
            fact
          );
        }
      }
      continue;
    }
    for (const gr of L.groups) {
      if (isStreamHidden(gr, L)) continue;
      // Индекс скважины внутри стринга — часть ключа промера (см. survey.js).
      let wellIdx = 0;
      for (const i of gr.idx) {
        const p = L.pts[i];
        if (!p || !p.drill) continue;
        const idx = wellIdx++;
        if (seen.has(p)) continue;
        seen.add(p);
        const fact = factValues(L, gr, p, idx);
        const end = p.drill.end;
        drawWellLabel(
          g, p, X(p.x), Y(p.y),
          end ? X(end.x) : null, end ? Y(end.y) : null,
          fact
        );
      }
    }
  }
}

/** План в области чертежа: обрезка по области, масштаб K, слои и подписи. */
function drawPlan(g, area, cam) {
  const lw = area.w / K;
  const lh = area.h / K;

  g.save();
  g.beginPath();
  g.rect(area.x, area.y, area.w, area.h);
  g.clip();
  g.translate(area.x, area.y);
  g.scale(K, K);

  const X = wx => (wx - cam.cx) * cam.s + lw / 2;
  const Y = wy => lh / 2 - (wy - cam.cy) * cam.s;

  // PDF-подложка снизу.
  for (const L of visiblePdfLayers()) drawPdfLayer(g, L, cam, lw, lh, area);

  // Контуры .str/.txt, стволы и устья.
  for (const L of visibleDataLayers()) drawDataLayer(g, L, X, Y);

  // Подписи скважин поверх линий.
  drawWellLabels(g, X, Y);

  g.restore();
}

// ── Нижний блок листа: условные обозначения и основная надпись ───────────────

/** Дата в формате ДД.ММ.ГГГГ. */
function formatDate(d) {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${d.getFullYear()}`;
}

/**
 * Разбор строки исполнителя на должность и ФИО.
 * Поддерживаются оба привычных варианта: «должность, Фамилия И.О.» и
 * «уч. маркшейдер Фамилия И.О.» (ФИО — последние 2–3 слова с заглавной буквы).
 */
function splitAuthor(author) {
  const s = String(author || '').trim();
  if (!s) return { position: '', name: '' };

  // Явное разделение запятой: «должность, ФИО».
  const comma = s.indexOf(',');
  if (comma > 0) {
    return { position: s.slice(0, comma).trim(), name: s.slice(comma + 1).trim() };
  }

  // Иначе ФИО — хвост из 2–3 слов, каждое с заглавной буквы (или инициалы).
  const words = s.split(/\s+/);
  const isNameWord = w => /^[А-ЯЁA-Z]/.test(w);
  let cut = words.length;
  while (cut > 0 && words.length - cut < 3 && isNameWord(words[cut - 1])) cut--;
  if (words.length - cut >= 2) {
    return {
      position: words.slice(0, cut).join(' ').trim(),
      name: words.slice(cut).join(' ').trim(),
    };
  }
  // Одно слово с заглавной буквы — это фамилия, иначе вся строка — должность.
  if (words.length === 1 && isNameWord(words[0])) return { position: '', name: s };
  return { position: s, name: '' };
}

/** Подбор кегля: уменьшает шрифт, пока текст не влезет в maxW. */
function fitFont(g, text, maxW, basePx, weight = 'bold') {
  let size = Math.max(8, Math.round(basePx));
  g.font = `${weight} ${size}px sans-serif`;
  while (size > 8 && g.measureText(text).width > maxW) {
    size -= 1;
    g.font = `${weight} ${size}px sans-serif`;
  }
  return size;
}

/**
 * Чертёжная рамка листа по ГОСТ 2.301: 20 мм слева, по 5 мм с других сторон.
 * Толщина линии — толстая основная (~0.65 мм).
 */
export function drawGostFrame(g, layout) {
  g.save();
  g.strokeStyle = BLACK;
  g.lineWidth = FRAME_LINE_MM * layout.pxPerMm;
  g.strokeRect(
    layout.frameLeft, layout.frameTop,
    layout.frameRight - layout.frameLeft,
    layout.frameBottom - layout.frameTop
  );
  g.restore();
}

/**
 * Один пункт условных обозначений: графический образец (или цветной текст)
 * и подпись. Возвращает занятую ширину в пикселях.
 */
function drawLegendItem(g, x, cy, sampleW, textSize, pxPerMm, it) {
  let cx = x;

  if (it.kind === 'line' || it.kind === 'well') {
    // Толщина линии у всех пунктов одинаковая — как у линии «ПРГР 2027 г.»:
    // стволы скважин в условных обозначениях не должны быть толще линий ПРГР.
    g.strokeStyle = it.color;
    g.lineWidth = 0.45 * pxPerMm;
    g.lineCap = it.kind === 'well' ? 'round' : 'butt';
    if (it.kind === 'line') {
      g.beginPath();
      g.moveTo(cx, cy);
      g.lineTo(cx + sampleW, cy);
      g.stroke();
    } else {
      // Наклонный ствол скважины: устье сверху-слева, забой снизу-справа.
      const x0 = cx + 1.2 * pxPerMm, y0 = cy - 2.2 * pxPerMm;
      const x1 = cx + sampleW - 1.2 * pxPerMm, y1 = cy + 2.2 * pxPerMm;
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      // Устье — аккуратная точка, соразмерная тонкой линии (не громоздкая).
      g.fillStyle = it.color;
      g.beginPath();
      g.arc(x0, y0, 0.5 * pxPerMm, 0, Math.PI * 2);
      g.fill();
    }
    cx += sampleW + 1.5 * pxPerMm;
  } else {
    g.font = `bold ${textSize}px sans-serif`;
    g.fillStyle = it.color;
    g.fillText(it.sample, cx, cy);
    cx += g.measureText(it.sample).width + 1.2 * pxPerMm;
  }

  g.font = `${textSize}px sans-serif`;
  g.fillStyle = BLACK;
  g.fillText(it.text, cx, cy);
  cx += g.measureText(it.text).width;

  return cx - x;
}

/**
 * Полоса «Условные обозначения» в одну строку — верхняя часть нижнего блока.
 * items: [{ kind:'text'|'line'|'well', color, sample?, text }].
 * Рисуется в листовых пикселях; область чертежа обрезана строго выше полосы.
 */
export function drawGostLegend(g, x, y, w, h, pxPerMm, items) {
  const PAD = 3 * pxPerMm;
  const sampleW = 9 * pxPerMm;      // длина графического образца
  const textSize = Math.round(2.6 * pxPerMm);

  g.save();

  // Белая подложка и чёткая рамка полосы (она же разделитель с чертежом).
  g.fillStyle = WHITE;
  g.fillRect(x, y, w, h);
  g.strokeStyle = BLACK;
  g.lineWidth = 0.35 * pxPerMm;
  g.strokeRect(x, y, w, h);

  const cy = y + h / 2;
  g.textBaseline = 'middle';
  g.textAlign = 'left';

  // Заголовок полосы.
  g.fillStyle = BLACK;
  g.font = `bold ${Math.round(2.9 * pxPerMm)}px sans-serif`;
  const title = 'Условные обозначения:';
  g.fillText(title, x + PAD, cy);
  let cx = x + PAD + g.measureText(title).width + 3.5 * pxPerMm;

  for (const it of items) {
    cx += drawLegendItem(g, cx, cy, sampleW, textSize, pxPerMm, it) + 4 * pxPerMm;
  }

  g.restore();
}

/**
 * Полоса «Условные обозначения» в две строки (сетка 2×2) — для листа разреза.
 * Заголовок слева, пункты — в две колонки справа от него; порядок items
 * читается построчно: 1, 2 — верхняя строка, 3, 4 — нижняя.
 */
export function drawGostLegendGrid(g, x, y, w, h, pxPerMm, items) {
  const PAD = 3 * pxPerMm;
  const sampleW = 9 * pxPerMm;
  const textSize = Math.round(2.6 * pxPerMm);
  const rowGap = 1.2 * pxPerMm;
  const COLS = 2;

  g.save();

  // Белая подложка и чёткая рамка полосы (она же разделитель с чертежом).
  g.fillStyle = WHITE;
  g.fillRect(x, y, w, h);
  g.strokeStyle = BLACK;
  g.lineWidth = 0.35 * pxPerMm;
  g.strokeRect(x, y, w, h);

  g.textBaseline = 'middle';
  g.textAlign = 'left';

  // Заголовок полосы — по центру левой части.
  g.fillStyle = BLACK;
  g.font = `bold ${Math.round(2.9 * pxPerMm)}px sans-serif`;
  const title = 'Условные обозначения:';
  g.fillText(title, x + PAD, y + h / 2);

  // Сетка 2×2 справа от заголовка.
  const gridX = x + PAD + g.measureText(title).width + 4 * pxPerMm;
  const gridW = Math.max(10, x + w - PAD - gridX);
  const colW = gridW / COLS;
  const rows = Math.max(1, Math.ceil(items.length / COLS));
  const rowH = (h - rowGap * (rows - 1)) / rows;

  items.forEach((it, i) => {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const cx = gridX + colW * col;
    const cy = y + rowH * (row + 0.5) + rowGap * row;
    drawLegendItem(g, cx, cy, sampleW, textSize, pxPerMm, it);
  });

  g.restore();
}

/**
 * Левая секция штампа: заголовок «Выполнил» сверху слева, а ниже — должность,
 * линия подписи и фамилия строго на одной горизонтали (вровень с линией):
 *   уч. маркшейдер  ________________  Азнабаев Э.А.
 */
function drawStampAuthor(g, x, y, w, h, pxPerMm, author, signatureCanvas) {
  const pad = 2.5 * pxPerMm;
  const { position, name } = splitAuthor(author);

  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();

  g.fillStyle = BLACK;
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';

  // Заголовок «Выполнил» — сверху слева.
  g.font = `bold ${Math.round(2.9 * pxPerMm)}px sans-serif`;
  g.fillText('Выполнил', x + pad, y + 4.6 * pxPerMm);

  // Нижняя строка штампа: должность, линия подписи и фамилия на одной линии.
  const yLine = y + h - 4.2 * pxPerMm;
  const role = position || 'уч. маркшейдер';
  const gap = 1.5 * pxPerMm;   // отступ между текстом и линией подписи

  g.font = `${Math.round(2.6 * pxPerMm)}px sans-serif`;
  const roleW = g.measureText(role).width;
  const nameW = name ? g.measureText(name).width : 0;

  // Начало линии — сразу после должности, конец — перед фамилией.
  const lineStartX = x + pad + roleW + gap;
  const surnameX = x + w - pad - nameW;   // левый край фамилии
  const lineEndX = Math.max(lineStartX + 2 * pxPerMm, surnameX - gap);

  // Должность — слева, базовой линией на линии подписи.
  g.fillText(role, x + pad, yLine);

  // Линия подписи между должностью и фамилией.
  g.lineWidth = 0.3 * pxPerMm;
  g.beginPath();
  g.moveTo(lineStartX, yLine);
  g.lineTo(lineEndX, yLine);
  g.stroke();

  // Фамилия — справа, вровень с линией подписи.
  if (name) g.fillText(name, surnameX, yLine);

  // Разовая рукописная подпись — по центру нового отрезка линии,
  // чтобы не налезать ни на должность, ни на фамилию.
  drawSignatureImage(g, signatureCanvas, lineStartX, lineEndX, yLine, h * 0.45);

  g.restore();
}

/** Центральная секция штампа: название чертежа и блок. */
function drawStampTitle(g, x, y, w, h, pxPerMm, title, subtitle) {
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();

  g.fillStyle = BLACK;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const cx = x + w / 2;
  const maxW = w - 4 * pxPerMm;

  if (title) {
    fitFont(g, title, maxW, 3.4 * pxPerMm, 'bold');
    g.fillText(title, cx, y + h * 0.34);
  }
  if (subtitle) {
    fitFont(g, subtitle, maxW, 3.0 * pxPerMm, 'bold');
    g.fillText(subtitle, cx, y + h * 0.68);
  }

  g.restore();
}

/** Правая секция штампа: мини-таблица «Масштаб / Лист / Дата». */
function drawStampTable(g, x, y, w, h, pxPerMm, cols) {
  const colW = w / cols.length;
  const headH = h * 0.42;

  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();

  g.strokeStyle = BLACK;
  g.lineWidth = 0.3 * pxPerMm;

  // Горизонтальная линия между заголовками и значениями.
  g.beginPath();
  g.moveTo(x, y + headH);
  g.lineTo(x + w, y + headH);
  g.stroke();

  // Вертикальные перегородки колонок.
  g.beginPath();
  for (let i = 1; i < cols.length; i++) {
    g.moveTo(x + colW * i, y);
    g.lineTo(x + colW * i, y + h);
  }
  g.stroke();

  g.fillStyle = BLACK;
  g.textAlign = 'center';
  g.textBaseline = 'middle';

  cols.forEach((c, i) => {
    const cx = x + colW * (i + 0.5);
    const maxW = colW - 1.5 * pxPerMm;

    fitFont(g, c.head, maxW, 2.4 * pxPerMm, 'normal');
    g.fillText(c.head, cx, y + headH * 0.5);

    fitFont(g, c.value, maxW, 3.0 * pxPerMm, 'bold');
    g.fillText(c.value, cx, y + headH + (h - headH) * 0.5);
  });

  g.restore();
}

/**
 * Основная надпись (штамп) по ГОСТ 2.104 — нижняя часть нижнего блока.
 * Три секции: исполнитель (42%), название чертежа (36%) и мини-таблица (22%).
 * opts: { author, signatureCanvas, title, subtitle, scaleText, sheetText, dateText }.
 */
export function drawGostStamp(g, layout, opts) {
  const { pxPerMm, frameLeft, frameRight, stampTop, stampH } = layout;
  const stampW = frameRight - frameLeft;
  const stampBottom = stampTop + stampH;

  g.save();

  // Белая подложка и внешний контур штампа.
  g.fillStyle = WHITE;
  g.fillRect(frameLeft, stampTop, stampW, stampH);
  g.strokeStyle = BLACK;
  g.lineWidth = 0.5 * pxPerMm;
  g.strokeRect(frameLeft, stampTop, stampW, stampH);

  // Вертикальные перегородки секций.
  const wLeft = stampW * 0.42;
  const wMid = stampW * 0.36;
  const xMid = frameLeft + wLeft;
  const xRight = xMid + wMid;

  g.lineWidth = 0.35 * pxPerMm;
  g.beginPath();
  g.moveTo(xMid, stampTop); g.lineTo(xMid, stampBottom);
  g.moveTo(xRight, stampTop); g.lineTo(xRight, stampBottom);
  g.stroke();

  drawStampAuthor(g, frameLeft, stampTop, wLeft, stampH, pxPerMm,
    opts.author, opts.signatureCanvas);
  drawStampTitle(g, xMid, stampTop, wMid, stampH, pxPerMm, opts.title, opts.subtitle);
  drawStampTable(g, xRight, stampTop, frameRight - xRight, stampH, pxPerMm, [
    { head: 'Масштаб', value: opts.scaleText || '—' },
    { head: 'Лист', value: opts.sheetText || '1' },
    { head: 'Дата', value: opts.dateText || formatDate(new Date()) },
  ]);

  g.restore();
}

/**
 * Знак направления на север: вертикальная стрелка вверх и полужирная «С» над ней.
 * Рисуется в правом верхнем углу поля чертежа с плотной белой обводкой —
 * знак читается поверх любых линий бровок и контуров.
 */
function drawNorthArrow(g, layout) {
  const { pxPerMm, frameRight, frameTop } = layout;
  const pad = 9 * pxPerMm;            // отступ от правого и верхнего краёв рамки
  const len = 15 * pxPerMm;           // длина стрелки
  const headLen = 4.2 * pxPerMm;      // длина наконечника
  const headHalf = 1.9 * pxPerMm;     // полуширина наконечника
  const letterSize = 4.6 * pxPerMm;   // кегль буквы «С»

  const x = frameRight - pad;
  const yTip = frameTop + pad + letterSize + 2 * pxPerMm;
  const yTail = yTip + len;

  g.save();
  g.lineJoin = 'round';
  g.lineCap = 'round';

  // Белая обводка под древком стрелки.
  g.strokeStyle = WHITE;
  g.lineWidth = 1.6 * pxPerMm;
  g.beginPath();
  g.moveTo(x, yTail);
  g.lineTo(x, yTip);
  g.stroke();

  // Чёрное древко.
  g.strokeStyle = BLACK;
  g.lineWidth = 0.5 * pxPerMm;
  g.beginPath();
  g.moveTo(x, yTail);
  g.lineTo(x, yTip);
  g.stroke();

  // Наконечник: залитый клин с белой обводкой.
  const head = () => {
    g.beginPath();
    g.moveTo(x, yTip);
    g.lineTo(x - headHalf, yTip + headLen);
    g.lineTo(x + headHalf, yTip + headLen);
    g.closePath();
  };
  head();
  g.strokeStyle = WHITE;
  g.lineWidth = 1.6 * pxPerMm;
  g.stroke();
  head();
  g.fillStyle = BLACK;
  g.fill();

  // Буква «С» над стрелкой.
  g.font = `bold ${Math.round(letterSize)}px sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  const letterY = yTip - 1.6 * pxPerMm;
  g.strokeStyle = WHITE;
  g.lineWidth = 1.6 * pxPerMm;
  g.strokeText('С', x, letterY);
  g.fillStyle = BLACK;
  g.fillText('С', x, letterY);

  g.restore();
}

// ── Сборка листа ─────────────────────────────────────────────────────────────

/**
 * Отрисовка листа А4: рамка по ГОСТ, план, нижний блок (легенда + штамп).
 * bounds      — необязательный габарит участка (для разбивки плана на листы);
 * scaleDenom  — знаменатель точного масштаба 1:M (null — вписать габарит);
 * sheetIndex  — номер листа (1-based), sheetTotal — всего листов плана;
 * signatureCanvas — необязательный canvas подписи (для пакетного PDF).
 */
function renderSheet({
  orientation, areaMode, author, signatureCanvas = null, bounds = null,
  scaleDenom = null, sheetIndex = 1, sheetTotal = 1,
}) {
  // Промер БВР перечитываем на каждый экспорт — данные могли измениться.
  surveyCache = new Map();

  const sheet = SHEETS[orientation] || SHEETS.portrait;
  const out = document.createElement('canvas');
  out.width = sheet.w;
  out.height = sheet.h;
  const g = out.getContext('2d');

  // Лист: чисто белый фон независимо от темы интерфейса.
  g.fillStyle = WHITE;
  g.fillRect(0, 0, sheet.w, sheet.h);

  const L = gostSheetLayout(sheet);

  // Чертёжная рамка по ГОСТ: 20 мм слева, по 5 мм с остальных сторон.
  drawGostFrame(g, L);

  // Камера: точный масштаб 1:scaleDenom либо вписывание габарита в область.
  let cam = null;
  if (scaleDenom) {
    const ppm = pxPerMeterFor(sheet, scaleDenom);
    const b = bounds || collectWellBounds() || collectAllBounds();
    if (b) cam = scaleCamera((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, ppm);
  } else {
    cam = bounds
      ? cameraForBounds(bounds, L.drawRect)
      : (areaMode === 'view' ? viewCamera(L.drawRect) : blockCamera(L.drawRect));
  }
  if (cam) drawPlan(g, L.drawRect, cam);

  // Знак направления на север — в правом верхнем углу поля чертежа.
  drawNorthArrow(g, L);

  // Полоса «Условные обозначения» — верхняя часть нижнего блока.
  drawGostLegend(g, L.frameLeft, L.legendTop, L.frameRight - L.frameLeft, L.legendH, L.pxPerMm, [
    { kind: 'text', color: RED, sample: '9.3', text: 'Проектная глубина' },
    { kind: 'text', color: BLUE, sample: '8.0', text: 'Фактическая глубина' },
    { kind: 'text', color: BLACK, sample: '74°', text: 'Фактический угол' },
  ]);

  // Основная надпись (штамп) — нижняя часть нижнего блока.
  const blockName = findBlockName();
  const denom = scaleDenom || (cam ? Math.round(1000 * L.pxPerMm / (cam.s * K)) : null);
  drawGostStamp(g, L, {
    author,
    signatureCanvas,
    title: 'Промер контурного ряда',
    subtitle: blockName ? `Блок: ${blockName}` : '',
    scaleText: denom ? `1:${denom}` : '—',
    sheetText: sheetTotal > 1 ? `${sheetIndex}/${sheetTotal}` : String(sheetIndex),
    dateText: formatDate(new Date()),
  });

  return out;
}

/**
 * Публичный рендер листа плана: возвращает готовый canvas А4 с подписью.
 * Используется модалом разреза для пакетного экспорта (план + разрезы).
 */
export function renderPlanSheet({ orientation, areaMode, author, signatureCanvas = null }) {
  return renderSheet({ orientation, areaMode, author, signatureCanvas });
}

/**
 * Публичный рендер плана с автоматической разбивкой на листы А4
 * в точном масштабе 1:scaleDenom. Возвращает массив готовых canvas.
 *
 * Север всегда строго сверху, масштаб по X и Y единый — лист не поворачивается.
 * Число листов определяется тем, помещается ли ряд скважин в кадр viewW × viewH.
 * Название чертежа, блок, масштаб и номер листа выводятся только в штампе.
 */
export function renderPlanSheets({ orientation, scaleDenom = 500, author, signatureCanvas = null }) {
  const sheet = SHEETS[orientation] || SHEETS.portrait;
  const ppm = pxPerMeterFor(sheet, scaleDenom);
  const L = gostSheetLayout(sheet);

  // Видимая область чертежа в метрах при заданном масштабе.
  const viewW = L.drawRect.w / ppm;
  const viewH = L.drawRect.h / ppm;

  const wells = collectWells();
  const segs = planSheetsByScale(wells, viewW, viewH);
  const total = segs.length;

  const sheets = [];
  for (let i = 0; i < total; i++) {
    const seg = segs[i];
    const bounds = segmentBounds(wells, seg);

    sheets.push(renderSheet({
      orientation, areaMode: 'all', author, signatureCanvas, bounds, scaleDenom,
      sheetIndex: i + 1, sheetTotal: total,
    }));
  }
  return sheets;
}

// ── Офлайн-генерация PDF (А4, многостраничный) ───────────────────────────────

/**
 * Сборка минимального PDF 1.4 из массива страниц.
 * pages = [{ canvas, isLandscape }, ...]
 *
 * Структура объектов:
 *   1 — /Catalog → /Pages 2 0 R
 *   2 — /Pages с /Count и /Kids
 *   далее по три объекта на страницу: /Page, /XObject /Im0 (JPEG), /Contents.
 * MediaBox страницы: альбомная 841.89×595.28, книжная 595.28×841.89.
 */
export function canvasesToPdfBlob(pages) {
  const list = (pages || []).filter(p => p && p.canvas);
  if (!list.length) return null;

  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];   // байтовые смещения объектов по их номерам
  let size = 0;

  const push = chunk => {
    const bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
    parts.push(bytes);
    size += bytes.length;
  };

  // Запись объекта: заголовок, необязательный поток, закрытие.
  const writeObj = (num, dict, stream) => {
    offsets[num] = size;
    push(`${num} 0 obj\n${dict}\n`);
    if (stream) {
      push('stream\n');
      push(stream);
      push('\nendstream\n');
    }
    push('endobj\n');
  };

  push('%PDF-1.4\n');

  // Номера объектов страниц: 3, 6, 9, ... (по три объекта на страницу).
  const pageNums = list.map((_, i) => 3 + i * 3);

  writeObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  writeObj(2, `<< /Type /Pages /Kids [${pageNums.map(n => `${n} 0 R`).join(' ')}] ` +
    `/Count ${list.length} >>`);

  list.forEach((page, i) => {
    const pageNum = pageNums[i];
    const imgNum = pageNum + 1;
    const contentNum = pageNum + 2;
    const [pw, ph] = page.isLandscape ? [841.89, 595.28] : [595.28, 841.89];

    // JPEG-поток страницы: качество 0.92 — компромисс размера и чёткости линий.
    const dataUrl = page.canvas.toDataURL('image/jpeg', 0.92);
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const bin = atob(base64);
    const jpeg = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) jpeg[k] = bin.charCodeAt(k);

    writeObj(pageNum, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] ` +
      `/Resources << /XObject << /Im0 ${imgNum} 0 R >> >> /Contents ${contentNum} 0 R >>`);
    writeObj(imgNum,
      `<< /Type /XObject /Subtype /Image /Width ${page.canvas.width} /Height ${page.canvas.height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`,
      jpeg);

    // Контент страницы: изображение растянуто на весь лист.
    const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    writeObj(contentNum, `<< /Length ${content.length} >>`, content);
  });

  // Таблица xref: объект 0 — свободный, далее смещения всех объектов.
  const total = 2 + list.length * 3;
  const xrefOffset = size;
  let xref = `xref\n0 ${total + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= total; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  push(xref);
  push(`trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return new Blob(parts, { type: 'application/pdf' });
}

/** Одиночная страница — тонкая обёртка над многостраничным генератором. */
function canvasToPdfBlob(canvas, isLandscape) {
  return canvasesToPdfBlob([{ canvas, isLandscape }]);
}

/** Скачивание Blob через временную ссылку. */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── Разовая рукописная подпись (нигде не сохраняется) ────────────────────────

// Логический размер поля подписи; canvas масштабируется по devicePixelRatio.
const SIGN_W = 360;
const SIGN_H = 110;
// Цвет росчерка и толщина линии.
const SIGN_COLOR = '#111111';
const SIGN_LINE = 2.5;

/**
 * Поле для разовой рукописной подписи пальцем/мышкой.
 * Данные живут только в canvas: ни localStorage, ни sessionStorage не используются.
 * Возвращает { clear, isEmpty, getCanvas }.
 */
export function createSignaturePad(canvas, clearBtn) {
  if (!canvas) {
    return { clear() {}, isEmpty: () => true, getCanvas: () => null };
  }
  const g = canvas.getContext('2d');
  let drawing = false;
  let last = null;
  let dirty = false;

  /** Настройка буфера под devicePixelRatio и параметров линии. */
  function setup() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(SIGN_W * dpr);
    canvas.height = Math.round(SIGN_H * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.lineWidth = SIGN_LINE;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.strokeStyle = SIGN_COLOR;
  }

  /** Полная очистка поля (при открытии/закрытии окна и после экспорта). */
  function clear() {
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.restore();
    drawing = false;
    last = null;
    dirty = false;
  }

  /** Координаты указателя в логической системе поля подписи. */
  function pos(e) {
    const r = canvas.getBoundingClientRect();
    const sx = r.width ? SIGN_W / r.width : 1;
    const sy = r.height ? SIGN_H / r.height : 1;
    return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy };
  }

  /** Точка от одиночного тапа — чтобы «точка» тоже считалась росчерком. */
  function dot(p) {
    g.beginPath();
    g.arc(p.x, p.y, SIGN_LINE / 2, 0, Math.PI * 2);
    g.fillStyle = SIGN_COLOR;
    g.fill();
  }

  canvas.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    drawing = true;
    dirty = true;
    last = pos(e);
    dot(last);
    try { canvas.setPointerCapture(e.pointerId); } catch { /* не критично */ }
  });

  canvas.addEventListener('pointermove', e => {
    if (!drawing) return;
    e.preventDefault();
    const p = pos(e);
    g.beginPath();
    g.moveTo(last.x, last.y);
    g.lineTo(p.x, p.y);
    g.stroke();
    last = p;
  });

  function endStroke(e) {
    if (!drawing) return;
    drawing = false;
    last = null;
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* не критично */ }
  }
  canvas.addEventListener('pointerup', endStroke);
  canvas.addEventListener('pointercancel', endStroke);

  if (clearBtn) clearBtn.addEventListener('click', clear);

  setup();
  clear();

  /** Пустое ли поле: проверяем реальные пиксели (росчерк мог быть стёрт). */
  function isEmpty() {
    if (!dirty) return true;
    const w = canvas.width, h = canvas.height;
    if (!w || !h) return true;
    const data = g.getImageData(0, 0, w, h).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 8) return false;
    }
    return true;
  }

  return {
    clear,
    isEmpty,
    /** Canvas подписи или null, если ничего не нарисовано. */
    getCanvas: () => (isEmpty() ? null : canvas),
  };
}

/**
 * Наложение подписи на горизонтальную линию подписи листа.
 * Росчерк обрезается по bounding box ненулевой альфы и вписывается
 * по центру линии с сохранением пропорций, слегка перекрывая её снизу.
 */
export function drawSignatureImage(g, sigCanvas, xStart, xEnd, yLine, maxH = 92) {
  if (!sigCanvas) return;
  const sw = sigCanvas.width, sh = sigCanvas.height;
  if (!sw || !sh) return;
  const src = sigCanvas.getContext('2d').getImageData(0, 0, sw, sh);
  const data = src.data;

  // Обрезка пустых полей: bounding box пикселей с ненулевой альфой.
  let minX = sw, minY = sh, maxX = -1, maxY = -1;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      if (data[(y * sw + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return;

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;

  // Целевая высота росчерка и доступная ширина между текстами строки.
  // По умолчанию 92 px — подпись крупная на печати; штамп листа передаёт
  // свою высоту, чтобы росчерк не выходил за пределы основной надписи.
  const maxW = Math.max(20, (xEnd - xStart) - 16);
  const scale = Math.min(maxH / bh, maxW / bw);
  const dw = bw * scale;
  const dh = bh * scale;

  // Центр по горизонтали; по вертикали — чуть выше линии, низ росчерка
  // заходит за линию (как живая подпись на бумаге). Коэффициент 0.65
  // слегка опускает базовую линию, чтобы увеличенный росчерк не наезжал
  // на верхнюю границу рамки или блок легенды.
  const dx = (xStart + xEnd) / 2 - dw / 2;
  const dy = yLine - dh * 0.65;

  g.save();
  g.drawImage(sigCanvas, minX, minY, bw, bh, dx, dy, dw, dh);
  g.restore();
}

// ── Модал настроек экспорта ──────────────────────────────────────────────────

export function createPlanExport({ state, r2, onInfo }) {
  appState = state;
  appR2 = r2;

  const modal = document.getElementById('planExportModal');
  const selFormat = document.getElementById('planFormat');
  const selOrientation = document.getElementById('planOrientation');
  const selArea = document.getElementById('planArea');
  const inpAuthor = document.getElementById('planAuthor');
  const btnDownload = document.getElementById('planDownload');
  const btnCancel = document.getElementById('planCancel');
  const backdrop = modal.querySelector('.modal-backdrop');

  // Разовая рукописная подпись: только в памяти canvas, нигде не сохраняется.
  const signaturePad = createSignaturePad(
    document.getElementById('planSignature'),
    document.getElementById('planSignatureClear')
  );

  function open() {
    // Исполнитель — тот же ключ, что и в модале разреза.
    inpAuthor.value = localStorage.getItem(AUTHOR_KEY) || '';
    signaturePad.clear();
    modal.hidden = false;
  }

  function close() {
    signaturePad.clear();
    modal.hidden = true;
  }

  function doExport() {
    const format = selFormat.value === 'pdf' ? 'pdf' : 'png';
    const orientation = selOrientation.value === 'landscape' ? 'landscape' : 'portrait';
    const areaMode = selArea.value === 'view' ? 'view' : 'all';
    const author = inpAuthor.value.trim();

    localStorage.setItem(AUTHOR_KEY, author);

    if (!visibleDataLayers().length && !visiblePdfLayers().length) {
      if (onInfo) onInfo('Нет видимых слоёв для экспорта плана');
      return;
    }

    // Подпись передаётся в рендер листа; null — если ничего не нарисовано.
    const sheet = renderSheet({
      orientation, areaMode, author,
      signatureCanvas: signaturePad.getCanvas(),
    });

    if (format === 'pdf') {
      downloadBlob(canvasToPdfBlob(sheet, orientation === 'landscape'), 'plan_bvr.pdf');
    } else {
      sheet.toBlob(blob => {
        if (blob) downloadBlob(blob, 'plan_bvr.png');
      }, 'image/png');
    }

    // После экспорта подпись больше не нужна.
    signaturePad.clear();
    close();
  }

  btnDownload.addEventListener('click', doExport);
  btnCancel.addEventListener('click', close);
  backdrop.addEventListener('click', close);

  document.addEventListener('keydown', e => {
    if (modal.hidden) return;
    if (e.key === 'Escape') close();
  });

  // renderSheet — публичный рендер листа плана для пакетного экспорта из section.js.
  return { open, close, renderSheet: renderPlanSheet };
}
