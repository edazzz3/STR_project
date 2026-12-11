// Экспорт плана БВР на лист А4 (PNG / PDF) — офлайн, без сторонних библиотек.
// Лист рисуется в offscreen-canvas в листовых пикселях (200 DPI), затем
// сохраняется как PNG либо упаковывается в минимальный PDF 1.4 через JPEG.
import { STYLES } from '../parsers/strParser.js';
import { loadSurvey } from '../surveyStore.js';

// ── Лист А4 (200 DPI) ────────────────────────────────────────────────────────
const SHEETS = {
  portrait: { w: 1654, h: 2339 },
  landscape: { w: 2339, h: 1654 },
};

// Поля чертёжной рамки: слева больше — под подшивку листа.
const MARGIN = { left: 120, top: 50, right: 50, bottom: 50 };

// Фиксированное увеличение логического рендера: шрифты и линии чётче на печати.
const K = 2.2;

// Нижняя полоса листа: под строку «Выполнил» и блок легенды.
const SIGN_BAND = 95;     // план обрезается на frameBottom − 95
const LEGEND_GAP = 110;   // нижний край легенды — frameBottom − 110
const LEGEND_H = 44 + 50 + 3 * 44;   // высота блока «Условные обозначения»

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
 * Камера «Весь блок»: вписываем габарит скважин в логическую область 1:1.
 * Снизу добавляем запас под блок «Условные обозначения», который перекрывает
 * нижнюю полосу плана, — иначе крайние нижние скважины уйдут под рамку.
 */
