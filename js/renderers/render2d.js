// 2D-рендер на canvas: слои PDF (снизу), затем STR и TXT (сверху). Камера, pick, измерения.
// Жесты и зум — в ./input.js
import { STYLES, DEFAULT_STYLE, ensureLiteGeometry, getStrPoint, buildGroupDrillFlags } from '../parsers/strParser.js';
import { worldToPdf } from '../parsers/pdfOverlay.js';
import { createInput } from './input.js';
import { createRender2dWebgl } from '../render2dWebgl.js';
import { setPerfWebglBuf, setPerfGesture } from '../perfDiag.js';

const FONT = '"Times New Roman", Times, serif';
const TXT_STYLE = { kind: 'points', color: '#d02020', size: 3 };
const TXT_LINE_STYLE = { kind: 'line', color: '#d02020', width: 2 };
const TXT_VB_STYLE = { kind: 'line', color: '#000000', width: 2 };
const TXT_NB_STYLE = { kind: 'line', color: '#000000', width: 1 };
const TXT_OTM_STYLE = { kind: 'points', color: '#808080', size: 1 };
const HL_COLOR_LIGHT = 'rgba(0, 120, 255, 0.7)';
const HL_COLOR_DARK = 'rgba(96, 165, 250, 0.9)';
const HL_EXTRA = 4;
const MS_COLOR = '#ff8800';
const MS_ARROW_LEN = 10;
const MS_ARROW_HALF = 4;
// Отсечение по экрану: запас в пикселях вокруг видимой области (чтобы не «мигали» края).
const VIEW_PAD = 48;
// Минимальный средний экранный шаг между точками, при котором ещё рисуем подписи.
const LABEL_MIN_SPACING = 14;
// Ограничение DPR: на мобильных (DPR 3–4) это в разы снижает число пикселей без потери чёткости.
const MAX_DPR = 1.5;
// В lite-режиме DPR жёстко ограничен 1 — вдвое меньше пикселей на мобильных GPU.
const LITE_DPR = 1;
// Порог пропуска микро-отрезков (screen-space decimation), px.
const DECIM_PX = 1.5;
// В lite-режиме шаг грубее (6 px) — заметно меньше вершин на мобильном GPU.
const LITE_DECIM_PX = 6;
// В lite-режиме подписи не рисуем, пока масштаб мельче 5 px/м (текст — самый дорогой этап).
const LITE_LABEL_MIN_SCALE = 5;
// В lite-режиме стринг, занимающий на экране < 5 px по обеим осям, не рисуем вовсе.
const LITE_MIN_STR_PX = 5;
// Максимум отрезков в одном Path перед принудительным stroke().
// Один гигантский путь вызывает многосекундный зависон при растеризации
// на мобильных GPU (PowerVR / Skia), поэтому батч режется на чанки.
const STROKE_CHUNK = 500;
// Общий пустой массив D-полей для плоских точек без данных.
const EMPTY_D = [];

const fmtZ = z => String(Number((+z).toFixed(3)));
const fmtShort = v => {
  const n = +v;
  if (!Number.isFinite(n)) return String(v);
  return String(Number(n.toFixed(3)));
};
const fmtRound1 = v => {
  const n = +v;
  if (!Number.isFinite(n)) return String(v);
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
};
const fmtDist = d => d.toFixed(3) + ' м';

/** Адаптирует цвет под тёмную тему: тёмные цвета → светлые. */
function adaptColor(c, theme) {
  if (theme !== 'dark') return c;
  if (!c) return c;
  const hex = c.startsWith('#') ? c : '#' + c;
  if (hex.length === 7) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (lum < 0.35) return '#e2e8f0';
  }
  return c;
}

function fieldValue(p, key, round) {
  if (!key) return '';
  if (key === 'z') {
    if (p.z == null || !Number.isFinite(+p.z)) return '';
    return round ? fmtRound1(p.z) : fmtZ(p.z);
  }
  const m = /^d(\d+)$/.exec(key);
  if (m) {
    const v = p.d[+m[1] - 1];
    if (v == null || v === '') return '';
    return round ? fmtRound1(v) : fmtShort(v);
  }
  return '';
}

