// Временная диагностическая панель производительности (HCE600).
// Показывает замеры импорта .str/.dtm, записи в IndexedDB и плавности 2D-жестов.
// ВАЖНО: textContent плашки обновляется только по завершении события (жест/импорт/IDB),
// а не во время движения пальца — чтобы сама плашка не влияла на FPS.

// Состояние блока загрузки (последний импорт + запись в IDB).
const load = {
  mode: '—',
  totalMs: 0,
  readMs: 0,
  parseMs: 0,
  liteMs: 0,
  ipcMs: 0,
  matMs: 0,
  idbMs: null,
};

// Состояние блока жестов 2D (последний жест + WebGL-буферы).
const pan = {
  fps: 0,
  avgMs: 0,
  maxMs: 0,
  wglMs: 0,
  endJsMs: 0,
  endRafMs: 0,
};

// Время сборки WebGL-буферов и число вершин.
const buf = {
  wglUpMs: 0,
  lineVerts: 0,
  pointVerts: 0,
};

let el = null;

/** Лениво создаёт (или находит) DOM-плашку диагностики. */
function ensureEl() {
  if (el) return el;
  if (typeof document === 'undefined') return null;
  el = document.getElementById('perf-diag');
  if (!el) {
    el = document.createElement('div');
    el.id = 'perf-diag';
    el.style.cssText =
      'position:fixed;left:8px;right:8px;bottom:44px;z-index:9999;' +
      'pointer-events:none;background:rgba(0,0,0,0.84);color:#4ade80;' +
      'font:11px/1.35 monospace;padding:6px 8px;border-radius:6px;' +
      'white-space:pre-wrap;box-sizing:border-box;';
    document.body.appendChild(el);
  }
  return el;
}

/** Формат миллисекунд: округление до целого + суффикс ms. */
const fmtMs = v => (v == null ? '—' : Math.round(v) + 'ms');
/** Компактный формат числа вершин: 1234 → 1.2k. */
const fmtK = v => (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v));

/** Перерисовывает текст плашки (3 строки, чтобы влезал на узкий экран). */
function render() {
  const e = ensureEl();
  if (!e) return;
  const l = load;
  const b = buf;
  const p = pan;
  const lines = [
    `LOAD [${l.mode}]: total=${fmtMs(l.totalMs)} | read=${fmtMs(l.readMs)} | parse=${fmtMs(l.parseMs)} | lite=${fmtMs(l.liteMs)} | ipc=${fmtMs(l.ipcMs)} | mat=${fmtMs(l.matMs)}`,
    `BUF/IDB: wglUp=${fmtMs(b.wglUpMs)} (L:${fmtK(b.lineVerts)} P:${fmtK(b.pointVerts)}) | idb=${fmtMs(l.idbMs)}`,
    `2D PAN: ${p.fps} fps (avg ${fmtMs(p.avgMs)}, max ${fmtMs(p.maxMs)}) | wgl=${fmtMs(p.wglMs)} | end: JS ${fmtMs(p.endJsMs)} / rAF ${fmtMs(p.endRafMs)}`,
  ];
  e.textContent = lines.join('\n');
}

/** Обновляет блок загрузки (последний импорт). */
export function setPerfLoad(info) {
  if (!info) return;
  load.mode = info.mode || '—';
  load.totalMs = info.totalMs || 0;
  load.readMs = info.readMs || 0;
  load.parseMs = info.parseMs || 0;
  load.liteMs = info.liteMs || 0;
  load.ipcMs = info.ipcMs || 0;
  load.matMs = info.matMs || 0;
  // Новая загрузка — время IDB ещё не измерено.
  load.idbMs = null;
  render();
}

/** Дописывает время записи в IndexedDB в блок загрузки. */
export function setPerfIdb(ms, layersCount) {
  load.idbMs = ms;
  // layersCount оставлен для совместимости с сигнатурой; в выводе не используется.
  void layersCount;
  render();
}

/** Обновляет время сборки WebGL-буферов и число вершин. */
export function setPerfWebglBuf(ms, lineVerts, pointVerts) {
  buf.wglUpMs = ms || 0;
  buf.lineVerts = lineVerts || 0;
  buf.pointVerts = pointVerts || 0;
  render();
}

/** Обновляет блок жестов 2D (вызывается один раз по завершении жеста). */
export function setPerfGesture(info) {
  if (!info) return;
  pan.fps = info.fps || 0;
  pan.avgMs = info.avgMs || 0;
  pan.maxMs = info.maxMs || 0;
  pan.wglMs = info.wglMs || 0;
  pan.endJsMs = info.endJsMs || 0;
  pan.endRafMs = info.endRafMs || 0;
  render();
}