function blockCamera(area) {
  const b = collectWellBounds() || collectAllBounds();
  if (!b) return null;

  const lw = area.w / K;
  const lh = area.h / K;

  // Перекрытие плана легендой в листовых пикселях → в логических.
  // План обрезан на frameBottom − SIGN_BAND, верх легенды — frameBottom − LEGEND_GAP − LEGEND_H.
  const overlapSheet = Math.max(0, LEGEND_GAP + LEGEND_H - SIGN_BAND);
  const overlapLogical = Math.min(lh * 0.35, overlapSheet / K);

  // Запас снизу зависит от масштаба, а масштаб — от запаса: две итерации
  // дают устойчивое решение (сходится быстро, т.к. поправка мала).
  let minY = b.minY;
  let s = 1;
  for (let k = 0; k < 2; k++) {
    const rangeX = Math.max(1e-6, b.maxX - b.minX);
    const rangeY = Math.max(1e-6, b.maxY - minY);
    s = Math.min(lw / rangeX, lh / rangeY);
    minY = b.minY - overlapLogical / Math.max(1e-6, s);
  }

  return { cx: (b.minX + b.maxX) / 2, cy: (minY + b.maxY) / 2, s };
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

/** Слой .str/.txt: линии, стволы скважин и точки (устья). */
function drawDataLayer(g, L, X, Y) {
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

// ── Легенда и строка «Выполнил» ──────────────────────────────────────────────

/**
 * Блок «Условные обозначения»: белая непрозрачная подложка в левом нижнем
 * углу рамки, чтобы план под ним не просвечивал.
 * Ровно три строки: проектная глубина, фактическая глубина, фактический угол.
 */
function drawLegend(g, x, y, w, h) {
  const PAD = 22;
  g.save();

  // Белая заливка — план под легендой не виден.
  g.fillStyle = WHITE;
  g.fillRect(x, y, w, h);

  g.strokeStyle = BLACK;
  g.lineWidth = 2;
  g.strokeRect(x, y, w, h);

  g.fillStyle = BLACK;
  g.font = 'bold 30px sans-serif';
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  g.fillText('Условные обозначения', x + PAD, y + PAD + 26);

  const titleBottom = y + PAD + 26 + 14;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(x + PAD, titleBottom);
  g.lineTo(x + w - PAD, titleBottom);
  g.stroke();

  // Три строки: образец цифр слева, пояснение справа.
  const rows = [
    { sample: '9.3', color: RED, text: 'Проектная глубина скважины' },
    { sample: '8.0', color: BLUE, text: 'Фактическая глубина скважины' },
    { sample: '74°', color: BLACK, text: 'Фактический угол скважины' },
  ];

  const rowsTop = titleBottom + 10;
  const rowH = (y + h - PAD - rowsTop) / rows.length;
  const sx = x + PAD;
  const sw = 120;
  const tx = sx + sw + 30;

  g.textBaseline = 'middle';

  rows.forEach((r, i) => {
    const cy = rowsTop + rowH * (i + 0.5);

    // Образец — полужирные цифры в цвете строки.
    g.font = 'bold 26px sans-serif';
    g.textAlign = 'left';
    g.fillStyle = r.color;
    g.fillText(r.sample, sx, cy);

    // Пояснение — чёрным, обычным начертанием.
    g.font = '26px sans-serif';
    g.fillStyle = BLACK;
    g.fillText(r.text, tx, cy);
  });

  g.restore();
}

/**
 * Заголовок «Блок: <название>» в верхней левой части чертёжной рамки.
 * Чёрный полужирный шрифт с плотной белой обводкой (lineWidth = 4) — текст
 * читается даже поверх линий контура карьера.
 */
function drawBlockTitle(g, x, y, name) {
  const text = name ? `Блок: ${name}` : '';
  if (!text) return;
  g.save();
  g.font = 'bold 30px sans-serif';
  g.textAlign = 'left';
  g.textBaseline = 'top';
  g.lineJoin = 'round';
  g.lineWidth = 4;
  g.strokeStyle = WHITE;
  g.strokeText(text, x, y);
  g.fillStyle = BLACK;
  g.fillText(text, x, y);
  g.restore();
}

/**
 * Строка «Выполнил: уч. маркшейдер … Фамилия И.О.» в нижней полосе рамки.
 * signatureCanvas — необязательный canvas рукописной подписи (null — пустая линия).
 */
function drawSignature(g, frameLeft, frameRight, frameBottom, author, signatureCanvas) {
  const padX = 30;
  const signY = frameBottom - 30;
  const authorText = (author || '').trim();

  g.save();
  g.fillStyle = BLACK;
  g.strokeStyle = BLACK;
  g.font = '600 34px sans-serif';
  g.textBaseline = 'alphabetic';

  const signLabel = 'Выполнил: уч. маркшейдер';
  g.textAlign = 'left';
  g.fillText(signLabel, frameLeft + padX, signY);
  const labelW = g.measureText(signLabel).width;

  let authorW = 0;
  if (authorText) {
    g.textAlign = 'right';
    g.fillText(authorText, frameRight - padX, signY);
    authorW = g.measureText(authorText).width;
  }

  // Линия для подписи между текстами.
  const xStart = frameLeft + padX + labelW + 24;
  const xEnd = authorText ? (frameRight - padX - authorW - 24) : (frameRight - padX);
  const yLine = signY + 4;
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(xStart, yLine);
  g.lineTo(xEnd, yLine);
  g.stroke();

  // Рукописная подпись поверх линии (если пользователь что-то нарисовал).
  drawSignatureImage(g, signatureCanvas, xStart, xEnd, yLine);
  g.restore();
}

// ── Сборка листа ─────────────────────────────────────────────────────────────

/**
 * Отрисовка листа А4: рамка, план, легенда, строка «Выполнил».
 * signatureCanvas — необязательный canvas подписи (для пакетного PDF в итерации 3).
 */
function renderSheet({ orientation, areaMode, author, signatureCanvas = null }) {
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

  const frameLeft = MARGIN.left;
  const frameTop = MARGIN.top;
  const frameRight = sheet.w - MARGIN.right;
  const frameBottom = sheet.h - MARGIN.bottom;
  const frameW = frameRight - frameLeft;
  const frameH = frameBottom - frameTop;

  // Чертёжная рамка.
  g.strokeStyle = BLACK;
  g.lineWidth = 2;
  g.strokeRect(frameLeft, frameTop, frameW, frameH);

  // Область плана: вся ширина внутри рамки до frameBottom − 95.
  const planArea = {
    x: frameLeft,
    y: frameTop,
    w: frameW,
    h: (frameBottom - SIGN_BAND) - frameTop,
  };

  const cam = areaMode === 'view' ? viewCamera(planArea) : blockCamera(planArea);
  if (cam) drawPlan(g, planArea, cam);

  // Заголовок блока — имя слоя со скважинами, в верхней левой части рамки.
  drawBlockTitle(g, frameLeft + 24, frameTop + 36, findBlockName());

  // Легенда в левом нижнем углу, нижний край — frameBottom − 110.
  // Всегда ровно три строки (проект / факт глубина / факт угол).
  const legendW = Math.min(780, frameW - 40);
  const legendBottom = frameBottom - LEGEND_GAP;
  drawLegend(g, frameLeft, legendBottom - LEGEND_H, legendW, LEGEND_H);

  // Строка «Выполнил» + рукописная подпись.
  drawSignature(g, frameLeft, frameRight, frameBottom, author, signatureCanvas);

  return out;
}

/**
 * Публичный рендер листа плана: возвращает готовый canvas А4 с подписью.
 * Используется модалом разреза для пакетного экспорта (план + разрезы).
 */
export function renderPlanSheet({ orientation, areaMode, author, signatureCanvas = null }) {
  return renderSheet({ orientation, areaMode, author, signatureCanvas });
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
export function drawSignatureImage(g, sigCanvas, xStart, xEnd, yLine) {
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
  // Высота увеличена в 2 раза (46 → 92 px) — подпись крупнее на печати.
  const maxH = 92;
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