export function createRender2d({
  canvas: cv,
  getLayers,
  getLabelConfig,
  getHiddenStreams,
  getTheme,
  getLiteMode,
  onInfo,
  onTap,
  onSectionLine,
}) {
  const ctx = cv.getContext('2d');
  // WebGL-слой под 2D-канвасом: линии, стволы скважин и точки.
  // Если WebGL недоступен — webgl === null, работает запасной Canvas 2D.
  const webglCanvas = document.getElementById('canvas2dWebgl');
  // Ключ актуальности буферов WebGL: пересобираем только при изменении данных/слоёв/темы/liteMode.
  let webglKey = '';
  let dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  const view = { s: 1, cx: 0, cy: 0, ox: 0, oy: 0 };
  let enabled = true;
  let highlighted = null;
  // Есть ли на верхнем 2D-канвасе контент (PDF/подписи/подсветка/измерение/разрез).
  // Если нет — CSS-transform не применяем, а на завершении жеста достаточно кадра WebGL.
  let overlayHasContent = false;

  // Быстрый путь жеста: во время движения двигаем канвас аппаратным CSS-transform,
  // а векторы перерисовываем один раз после остановки.
  let baseCam = null;       // состояние камеры, фактически нарисованное на канвасе
  let transformed = false;  // был ли применён CSS-transform
  let wheelTimer = 0;       // debounce для зума колесом

  let measureActive = false;
  let measureP1 = null;
  let measureP2 = null;

  // Режим выбора линии разреза A–B (произвольный разрез по двум точкам).
  let sectionLineActive = false;
  let secP1 = null;
  let secP2 = null;

  const themeNow = () => (getTheme ? getTheme() : 'light');
  const hiddenNow = () => (getHiddenStreams ? getHiddenStreams() : null);
  const liteNow = () => (getLiteMode ? getLiteMode() : false);
  // WebGL-слой создаётся после liteNow: в lite-режиме antialias отключаем (экономия GPU).
  const webgl = createRender2dWebgl(webglCanvas, { antialias: !liteNow() });

  // Защита от повторного рендера: несколько синхронных render() за один тик
  // схлопываются в один кадр через requestAnimationFrame.
  let render2dPending = false;
  // Флаг отложенного кадра WebGL: не рисуем чаще одного раза за кадр.
  let webglFramePending = false;

  // Замеры жеста для диагностической панели (perfDiag).
  let gestureFrames = [];   // интервалы dt между кадрами WebGL (без первого кадра)
  let gestureWglSum = 0;    // суммарное время webgl.render() за жест
  let gestureWglCount = 0;  // число замеренных кадров WebGL
  let prevFrameTime = 0;    // время предыдущего кадра WebGL
  let lastRenderNowMs = 0;  // длительность последнего renderNow()

  // Текущий предел DPR: в lite-режиме — 1, иначе MAX_DPR.
  const maxDpr = () => (liteNow() ? LITE_DPR : MAX_DPR);

  /**
   * Синхронизирует размер буфера канваса с текущим DPR.
   * В lite-режиме DPR = 1 (вдвое меньше пикселей), при выходе — обратно.
   * Меняет cv.width/height только при реальном изменении, чтобы не сбрасывать
   * контекст на каждом кадре.
   */
  function syncDpr() {
    const want = Math.min(window.devicePixelRatio || 1, maxDpr());
    const w = Math.round(innerWidth * want);
    const h = Math.round(innerHeight * want);
    const wglOk = !webglCanvas || (webglCanvas.width === w && webglCanvas.height === h);
    if (want === dpr && cv.width === w && cv.height === h && wglOk) return;
    dpr = want;
    cv.width = w;
    cv.height = h;
    cv.style.width = innerWidth + 'px';
    cv.style.height = innerHeight + 'px';
    // Синхронно держим размер WebGL-слоя: он должен совпадать с 2D-канвасом.
    if (webglCanvas) {
      webglCanvas.width = w;
      webglCanvas.height = h;
      webglCanvas.style.width = innerWidth + 'px';
      webglCanvas.style.height = innerHeight + 'px';
    }
  }

  // В lite-режиме не трогаем текстовые DOM-элементы (статус-строку) на каждом
  // pointermove/touchmove — откладываем обновление до отпускания пальца.
  let gestureActive = false;
  let pendingInfo = null;
  // Начало жеста: помечаем, что идёт движение (для отложенного обновления статуса).
  function beginGesture() {
    if (!gestureActive) {
      gestureActive = true;
      // Новый жест — сбрасываем накопленные замеры кадров.
      gestureFrames = [];
      gestureWglSum = 0;
      gestureWglCount = 0;
      prevFrameTime = 0;
    }
  }
  function info(msg) {
    if (liteNow() && gestureActive) { pendingInfo = msg; return; }
    onInfo(msg);
  }
  function flushInfo() {
    if (pendingInfo == null) return;
    const m = pendingInfo;
    pendingInfo = null;
    onInfo(m);
  }

  const allLayers = () => getLayers() || [];
  const pdfLayers = () => allLayers().filter(L => L.kind === 'pdf' && L.visible && L.affine);
  const dataLayers = () => allLayers().filter(L => (L.kind === 'str' || L.kind === 'txt') && L.visible);

  /**
   * Ключ актуальности WebGL-буферов. Меняется при изменении состава видимых
   * слоёв, скрытых стрингов, темы, lite-режима и DPR — тогда буферы пересобираются.
   * На сдвиге камеры ключ не меняется, поэтому updateBuffers не вызывается.
   */
  function webglDataKey() {
    const parts = [];
    for (const L of allLayers()) {
      if (!L.visible) continue;
      if (L.kind !== 'str' && L.kind !== 'txt') continue;
      // Флаг блокировки входит в ключ: на locked-слое скрытые стринги показываются,
      // поэтому при блокировке/разблокировке буферы WebGL должны пересобраться.
      const ptN = L.ptCount ?? (L.pts ? L.pts.length : 0);
      const grN = L.groupCount ?? (L.groups ? L.groups.length : 0);
      parts.push(L.id + ':' + (L.locked ? 1 : 0) + ':' + ptN + ':' + grN);
    }
    const hidden = hiddenNow();
    const hs = hidden && hidden.size ? Array.from(hidden).sort().join(',') : '';
    return parts.join('|') + '#' + hs + '#' + themeNow() + '#' + (liteNow() ? 1 : 0) + '#' + dpr;
  }

  /** Скрыт ли стринг g в слое L? На заблокированных слоях — никогда. */
  function isStreamHidden(g, L) {
    if (L.locked) return false;
    const hidden = hiddenNow();
    if (!hidden || !hidden.size) return false;
    return hidden.has(String(g.id));
  }

  /** Индексы скрытых точек слоя L (для pick / bounds). */
  function hiddenPtIdx(L) {
    const set = new Set();
    if (L.locked) return set;
    const hidden = hiddenNow();
    if (!hidden || !hidden.size) return set;
    for (const g of L.groups) {
      if (hidden.has(String(g.id))) for (const i of g.idx) set.add(i);
    }
    return set;
  }

  function styleFor(g) {
    let st;
    if (STYLES[g.id]) {
      st = STYLES[g.id];
    } else {
      // Всё, что не в STYLES (zav, txt, произвольные описания) — как TXT
      st = g.kind === 'line' ? TXT_LINE_STYLE : TXT_STYLE;
    }
    // Если группа — points, но стиль от стринга «line» (одиночная точка vb/nb),
    // рисуем точками того же цвета.
    if (g.kind === 'points' && st.kind === 'line') {
    // width используется для толщины линии; при показе точкой
    // масштабируем её в размер (VB width=2 → size=3, NB width=1 → size=2)
    st = { kind: 'points', color: st.color, size: 1 + (st.width || 1) };
}
    
    const theme = themeNow();
    if (theme === 'dark' && st.color) {
      return { ...st, color: adaptColor(st.color, theme) };
    }
    return st;
  }

  const labelsFor = (p, g, hasLine) => {
    const cfg = (getLabelConfig() || {})[p.id];
    if (cfg) return { fields: cfg.fields || [], round: !!cfg.round };
    const st = STYLES[p.id];
    if (st && st.labelField) return { fields: [st.labelField], round: false };
    if (p.id === 'txt') {
      if (g && g.code) return { fields: [], round: false };
      if (hasLine) return { fields: [], round: false };
      return { fields: ['d1'], round: false };
    }
    return { fields: [], round: false };
  };

  /** Видимая область экрана в мировых координатах (с запасом VIEW_PAD px). */
  function viewBounds() {
    const a = toWorld(-VIEW_PAD, -VIEW_PAD);
    const b = toWorld(innerWidth + VIEW_PAD, innerHeight + VIEW_PAD);
    return {
      minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x),
      minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y),
    };
  }

  /** Пересекается ли bbox с видимой областью vb? */
  function bboxIntersects(b, vb) {
    if (!b) return false;
    return !(b.maxX < vb.minX || b.minX > vb.maxX || b.maxY < vb.minY || b.minY > vb.maxY);
  }

  /**
   * Ленивый расчёт bbox слоя и его стрингов, если парсер его не сохранил
   * (например, .txt). Результат кэшируется на объектах слоя/группы.
   */
  function ensureLayerBbox(L) {
    // Плоский .str: bbox посчитан парсером.
    if (L.flat) return L.bbox;
    if (L.bbox !== undefined) return L.bbox;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const g of L.groups) {
      if (!g.bbox) {
        let gminX = Infinity, gmaxX = -Infinity, gminY = -Infinity, gmaxY = -Infinity;
        for (const i of g.idx) {
          const p = L.pts[i];
          if (!p) continue;
          if (p.x < gminX) gminX = p.x;
          if (p.x > gmaxX) gmaxX = p.x;
          if (p.y < gminY) gminY = p.y;
          if (p.y > gmaxY) gmaxY = p.y;
          if (p.drill) {
            const e = p.drill.end;
            if (e.x < gminX) gminX = e.x;
            if (e.x > gmaxX) gmaxX = e.x;
            if (e.y < gminY) gminY = e.y;
            if (e.y > gmaxY) gmaxY = e.y;
          }
        }
        if (gminX !== Infinity) g.bbox = { minX: gminX, maxX: gmaxX, minY: gminY, maxY: gmaxY };
      }
      const b = g.bbox;
      if (!b) continue;
      if (b.minX < minX) minX = b.minX;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    L.bbox = minX === Infinity ? null : { minX, maxX, minY, maxY };
    return L.bbox;
  }

  /**
   * Оценка плотности подписей: средний экранный шаг между точками слоя.
   * Если он меньше LABEL_MIN_SPACING, подписи накладываются — текст не рисуем.
   */
  function labelsTooDense(L) {
    const b = L.bbox;
    const n = L.ptCount ?? (L.pts ? L.pts.length : 0);
    if (!b || n < 2) return false;
    const span = Math.max((b.maxX - b.minX) * view.s, (b.maxY - b.minY) * view.s);
    const spacing = span / Math.sqrt(n);
    return spacing < LABEL_MIN_SPACING;
  }

  function resize() {
    // DPR пересчитываем при каждом изменении размера (с учётом lite-режима).
    syncDpr();
    render();
  }

  function bounds() {
    let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
    for (const L of dataLayers()) {
      // Плоский .str: границы по bbox стрингов, без перебора всех точек.
      if (L.flat) {
        const gb = L.groupBboxes;
        for (let g = 0; g < L.groupCount; g++) {
          if (isStreamHidden({ id: L.groupIds[g] }, L)) continue;
          const o = g * 4;
          if (gb[o] < mnx) mnx = gb[o];
          if (gb[o + 1] > mxx) mxx = gb[o + 1];
          if (gb[o + 2] < mny) mny = gb[o + 2];
          if (gb[o + 3] > mxy) mxy = gb[o + 3];
        }
        continue;
      }
      const skip = hiddenPtIdx(L);
      for (let i = 0; i < L.pts.length; i++) {
        if (skip.has(i)) continue;
        const p = L.pts[i];
        mnx = Math.min(mnx, p.x); mxx = Math.max(mxx, p.x);
        mny = Math.min(mny, p.y); mxy = Math.max(mxy, p.y);
      }
    }
    // .dtm отображается только в 3D, поэтому в границы 2D не входит.
    if (mnx === Infinity) return null;
    return { minX: mnx, maxX: mxx, minY: mny, maxY: mxy };
  }

  function fit() {
    let b = bounds();
    const pdfs = pdfLayers();
    if (!b && pdfs.length) {
      let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
      for (const pdf of pdfs) {
        const T = pdf.affine, xs = [], ys = [];
        for (const [u, v] of [[0, 0], [pdf.width, 0], [0, pdf.height], [pdf.width, pdf.height]]) {
          xs.push(T.a * u + T.b * v + T.e); ys.push(T.c * u + T.d * v + T.f);
        }
        mnx = Math.min(mnx, ...xs); mxx = Math.max(mxx, ...xs);
        mny = Math.min(mny, ...ys); mxy = Math.max(mxy, ...ys);
      }
      if (mnx !== Infinity) b = { minX: mnx, maxX: mxx, minY: mny, maxY: mxy };
    }
    if (!b) return;
    view.cx = (b.minX + b.maxX) / 2;
    view.cy = (b.minY + b.maxY) / 2;
    view.ox = 0; view.oy = 0;
    const rx = (b.maxX - b.minX) || 1, ry = (b.maxY - b.minY) || 1;
    view.s = Math.min(innerWidth * 0.9 / rx, innerHeight * 0.7 / ry);
  }

  function toScreen(p) {
    return [
      (p.x - view.cx) * view.s + innerWidth / 2 + view.ox,
      innerHeight / 2 - (p.y - view.cy) * view.s + view.oy
    ];
  }

  function toWorld(sx, sy) {
    return {
      x: (sx - innerWidth / 2 - view.ox) / view.s + view.cx,
      y: (innerHeight / 2 + view.oy - sy) / view.s + view.cy
    };
  }

  function screenToPdf(sx, sy, pdfLayer) {
    if (!pdfLayer || !pdfLayer.affine) return null;
    const w = toWorld(sx, sy);
    return worldToPdf(pdfLayer.affine, w.x, w.y);
  }

  /** Запоминает состояние камеры, которое сейчас нарисовано на канвасе. */
  function captureBase() {
    if (baseCam) return;
    baseCam = { s: view.s, cx: view.cx, cy: view.cy, ox: view.ox, oy: view.oy };
    transformed = false;
  }

  /**
   * Применяет к канвасу аппаратный CSS-transform, соответствующий текущей камере.
   * Формулы выведены из toScreen(): S1(p) = k * S0(p) + t, где k = s1 / s0.
   * Это гарантирует, что карта движется точно за пальцем, а зум идёт к точке под курсором.
   */
  function applyTransform() {
    if (!baseCam) return;
    const k = view.s / baseCam.s;
    const W = innerWidth, H = innerHeight;
    const tx = (baseCam.cx - view.cx) * view.s + W / 2 + view.ox - k * (W / 2 + baseCam.ox);
    const ty = (view.cy - baseCam.cy) * view.s + H / 2 + view.oy - k * (H / 2 + baseCam.oy);
    // Верхний прозрачный 2D-канвас двигаем CSS-transform только если на нём есть контент.
    // Пустой канвас не трогаем — это экономит композитинг на каждом кадре жеста.
    const useWebgl = !!webgl && pdfLayers().length === 0;
    if (!useWebgl || overlayHasContent) {
      cv.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${k})`;
    }
    // WebGL-слой НЕ масштабируем через CSS (иначе линии «мылятся»):
    // перерисовываем его на GPU в реальном времени, не чаще раза за кадр.
    scheduleWebglFrame();
    transformed = true;
  }

  /** Сбрасывает CSS-transform и делает одну чёткую перерисовку (если она нужна). */
  function commitTransform() {
    if (!baseCam) return;
    const tCommit0 = performance.now();
    const needDraw = transformed;
    baseCam = null;
    transformed = false;
    cv.style.transform = '';
    const useWebgl = !!webgl && pdfLayers().length === 0;
    if (needDraw) {
      if (useWebgl && !overlayHasContent) {
        // Верхний 2D-канвас пуст — достаточно одного кадра WebGL без полного renderNow().
        const bgHex = themeNow() === 'dark' ? '#0f172a' : '#f4f6f8';
        const tWgl0 = performance.now();
        webgl.render(view, innerWidth, innerHeight, dpr, bgHex);
        gestureWglSum += performance.now() - tWgl0;
        gestureWglCount++;
        lastRenderNowMs = performance.now() - tCommit0;
      } else {
        // Одна перерисовка на завершение жеста (render() схлопывает повторы в один кадр).
        // Она же синхронно обновляет WebGL-слой.
        render();
      }
    }
    // Жест завершён — можно обновить отложенные текстовые данные.
    gestureActive = false;
    flushInfo();

    // Замер завершения жеста: JS-время renderNow() и реальный кадр через rAF.
    // render() планирует renderNow() в rAF, зарегистрированном раньше нашего,
    // поэтому к моменту этого колбэка lastRenderNowMs уже актуален.
    requestAnimationFrame(() => {
      const endRafMs = performance.now() - tCommit0;
      const endJsMs = lastRenderNowMs;
      // fps/avg/max по интервалам кадров WebGL за жест.
      const frames = gestureFrames;
      let avgMs = 0, maxMs = 0, fps = 0;
      if (frames.length) {
        let sum = 0;
        for (const dt of frames) { sum += dt; if (dt > maxMs) maxMs = dt; }
        avgMs = sum / frames.length;
        fps = avgMs > 0 ? Math.round(1000 / avgMs) : 0;
      }
      const wglMs = gestureWglCount ? gestureWglSum / gestureWglCount : 0;
      setPerfGesture({ fps, avgMs, maxMs, wglMs, endJsMs, endRafMs });
    });
  }

  function drawPdfLayer(L) {
    if (!L.affine) return;
    const T = L.affine, s = view.s;
    const tx = s * (T.e - view.cx) + innerWidth / 2 + view.ox;
    const ty = innerHeight / 2 + view.oy - s * (T.f - view.cy);
    ctx.save();
    ctx.setTransform(dpr * s * T.a, -dpr * s * T.c, dpr * s * T.b, -dpr * s * T.d, dpr * tx, dpr * ty);
    ctx.globalAlpha = 0.85;
    ctx.drawImage(L.canvas, 0, 0);
    ctx.restore();
  }

  /** Pass 2: подсветка выбранной точки (рисуется даже при WebGL-векторах). */
  function drawHighlight(L, pts, groups) {
    if (!highlighted || !pts.includes(highlighted)) return;
    const hi = pts.indexOf(highlighted);
    let hidden = false;
    for (const g of groups) {
      if (!g.idx.includes(hi)) continue;
      if (isStreamHidden(g, L)) hidden = true;
      else {
        const isDrillGroup = g.idx.some(idx => pts[idx].drill);
        if (isDrillGroup && !highlighted.drill) hidden = true;
      }
      break;
    }
    if (hidden) return;
    const st = STYLES[highlighted.id] || (highlighted.id === 'txt' ? TXT_STYLE : DEFAULT_STYLE);
    const baseR = st.kind === 'points' ? st.size : 3;
    const [sx, sy] = toScreen(highlighted);
    ctx.strokeStyle = themeNow() === 'dark' ? HL_COLOR_DARK : HL_COLOR_LIGHT;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx, sy, baseR + HL_EXTRA, 0, Math.PI * 2);
    ctx.stroke();
  }

  /** Пересекается ли bbox группы g (плоский слой) с областью vb? */
  function bboxIntersectsFlat(gb, g, vb) {
    const o = g * 4;
    return !(gb[o + 1] < vb.minX || gb[o] > vb.maxX || gb[o + 3] < vb.minY || gb[o + 2] > vb.maxY);
  }

  /** Подписи полей для плоской точки (по id стринга и D-массиву). */
  function labelsForFlat(id, d) {
    const cfg = (getLabelConfig() || {})[id];
    if (cfg) return { fields: cfg.fields || [], round: !!cfg.round };
    const st = STYLES[id];
    if (st && st.labelField) return { fields: [st.labelField], round: false };
    return { fields: [], round: false };
  }

  /** Значение поля для плоской точки. */
  function fieldValueFlat(d, z, key, round) {
    if (!key) return '';
    if (key === 'z') {
      if (z == null || !Number.isFinite(+z)) return '';
      return round ? fmtRound1(z) : fmtZ(z);
    }
    const m = /^d(\d+)$/.exec(key);
    if (m) {
      const v = d[+m[1] - 1];
      if (v == null || v === '') return '';
      return round ? fmtRound1(v) : fmtShort(v);
    }
    return '';
  }

  /** Pass 2 для плоского слоя: кольцо подсветки выбранной точки. */
  function drawFlatHighlight(L) {
    const p = highlighted;
    if (!p || p._layerId !== L.id) return;
    if (isStreamHidden({ id: p.id }, L)) return;
    const st = STYLES[p.id] || DEFAULT_STYLE;
    const baseR = st.kind === 'points' ? st.size : 3;
    const sx = (p.x - view.cx) * view.s + innerWidth / 2 + view.ox;
    const sy = innerHeight / 2 - (p.y - view.cy) * view.s + view.oy;
    ctx.strokeStyle = themeNow() === 'dark' ? HL_COLOR_DARK : HL_COLOR_LIGHT;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx, sy, baseR + HL_EXTRA, 0, Math.PI * 2);
    ctx.stroke();
  }

  /** Отрисовка плоского .str-слоя (без JS-объектов точек). */
  function drawFlatLayer(L, vb, skipVectors) {
    const coords = L.coords;
    const groupCount = L.groupCount;
    const groupIds = L.groupIds;
    const groupOffsets = L.groupOffsets;
    const gb = L.groupBboxes;
    const dMap = L.dMap;
    const drills = L.drills;
    const drillFlags = buildGroupDrillFlags(L);

    const showLabels = !labelsTooDense(L) && !(liteNow() && view.s < LITE_LABEL_MIN_SCALE);

    // Быстрый выход: векторы рисует WebGL, подписей нет — только подсветка.
    if (skipVectors && !showLabels) {
      if (highlighted && highlighted._layerId === L.id) drawFlatHighlight(L);
      return;
    }

    if (liteNow()) ensureLiteGeometry(L);

    // Стиль группы кэшируется по id стринга.
    const styleCache = new Map();
    const stOf = id => {
      let st = styleCache.get(id);
      if (!st) { st = styleFor({ id }); styleCache.set(id, st); }
      return st;
    };

    // Pass 0: линии (только если векторы рисует Canvas 2D).
    if (!skipVectors) {
      const buckets = new Map();
      for (let g = 0; g < groupCount; g++) {
        const id = groupIds[g];
        if (isStreamHidden({ id }, L)) continue;
        const st = stOf(id);
        if (st.kind !== 'line') continue;
        if (!bboxIntersectsFlat(gb, g, vb)) continue;
        if (liteNow()) {
          const o = g * 4;
          const bw = (gb[o + 1] - gb[o]) * view.s;
          const bh = (gb[o + 3] - gb[o + 2]) * view.s;
          if (bw < LITE_MIN_STR_PX && bh < LITE_MIN_STR_PX) continue;
        }
        const width = st.width || 2;
        const key = st.color + '|' + width;
        let bucket = buckets.get(key);
        if (!bucket) { bucket = { color: st.color, width, groups: [] }; buckets.set(key, bucket); }
        bucket.groups.push(g);
      }
      const decim = liteNow() ? LITE_DECIM_PX : DECIM_PX;
      for (const bucket of buckets.values()) {
        ctx.strokeStyle = bucket.color;
        ctx.lineWidth = bucket.width;
        ctx.beginPath();
        let segCount = 0;
        for (const g of bucket.groups) {
          const start = groupOffsets[g], end = groupOffsets[g + 1];
          const useLite = liteNow() && L.liteOffsets && L.liteOffsets[g + 1] > L.liteOffsets[g];
          let lastSx = 0, lastSy = 0, started = false;
          if (useLite) {
            const li = L.liteIndices, lo = L.liteOffsets;
            const n = lo[g + 1] - lo[g];
            for (let k = 0; k < n; k++) {
              const p = li[lo[g] + k];
              const sx = (coords[p * 3] - view.cx) * view.s + innerWidth / 2 + view.ox;
              const sy = innerHeight / 2 - (coords[p * 3 + 1] - view.cy) * view.s + view.oy;
              if (!started) { ctx.moveTo(sx, sy); lastSx = sx; lastSy = sy; started = true; continue; }
              if (k < n - 1 && Math.abs(sx - lastSx) < decim && Math.abs(sy - lastSy) < decim) continue;
              ctx.lineTo(sx, sy); lastSx = sx; lastSy = sy; segCount++;
              if (segCount >= STROKE_CHUNK) { ctx.stroke(); ctx.beginPath(); ctx.moveTo(sx, sy); segCount = 0; }
            }
          } else {
            const n = end - start;
            for (let k = 0; k < n; k++) {
              const p = start + k;
              const sx = (coords[p * 3] - view.cx) * view.s + innerWidth / 2 + view.ox;
              const sy = innerHeight / 2 - (coords[p * 3 + 1] - view.cy) * view.s + view.oy;
              if (!started) { ctx.moveTo(sx, sy); lastSx = sx; lastSy = sy; started = true; continue; }
              if (k < n - 1 && Math.abs(sx - lastSx) < decim && Math.abs(sy - lastSy) < decim) continue;
              ctx.lineTo(sx, sy); lastSx = sx; lastSy = sy; segCount++;
              if (segCount >= STROKE_CHUNK) { ctx.stroke(); ctx.beginPath(); ctx.moveTo(sx, sy); segCount = 0; }
            }
          }
        }
        ctx.stroke();
      }
    }

    // Контурные подписи из groupTexts.
    if (showLabels && L.groupTexts && L.groupTexts.length) {
      for (const gt of L.groupTexts) {
        if (!gt.text) continue;
        const id = groupIds[gt.gIdx];
        if (isStreamHidden({ id }, L)) continue;
        const st = stOf(id);
        if (st.kind !== 'line') continue;
        if (!bboxIntersectsFlat(gb, gt.gIdx, vb)) continue;
        const sx = (gt.x - view.cx) * view.s + innerWidth / 2 + view.ox;
        const sy = innerHeight / 2 - (gt.y - view.cy) * view.s + view.oy;
        ctx.fillStyle = st.color;
        ctx.font = `15px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(gt.text, sx, sy);
      }
    }

    // Стволы скважин (только если векторы рисует Canvas 2D).
    if (!skipVectors && drills && drills.size > 0) {
      for (const [pi, drill] of drills) {
        const id = L.ptIds[pi];
        if (isStreamHidden({ id }, L)) continue;
        const st = stOf(id);
        const sx = (coords[pi * 3] - view.cx) * view.s + innerWidth / 2 + view.ox;
        const sy = innerHeight / 2 - (coords[pi * 3 + 1] - view.cy) * view.s + view.oy;
        const ex = (drill.end.x - view.cx) * view.s + innerWidth / 2 + view.ox;
        const ey = innerHeight / 2 - (drill.end.y - view.cy) * view.s + view.oy;
        ctx.strokeStyle = st.color;
        ctx.lineWidth = st.width || 2;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(ex, ey);
        ctx.stroke();
      }
    }

    // Pass 1: точки + подписи полей.
    for (let g = 0; g < groupCount; g++) {
      const id = groupIds[g];
      if (isStreamHidden({ id }, L)) continue;
      const st = stOf(id);
      if (st.kind !== 'points') continue;
      if (!bboxIntersectsFlat(gb, g, vb)) continue;
      const start = groupOffsets[g], end = groupOffsets[g + 1];
      const hasDrills = drillFlags[g] === 1;

      if (!skipVectors) {
        ctx.fillStyle = st.color;
        for (let p = start; p < end; p++) {
          if (hasDrills && !drills.has(p)) continue;
          const sx = (coords[p * 3] - view.cx) * view.s + innerWidth / 2 + view.ox;
          const sy = innerHeight / 2 - (coords[p * 3 + 1] - view.cy) * view.s + view.oy;
          ctx.beginPath();
          ctx.arc(sx, sy, st.size, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (!showLabels) continue;
      for (let p = start; p < end; p++) {
        if (hasDrills && !drills.has(p)) continue;
        const sx = (coords[p * 3] - view.cx) * view.s + innerWidth / 2 + view.ox;
        const sy = innerHeight / 2 - (coords[p * 3 + 1] - view.cy) * view.s + view.oy;
        const d = dMap.get(p) || EMPTY_D;
        const { fields, round } = labelsForFlat(id, d);
        if (fields.length) {
          ctx.font = `12px ${FONT}`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = st.color;
          const t1 = fieldValueFlat(d, coords[p * 3 + 2], fields[0], round);
          if (t1) ctx.fillText(t1, sx + st.size + 3, sy - 4);
          if (fields.length > 1) {
            const t2 = fieldValueFlat(d, coords[p * 3 + 2], fields[1], round);
            if (t2) ctx.fillText(t2, sx + st.size + 3, sy + 12);
          }
        }
      }
    }

    // Pass 2: подсветка.
    if (highlighted && highlighted._layerId === L.id) drawFlatHighlight(L);
  }

  function drawLayer(L, vb, skipVectors) {
    if (L.flat) { drawFlatLayer(L, vb, skipVectors); return; }
    const { pts, groups } = L;
    // При мелком масштабе подписи накладываются — не тратим время на текст.
    // В lite-режиме при отдалении (scale < 5 px/м) текст не рисуем вовсе:
    // это самый дорогой этап (fillText/strokeText). Приблизились — подписи вернутся.
    const showLabels = !labelsTooDense(L) && !(liteNow() && view.s < LITE_LABEL_MIN_SCALE);

    // Быстрый выход: векторы рисует WebGL, подписей нет — остаётся только подсветка.
    // Это убирает холостой обход десятков тысяч групп на завершении жеста.
    if (skipVectors && !showLabels) {
      if (highlighted) drawHighlight(L, pts, groups);
      return;
    }

    // В lite-режиме лениво готовим упрощённую геометрию линий (только для экрана).
    if (liteNow()) ensureLiteGeometry(L);
    const visibleGroups = groups.filter(g => !isStreamHidden(g, L));
    // Стиль группы считается один раз за кадр (включая адаптацию под тему).
    const styleCache = new Map();
    const stOf = g => {
      let st = styleCache.get(g);
      if (!st) { st = styleFor(g); styleCache.set(g, st); }
      return st;
    };
    const hasLine = visibleGroups.some(g => stOf(g).kind === 'line');

    // Pass 0: линии — батчинг по (цвет, толщина): один путь и один stroke на группу стилей.
    // При активном WebGL-слое линии рисует он — здесь пропускаем.
    const buckets = new Map();
    if (!skipVectors) {
    for (const g of visibleGroups) {
      const st = stOf(g);
      if (st.kind !== 'line') continue;
      if (!bboxIntersects(g.bbox, vb)) continue;      // стринг целиком вне экрана
      // В lite-режиме микро-стринги (< 5 px по обеим осям) не рисуем вовсе.
      if (liteNow() && g.bbox) {
        const bw = (g.bbox.maxX - g.bbox.minX) * view.s;
        const bh = (g.bbox.maxY - g.bbox.minY) * view.s;
        if (bw < LITE_MIN_STR_PX && bh < LITE_MIN_STR_PX) continue;
      }
      const width = st.width || 2;
      const key = st.color + '|' + width;
      let b = buckets.get(key);
      if (!b) { b = { color: st.color, width, groups: [] }; buckets.set(key, b); }
      b.groups.push(g);
    }
    // Порог пропуска микро-отрезков: в lite-режиме грубее (6 px) — меньше вершин.
    const decim = liteNow() ? LITE_DECIM_PX : DECIM_PX;
    for (const b of buckets.values()) {
      ctx.strokeStyle = b.color;
      ctx.lineWidth = b.width;
      ctx.beginPath();
      // Счётчик отрезков в текущем Path: каждые STROKE_CHUNK — принудительный
      // stroke() + beginPath(), чтобы не растеризовывать один гигантский путь.
      let segCount = 0;
      for (const g of b.groups) {
        // В lite-режиме рисуем упрощённую полилинию (исходные точки не трогаем).
        const idx = (liteNow() && g.liteIdx) ? g.liteIdx : g.idx;
        const n = idx.length;
        let lastSx = 0, lastSy = 0;
        let started = false;
        for (let k = 0; k < n; k++) {
          const [sx, sy] = toScreen(pts[idx[k]]);
          if (!started) {
            ctx.moveTo(sx, sy);
            lastSx = sx; lastSy = sy;
            started = true;
            continue;
          }
          // Пропуск микро-отрезков: точка ближе decim px по обеим осям (кроме последней).
          if (k < n - 1 && Math.abs(sx - lastSx) < decim && Math.abs(sy - lastSy) < decim) continue;
          ctx.lineTo(sx, sy);
          lastSx = sx; lastSy = sy;
          segCount++;
          if (segCount >= STROKE_CHUNK) {
            // Сбрасываем накопленный путь и продолжаем с текущей точки.
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            segCount = 0;
          }
        }
      }
      ctx.stroke();
    }
    }

    // Подписи в центре контуров (номера стрингов) — только при достаточном масштабе.
    if (showLabels) {
      for (const g of visibleGroups) {
        const st = stOf(g);
        if (st.kind !== 'line' || !g.text) continue;
        if (!bboxIntersects(g.bbox, vb)) continue;
        const [sx, sy] = toScreen(g.center);
        ctx.fillStyle = st.color;
        ctx.font = `15px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(g.text, sx, sy);
      }
    }

    // Стволы скважин — как раньше, отдельными линиями (при WebGL их рисует он).
    if (!skipVectors) for (const g of visibleGroups) {
      if (!bboxIntersects(g.bbox, vb)) continue;
      const st = stOf(g);
      for (const i of g.idx) {
        const p = pts[i];
        if (!p.drill) continue;
        const [sx, sy] = toScreen(p);
        const [ex, ey] = toScreen(p.drill.end);
        ctx.strokeStyle = st.color;
        ctx.lineWidth = st.width || 2;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(ex, ey);
        ctx.stroke();
      }
    }
    // Pass 1: точки + подписи полей
    for (const g of visibleGroups) {
      const st = stOf(g);
      if (st.kind !== 'points') continue;
      if (!bboxIntersects(g.bbox, vb)) continue;

      const isDrillGroup = g.idx.some(i => pts[i].drill);

      // Точки рисует WebGL-слой — здесь только подписи полей.
      if (!skipVectors) {
        ctx.fillStyle = st.color;
        for (const i of g.idx) {
          const p = pts[i];
          if (isDrillGroup && !p.drill) continue;
          const [sx, sy] = toScreen(p);
          ctx.beginPath();
          ctx.arc(sx, sy, st.size, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (!showLabels) continue;
      for (const i of g.idx) {
        const p = pts[i];
        if (isDrillGroup && !p.drill) continue;
        const [sx, sy] = toScreen(p);
        const { fields, round } = labelsFor(p, g, hasLine);
        if (fields.length) {
          ctx.font = `12px ${FONT}`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = st.color;
          const t1 = fieldValue(p, fields[0], round);
          if (t1) ctx.fillText(t1, sx + st.size + 3, sy - 4);
          if (fields.length > 1) {
            const t2 = fieldValue(p, fields[1], round);
            if (t2) ctx.fillText(t2, sx + st.size + 3, sy + 12);
          }
        }
      }
    }
    // Pass 2: подсветка выбранной точки
    drawHighlight(L, pts, groups);
  }

  function drawArrowAt(tipSx, tipSy, dirRad) {
    const bx = tipSx - Math.cos(dirRad) * MS_ARROW_LEN;
    const by = tipSy - Math.sin(dirRad) * MS_ARROW_LEN;
    const px = Math.cos(dirRad + Math.PI / 2) * MS_ARROW_HALF;
    const py = Math.sin(dirRad + Math.PI / 2) * MS_ARROW_HALF;
    ctx.beginPath();
    ctx.moveTo(tipSx, tipSy);
    ctx.lineTo(bx + px, by + py);
    ctx.lineTo(bx - px, by - py);
    ctx.closePath();
    ctx.fill();
  }

  /**
   * Обработка тапа в режиме выбора линии разреза A–B.
   * Мягкая привязка к точке данных, иначе — свободные мировые координаты.
   */
  function handleSectionLineTap(cx, cy) {
    const snap = pickPoint(cx, cy);
    const pt = snap ? { x: snap.x, y: snap.y } : toWorld(cx, cy);

    // Первый тап или начало новой пары после завершённой.
    if (!secP1 || secP2) {
      secP1 = pt;
      secP2 = null;
      info('Разрез: тапните точку B');
      render();
      return true;
    }

    if (Math.hypot(pt.x - secP1.x, pt.y - secP1.y) < 0.5) {
      info('Точки слишком близко — укажите точку B дальше');
      return true;
    }

    secP2 = pt;
    render();
    // Выключаем режим: после закрытия окна разреза карта снова реагирует на тапы,
    // а линия A–B остаётся видна как ориентир.
    sectionLineActive = false;
    if (onSectionLine) onSectionLine(secP1, secP2);
    return true;
  }

  /** Отрисовка выбранной линии разреза A–B поверх карты. */
  function drawSectionLine() {
    if (!secP1) return;
    const color = themeNow() === 'dark' ? '#38bdf8' : '#2563eb';

    const [sx1, sy1] = toScreen(secP1);

    if (secP2) {
      const [sx2, sy2] = toScreen(secP2);
      const dx = sx2 - sx1, dy = sy2 - sy1;
      const lenPx = Math.hypot(dx, dy);

      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sx1, sy1);
      ctx.lineTo(sx2, sy2);
      ctx.stroke();
      ctx.restore();

      if (lenPx >= 1) {
        ctx.fillStyle = color;
        drawArrowAt(sx2, sy2, Math.atan2(dy, dx));
      }

      // Точка B.
      ctx.beginPath();
      ctx.arc(sx2, sy2, 5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = `bold 13px ${FONT}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText('B', sx2 + 8, sy2 - 6);
    }

    // Точка A.
    ctx.beginPath();
    ctx.arc(sx1, sy1, 5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = `bold 13px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText('A', sx1 + 8, sy1 - 6);
  }

  function drawMeasure() {
    if (!measureActive) return;
    if (!measureP1) return;

    const [sx1, sy1] = toScreen(measureP1);
    ctx.strokeStyle = MS_COLOR;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx1, sy1, 5, 0, Math.PI * 2);
    ctx.stroke();

    if (!measureP2) return;

    const [sx2, sy2] = toScreen(measureP2);
    const dx = sx2 - sx1;
    const dy = sy2 - sy1;
    const lenPx = Math.hypot(dx, dy);
    if (lenPx < 1) return;

    const dirRad = Math.atan2(dy, dx);

    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = MS_COLOR;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(sx1, sy1);
    ctx.lineTo(sx2, sy2);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = MS_COLOR;
    drawArrowAt(sx1, sy1, dirRad + Math.PI);
    drawArrowAt(sx2, sy2, dirRad);

    ctx.beginPath();
    ctx.arc(sx2, sy2, 5, 0, Math.PI * 2);
    ctx.stroke();

    const dist = Math.hypot(measureP2.x - measureP1.x, measureP2.y - measureP1.y);
    const midX = (sx1 + sx2) / 2;
    const midY = (sy1 + sy2) / 2 - 10;
    ctx.font = `bold 13px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = fmtDist(dist);
    const w = ctx.measureText(label).width + 10;
    ctx.fillStyle = 'rgba(255, 136, 0, 0.95)';
    ctx.fillRect(midX - w / 2, midY - 10, w, 20);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, midX, midY + 1);
  }

  /**
   * Планирует отрисовку WebGL-слоя не чаще одного раза за кадр.
   * Используется во время жестов: линии и точки двигаются/масштабируются на GPU
   * мгновенно и остаются чёткими (без CSS-масштабирования).
   */
  function scheduleWebglFrame() {
    // При наличии видимой PDF-подложки WebGL-слой не используется (PDF рисуется
    // на 2D-канвасе поверх него) — кадры во время жестов не планируем.
    if (!webgl || webglFramePending || pdfLayers().length > 0) return;
    webglFramePending = true;
    requestAnimationFrame(() => {
      webglFramePending = false;
      if (!enabled) return;
      // Подложка могла появиться между планированием и кадром — тогда пропускаем.
      if (pdfLayers().length > 0) return;
      // Замер интервала между кадрами жеста (первый кадр только задаёт отсчёт).
      const now = performance.now();
      if (prevFrameTime) gestureFrames.push(now - prevFrameTime);
      prevFrameTime = now;
      const bgHex = themeNow() === 'dark' ? '#0f172a' : '#f4f6f8';
      const tWgl0 = performance.now();
      webgl.render(view, innerWidth, innerHeight, dpr, bgHex);
      gestureWglSum += performance.now() - tWgl0;
      gestureWglCount++;
    });
  }

  /**
   * Планирует полную перерисовку через requestAnimationFrame.
   * Несколько синхронных вызовов render() за один тик (например, pick + commitTransform
   * при отпускании пальца) схлопываются в один кадр — это убирает 3x-зависание.
   */
  function render() {
    if (render2dPending) return;
    render2dPending = true;
    requestAnimationFrame(() => {
      render2dPending = false;
      renderNow();
    });
  }

  function renderNow() {
    if (!enabled) return;
    const tRender0 = performance.now();
    const lite = liteNow();

    // DPR мог измениться при переключении lite-режима — синхронизируем буфер.
    syncDpr();
    // Любая полная перерисовка (программное изменение вида, слоёв, темы) отменяет
    // быстрый CSS-transform — иначе картинка окажется сдвинутой дважды.
    if (baseCam) {
      baseCam = null;
      transformed = false;
      cv.style.transform = '';
    }

    // Этап 1: очистка фона + подложка PDF (сетка/растр).
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bgHex = themeNow() === 'dark' ? '#0f172a' : '#f4f6f8';
    const pdfs = pdfLayers();
    // WebGL-слой используется, только когда нет PDF-подложек: PDF рисуется на
    // 2D-канвасе поверх WebGL и иначе перекрыл бы линии/точки.
    const useWebgl = !!webgl && pdfs.length === 0;
    if (useWebgl) {
      // Фон и векторы рисует WebGL — 2D-канвас остаётся прозрачным.
      ctx.clearRect(0, 0, innerWidth, innerHeight);
    } else {
      ctx.fillStyle = bgHex;
      ctx.fillRect(0, 0, innerWidth, innerHeight);
    }
    ctx.lineJoin = 'round';

    for (const L of pdfs) {
      drawPdfLayer(L);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    // WebGL: пересобираем буферы только при изменении данных/слоёв/темы/liteMode,
    // затем рисуем кадр. На сдвиге камеры буферы не трогаем.
    if (useWebgl) {
      const key = webglDataKey();
      if (key !== webglKey) {
        if (lite) for (const L of dataLayers()) ensureLiteGeometry(L);
        const tWglUp0 = performance.now();
        const stats = webgl.updateBuffers(dataLayers(), {
          getStyle: styleFor,
          isStreamHidden,
          liteMode: lite,
          dpr,
        });
        // Время сборки буферов и число вершин — для диагностической панели.
        setPerfWebglBuf(performance.now() - tWglUp0, stats.lineVerts, stats.pointVerts);
        webglKey = key;
      }
      webgl.render(view, innerWidth, innerHeight, dpr, bgHex);
    }

    // Видимая область считается один раз на кадр; слои вне экрана пропускаются.
    const vb = viewBounds();
    // Есть ли что рисовать на верхнем 2D-канвасе: PDF, подсветка, измерение,
    // линия разреза или подписи хотя бы одного видимого слоя.
    let hasOverlay = pdfs.length > 0 || !!highlighted || (measureActive && !!measureP1) || !!secP1;
    for (const L of dataLayers()) {
      const b = ensureLayerBbox(L);
      if (!bboxIntersects(b, vb)) continue;
      if (!hasOverlay && !labelsTooDense(L) && !(lite && view.s < LITE_LABEL_MIN_SCALE)) {
        hasOverlay = true;
      }
      drawLayer(L, vb, useWebgl);
    }
    overlayHasContent = hasOverlay;

    drawMeasure();
    drawSectionLine();

    // Длительность полной перерисовки — используется замером завершения жеста.
    lastRenderNowMs = performance.now() - tRender0;
  }

  /**
   * Мгновенный поиск ближайшей точки к тапу (cx, cy).
   * Работает в мировых координатах: вместо перебора всех точек слоя с toScreen()
   * и Math.hypot() строится крошечный квадрат поиска и точки отсекаются
   * скалярными сравнениями. Скрытые стринги проверяются по группам (без Set).
   */
  function pickPoint(cx, cy) {
    const w = toWorld(cx, cy);
    // Радиус поиска 18 px, переведённый в метры.
    const rWorld = 18 / view.s;
    const box = {
      minX: w.x - rWorld, maxX: w.x + rWorld,
      minY: w.y - rWorld, maxY: w.y + rWorld,
    };
    let best = null;
    let bestDistSq = rWorld * rWorld;

    for (const L of dataLayers()) {
      if (L.locked) continue;
      // Слой целиком вне квадрата поиска — пропускаем без перебора точек.
      if (!bboxIntersects(ensureLayerBbox(L), box)) continue;

      // ── Плоский .str: отсечение по bbox стрингов, затем скалярно по coords ──
      if (L.flat) {
        const coords = L.coords;
        const gb = L.groupBboxes;
        const off = L.groupOffsets;
        const ids = L.groupIds;
        const drills = L.drills;
        const drillFlags = buildGroupDrillFlags(L);
        let bestIdx = -1;
        for (let g = 0; g < L.groupCount; g++) {
          if (!bboxIntersectsFlat(gb, g, box)) continue;
          if (isStreamHidden({ id: ids[g] }, L)) continue;
          const start = off[g], end = off[g + 1];
          const hasDrills = drillFlags[g] === 1;
          for (let p = start; p < end; p++) {
            if (hasDrills && !drills.has(p)) continue;
            const px = coords[p * 3], py = coords[p * 3 + 1];
            if (px < box.minX || px > box.maxX || py < box.minY || py > box.maxY) continue;
            const dx = px - w.x, dy = py - w.y;
            const dSq = dx * dx + dy * dy;
            if (dSq < bestDistSq) { bestDistSq = dSq; bestIdx = p; }
          }
        }
        // Объект точки создаём один раз — только для найденной.
        if (bestIdx >= 0) best = getStrPoint(L, bestIdx);
        continue;
      }

      // ── .txt (объектный формат) ──
      for (const g of L.groups) {
        if (isStreamHidden(g, L)) continue;
        if (!bboxIntersects(g.bbox, box)) continue;

        // Группы-скважины: в отрисовке показываются только точки с drill.
        const isDrillGroup = g.idx.some(i => L.pts[i] && L.pts[i].drill);

        for (let k = 0; k < g.idx.length; k++) {
          const p = L.pts[g.idx[k]];
          if (!p) continue;
          if (isDrillGroup && !p.drill) continue;
          // Быстрое отсечение по прямоугольнику поиска (без аллокаций).
          if (p.x < box.minX || p.x > box.maxX || p.y < box.minY || p.y > box.maxY) continue;
          const dx = p.x - w.x;
          const dy = p.y - w.y;
          const dSq = dx * dx + dy * dy;
          if (dSq < bestDistSq) { bestDistSq = dSq; best = p; }
        }
      }
    }
    return best;
  }

  function pick(cx, cy) {
    const p = pickPoint(cx, cy);
    if (!p) return;
    // Снятие выделения при повторном тапе: для плоских точек сравниваем
    // (layerId, ptIdx), для .txt — по ссылке на объект.
    const same = highlighted && (
      (p._layerId !== undefined && highlighted._layerId === p._layerId && highlighted._ptIdx === p._ptIdx) ||
      (p._layerId === undefined && highlighted === p)
    );
    highlighted = same ? null : p;
    render();

    const base = `X ${p.x.toFixed(3)} · Y ${p.y.toFixed(3)} · Z ${p.z.toFixed(3)}`;
    if (p.drill) {
      const d = p.drill;
      const kind = d.actual ? 'факт' : 'проект';
      const num = p.d[2] || '—';
      info(`Стринг ${p.id} · № ${num} · Азм ${d.az}° · Накл ${d.dip}° · Глуб ${d.depth} м (${kind}) · ${base}`);
      return;
    }
    if (p.id === 'txt') {
      const name = p.d[0] || '';
      const desc = p.d[1] || '';
      const parts = [`Точка ${name || '—'}`];
      if (desc) parts.push(desc);
      parts.push(base);
      info(parts.join(' · '));
      return;
    }
    const desc = p.d.map((v, i) => v ? `D${i + 1}=${v}` : '').filter(Boolean).join(' ');
    info(`Стринг ${p.id} · ${base}` + (desc ? ` · ${desc}` : ''));
  }

  function resetHighlight() { highlighted = null; }

  function setMeasureMode(v) {
    measureActive = !!v;
    measureP1 = null;
    measureP2 = null;
    if (measureActive) info('Режим измерения: тапните точку');
    render();
  }

  function handleMeasureTap(cx, cy) {
    const p = pickPoint(cx, cy);
    if (!p) {
      info('Рядом нет точки — тапните по точке данных');
      return true;
    }
    if (!measureP1) {
      measureP1 = { x: p.x, y: p.y, z: p.z };
      measureP2 = null;
      info('Тапните вторую точку');
      } else if (!measureP2) {
      measureP2 = { x: p.x, y: p.y, z: p.z };
      const dx = measureP2.x - measureP1.x;
      const dy = measureP2.y - measureP1.y;
      const dz = measureP2.z - measureP1.z;
      const planar = Math.hypot(dx, dy);
      const spatial = Math.hypot(dx, dy, dz);
      info(`В плане: ${fmtDist(planar)} · Наклонное: ${fmtDist(spatial)}`);
    } else {
      measureP1 = { x: p.x, y: p.y, z: p.z };
      measureP2 = null;
      info('Тапните вторую точку');
    }
    render();
    return true;
  }

  createInput({
    canvas: cv,
    getScale: () => view.s,
    // Во время движения — только CSS-transform, без тяжёлой перерисовки векторов.
    onPan: (dx, dy) => {
      beginGesture();
      captureBase();
      view.ox += dx; view.oy += dy;
      applyTransform();
    },
    onPinch: (s, cx, cy) => {
      beginGesture();
      captureBase();
      const before = toWorld(cx, cy);
      view.s = s;
      const after = toWorld(cx, cy);
      view.cx += before.x - after.x;
      view.cy += before.y - after.y;
      applyTransform();
    },
    onWheelZoom: (cx, cy, factor) => {
      beginGesture();
      captureBase();
      const before = toWorld(cx, cy);
      view.s *= factor;
      const after = toWorld(cx, cy);
      view.cx += before.x - after.x;
      view.cy += before.y - after.y;
      applyTransform();
      // Пока крутим колесо — мгновенный CSS-transform; после остановки — одна чёткая перерисовка.
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(commitTransform, 140);
    },
    onTap: (cx, cy) => {
      if (sectionLineActive) return handleSectionLineTap(cx, cy);
      if (measureActive) return handleMeasureTap(cx, cy);
      if (onTap && onTap(cx, cy)) return;
      pick(cx, cy);
    },
    // Все пальцы отпущены — сбрасываем transform и перерисовываем чётко.
    onGestureEnd: () => {
      clearTimeout(wheelTimer);
      commitTransform();
    },
  });

  addEventListener('resize', resize);

  return {
    // Публичный draw планирует перерисовку через rAF (схлопывание повторов).
    draw: render, fit, resize, bounds, pickPoint, screenToPdf, resetHighlight,
    // Текущая камера 2D — нужна экспорту плана для режима «Текущий вид».
    getView: () => ({ cx: view.cx, cy: view.cy, s: view.s, ox: view.ox, oy: view.oy }),
    setMeasureMode,
    isMeasureActive: () => measureActive,
    setSectionLineMode(v) {
      sectionLineActive = !!v;
      if (sectionLineActive) info('Разрез: тапните точку A');
      render();
    },
    clearSectionLine() {
      secP1 = null;
      secP2 = null;
      render();
    },
    setTheme() { render(); },
    setEnabled(v) {
      enabled = v;
      cv.style.display = v ? 'block' : 'none';
      // WebGL-слой скрывается вместе с 2D-канвасом.
      if (webglCanvas) webglCanvas.style.display = v ? 'block' : 'none';
      if (v) resize();
    },
  };
}