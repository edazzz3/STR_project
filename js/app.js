// Точка входа: связывает модули, обработчики UI, переключение 2D/3D, регистрация SW.
import { defaultAffine } from './parsers/pdfOverlay.js';
import { createRender2d } from './renderers/render2d.js';
import { createLayersPanel } from './ui/layers.js';
import { createFieldsModal } from './ui/fields.js';
import { createStreamsModal } from './ui/streams.js';
import { createGeorefModal } from './ui/georef.js';
import { createPdfPagesModal } from './ui/pdfPages.js';
import { createImportHandler, summary } from './ui/importFiles.js';
import { createSurveyModal } from './ui/survey.js';
import { createSectionModal } from './ui/section.js';
import { createPlanExport } from './ui/planExport.js';
import { ensureLiteGeometry } from './parsers/strParser.js';
import { loadSession, scheduleSaveSession } from './sessionStore.js';
import { state } from './state.js';

const $ = id => document.getElementById(id);
const infoEl = $('info');
const topEl = $('top');
const swapEl = $('swap');
const drawLineEl = $('drawLine');
const setInfo = t => { infoEl.textContent = t; };

let r3 = null;
let measureMode = false;

// ── Режим контроллера (Lite Mode) ──
// Состояние хранится в localStorage. Если пользователь ещё не переключал режим
// вручную на этом устройстве — по умолчанию включаем LITE на мобильных.
const LITE_KEY = 'str::liteMode';
const liteEl = $('liteMode');
const isLiteMode = () => document.body.classList.contains('lite-mode');

// Определяет мобильное устройство (смартфон/планшет, в т.ч. Android-контроллер HCE600).
// Порядок проверок: UA-CH → строка User-Agent → грубый указатель без hover
// (ловит планшеты и «версию для ПК» в мобильных браузерах, но не ноутбуки с тачскрином).
function isMobileDevice() {
  if (navigator.userAgentData && navigator.userAgentData.mobile) return true;
  if (/Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(navigator.userAgent || '')) return true;
  if (window.matchMedia('(pointer: coarse)').matches && window.matchMedia('(hover: none)').matches) return true;
  return false;
}

// Восстанавливаем сохранённое состояние при старте — ДО создания рендеров,
// чтобы 2D/3D сразу учли lite-режим (DPR, скрытие .dtm).
// null — пользователь ещё не делал выбора: берём режим по типу устройства.
const savedLite = localStorage.getItem(LITE_KEY);
const liteInitial = savedLite === null ? isMobileDevice() : savedLite === '1';
document.body.classList.toggle('lite-mode', liteInitial);
if (liteEl) liteEl.checked = liteInitial;

// Применяет режим на лету: пересобирает 3D-линии .str и перерисовывает 2D/3D.
function applyLiteMode(on) {
  document.body.classList.toggle('lite-mode', !!on);
  if (liteEl) liteEl.checked = !!on;
  // Предрасчёт упрощённой геометрии для всех .str-слоёв.
  if (on) {
    for (const L of state.layers) {
      if (L.kind === 'str') ensureLiteGeometry(L);
    }
  }
  if (r2 && r2.draw) r2.draw();
  if (r3) {
    if (r3.setLiteMode) r3.setLiteMode();
    // Пересборка 3D-линий .str под новый режим (с сохранением камеры).
    if (state.mode3d && r3.build) r3.build(state.layers, { preserveCamera: true });
  }
}

// ── Тема ──
function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : '');
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0f172a' : '#ffffff');
  if (r2 && r2.setTheme) r2.setTheme();
  if (r3) {
    if (r3.setTheme) r3.setTheme();
    // preserveCamera: смена темы не должна сбрасывать текущий ракурс в 3D.
    if (state.mode3d && r3.build) r3.build(state.layers, { preserveCamera: true });
  }
}

// Всегда светлая при загрузке
document.documentElement.setAttribute('data-theme', '');

function syncSidebarBounds() {
  const sb = $('sidebar');
  if (!sb || !topEl || !infoEl) return;

  const topH = topEl.getBoundingClientRect().height || 0;
  const infoH = infoEl.getBoundingClientRect().height || 0;

  sb.style.top = topH + 'px';
  sb.style.bottom = infoH + 'px';
  sb.style.height = '';
}

const r2 = createRender2d({
  canvas: $('c'),
  getLayers: () => state.layers,
  getLabelConfig: () => state.labelConfig,
  getHiddenStreams: () => state.hiddenStreams,
  getTheme: () => state.theme,
  getLiteMode: isLiteMode,
  onInfo: setInfo,
  onTap: (x, y) => georef.active && georef.tap(x, y),
  // Линия разреза A–B выбрана на карте — открываем окно разрезов в режиме линии.
  onSectionLine: (p1, p2) => {
    $('sectionLineBtn').classList.remove('active');
    sectionModal.open({ mode: 'line', p1, p2 });
  },
});

const layersPanel = createLayersPanel({
  container: $('sidebar'),
  onChange: () => redraw(false),
  // Цвет/прозрачность конкретного .dtm: обновляем материал напрямую, без пересборки 3D.
  onDtmStyle: layer => {
    if (r3) r3.setDtmLayerStyle(layer);
    scheduleSaveSession(state);
  },
});

const fieldsModal = createFieldsModal({
  onApply: () => { r2.draw(); scheduleSaveSession(state); },
});

const streamsModal = createStreamsModal({
  onApply: () => { redraw(false); },
});

const pdfPagesModal = createPdfPagesModal();

// Экспорт плана БВР на лист А4 (PNG / PDF).
// renderSheet — публичный рендер листа плана: используется окном разрезов
// для пакетного экспорта «план блока + разрезы скважин» в один PDF.
const planExport = createPlanExport({ state, r2, onInfo: setInfo });

// Единый экземпляр окна разрезов: используется и из промера БВР, и из
// произвольного разреза по линии A–B на 2D-карте.
const sectionModal = createSectionModal({ state, renderPlanSheet: planExport.renderSheet });

// onChanged — после импорта факт. данных из CSV перерисовываем 2D-план (факт. стволы).
// renderPlanSheet — рендер листа плана, прокидывается в модал разреза.
const surveyModal = createSurveyModal({
  state,
  onChanged: () => redraw(false),
  renderPlanSheet: planExport.renderSheet,
  sectionModal,
});

const georefUI = createGeorefModal({
  onApply: (layer, T, rms, count) => {
    const hadData = !!r2.bounds();
    layer.affine = T;
    layer.userAffine = true;
    const warn = rms > 1 ? ' ⚠' : '';
    setInfo(`PDF привязан · ${count} пар · RMS ${rms.toFixed(3)} м${warn}`);
    if (hadData) redraw(false); else redraw(true);
  },
  onRequestPair: () => {
    if (!r2.bounds()) {
      setInfo('Для ручной привязки нужны слои STR или TXT. Используйте вкладку «По углам».');
      return;
    }
    georef.mode = 'manual';
    georef.pendingUV = null;
    georefUI.showTip('Тапните место на PDF');
  },
  onRequestAnglePair: (pair) => {
    georef.mode = 'angle';
    georef.anglePair = pair;
    georef.active = true;
    $('georef').classList.add('active');
    georefUI.showTip(`Тапните на PDF: ${pair.label}`);
  },
  onClose: () => {
    georef.active = false;
    georef.mode = null;
    georef.pendingUV = null;
    georef.anglePair = null;
    $('georef').classList.remove('active');
  },
});

const georef = {
  active: false, mode: null, pendingUV: null, anglePair: null, pdfLayer: null,

  start() {
    const pdfLayer = state.layers.find(L => L.kind === 'pdf' && L.visible && !L.locked);
    if (!pdfLayer) return setInfo('Нет доступного PDF-слоя (видимого и разблокированного)');
    if (state.mode3d) return setInfo('Привязка доступна в режиме 2D');
    this.active = true;
    this.mode = null;
    this.pendingUV = null;
    this.anglePair = null;
    this.pdfLayer = pdfLayer;
    $('georef').classList.add('active');
    georefUI.open(pdfLayer);
  },

  stop(msg) {
    this.active = false;
    this.mode = null;
    this.pendingUV = null;
    this.anglePair = null;
    $('georef').classList.remove('active');
    if (msg) setInfo(msg);
  },

  tap(sx, sy) {
    if (!this.active) return false;

    if (this.mode === 'manual') {
      if (!this.pendingUV) {
        const uv = r2.screenToPdf(sx, sy, this.pdfLayer);
        if (!uv) return true;
        this.pendingUV = uv;
        georefUI.showTip('Тапните соответствующую точку STR/TXT');
        return true;
      }
      const p = r2.pickPoint(sx, sy);
      if (!p) { setInfo('Рядом нет точки данных, повторите'); return true; }
      georefUI.addPair({ ...this.pendingUV, x: p.x, y: p.y });
      this.pendingUV = null;
      this.mode = null;
      return true;
    }

    if (this.mode === 'angle' && this.anglePair) {
      const uv = r2.screenToPdf(sx, sy, this.pdfLayer);
      if (!uv) return true;
      const pair = this.anglePair;
      this.anglePair = null;
      this.mode = null;
      georefUI.completeAnglePair(pair, uv.u, uv.v);
      return true;
    }

    return false;
  },
};
$('georef').addEventListener('click', () => georef.active ? georef.stop('Привязка отменена') : georef.start());

async function get3d() {
  if (!r3) {
    const { createRender3d } = await import('./renderers/render3d.js');
    r3 = createRender3d({
      canvas: $('c3'),
      onInfo: setInfo,
      getTheme: () => state.theme,
      getHiddenStreams: () => state.hiddenStreams,
      getLiteMode: isLiteMode,
    });
  }
  return r3;
}

function recomputePdfAffine() {
  for (const L of state.layers) {
    if (L.kind === 'pdf' && !L.userAffine) {
      L.affine = defaultAffine(L, r2.bounds());
    }
  }
}

async function redraw(refit) {
  if (refit) r2.fit();
  r2.draw();
  if (state.mode3d) {
    try {
      // refit=true → сбросить 3D-камеру (первая загрузка / «показать всё»).
      // refit=false → сохранить текущий вид (переключение видимости слоя / стринга).
      (await get3d()).build(state.layers, { preserveCamera: !refit });
    }
    catch (err) { setInfo('3D: ' + err.message); }
  }
  // Автосохранение сессии: импорт, видимость/блокировка/удаление, привязка PDF, стринги.
  scheduleSaveSession(state);
}

// ---------- ИМПОРТ ----------
const handleImport = createImportHandler({
  state, r2, pdfPagesModal, layersPanel, setInfo, redraw, recomputePdfAffine,
  reset3dPivot: () => { if (r3) r3.resetPivot(); },
});

$('fileInput').addEventListener('change', async e => {
  await handleImport(e.target.files, {
    swap: swapEl.checked,
    drawLine: drawLineEl.checked,
  });
  e.target.value = '';
});

$('fit').addEventListener('click', () => redraw(true));
$('streamsBtn').addEventListener('click', () => streamsModal.open());
$('fieldsBtn').addEventListener('click', () => fieldsModal.open());
$('surveyBtn').addEventListener('click', () => surveyModal.open());

// ---------- ИЗМЕРЕНИЕ ----------
$('measureBtn').addEventListener('click', async () => {
  // Режим линии разреза и измерение взаимоисключающие.
  cancelSectionLineMode();
  measureMode = !measureMode;
  $('measureBtn').classList.toggle('active', measureMode);

  if (state.mode3d) {
    try {
      const r = await get3d();
      r.setMeasureMode(measureMode);
    } catch (err) {
      setInfo('Измерение: ' + err.message);
      measureMode = false;
      $('measureBtn').classList.remove('active');
    }
  } else {
    r2.setMeasureMode(measureMode);
  }
});

// ---------- ПРОИЗВОЛЬНЫЙ РАЗРЕЗ A–B (2D) ----------
/** Снимает режим выбора линии разреза (линия A–B на карте остаётся как ориентир). */
function cancelSectionLineMode() {
  const btn = $('sectionLineBtn');
  if (btn) btn.classList.remove('active');
  if (r2 && r2.setSectionLineMode) r2.setSectionLineMode(false);
}

$('sectionLineBtn').addEventListener('click', () => {
  if (state.mode3d) {
    setInfo('Произвольный разрез доступен в режиме 2D');
    return;
  }
  if (!state.layers.some(L => L.kind === 'dtm' && L.resolved)) {
    setInfo('Для разреза загрузите поверхность .dtm (в паре с .str)');
    return;
  }
  // Выключаем конкурирующие режимы.
  if (measureMode) {
    measureMode = false;
    $('measureBtn').classList.remove('active');
    r2.setMeasureMode(false);
    if (r3) r3.setMeasureMode(false);
  }
  if (georef.active) georef.stop('Привязка отменена');

  const btn = $('sectionLineBtn');
  const willOn = !btn.classList.contains('active');
  if (willOn) {
    r2.setSectionLineMode(true);
    btn.classList.add('active');
  } else {
    r2.setSectionLineMode(false);
    r2.clearSectionLine();
    btn.classList.remove('active');
  }
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (measureMode) {
    measureMode = false;
    $('measureBtn').classList.remove('active');
    r2.setMeasureMode(false);
    if (r3) r3.setMeasureMode(false);
  }
  // Отмена режима линии разреза, если окно разрезов закрыто.
  const secModal = $('sectionModal');
  if (secModal && secModal.hidden) cancelSectionLineMode();
});

// ---------- ВИДЫ (3D) ----------
async function applyView(kind) {
  if (!state.mode3d) return;
  try {
    const r = await get3d();
    r.setView(kind);
  } catch (err) {
    setInfo('Вид: ' + err.message);
  }
}
$('viewTop').addEventListener('click', () => applyView('top'));
$('viewEast').addEventListener('click', () => applyView('east'));

// ---------- ТЕМА ----------
$('themeBtn').addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
});

// ---------- РЕЖИМ КОНТРОЛЛЕРА (LITE) ----------
if (liteEl) {
  liteEl.addEventListener('change', () => {
    const on = liteEl.checked;
    localStorage.setItem(LITE_KEY, on ? '1' : '0');
    applyLiteMode(on);
  });
}

// ---------- 2D / 3D ----------
$('mode3d').addEventListener('change', async e => {
  state.mode3d = e.target.checked;
  // Произвольный разрез доступен только в 2D — снимаем режим при переходе в 3D.
  cancelSectionLineMode();
  r2.setEnabled(!state.mode3d);
  r2.setMeasureMode(false);
  measureMode = false;
  $('measureBtn').classList.remove('active');
  $('viewTop').hidden = !state.mode3d;
  $('viewEast').hidden = !state.mode3d;

  if (state.mode3d) {
    const loader = $('loader');
    loader.hidden = false;
    try {
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const r = await get3d();
      if (!state.mode3d) return;
      r.setEnabled(true);
      r.build(state.layers);
    } catch (err) {
      setInfo('3D недоступен: ' + err.message);
      state.mode3d = false; e.target.checked = false; r2.setEnabled(true);
      $('viewTop').hidden = true;
      $('viewEast').hidden = true;
    } finally {
      loader.hidden = true;
    }
  } else if (r3) {
    r3.setEnabled(false);
    r3.setMeasureMode(false);
    r3.cancelPivot();
    $('pickPivot').classList.remove('active');
  }
});

$('pickPivot').addEventListener('click', async () => {
  if (!state.mode3d) return setInfo('Сначала переключитесь в 3D');
  const r = await get3d();
  if (r.isPivotPicking()) { r.cancelPivot(); $('pickPivot').classList.remove('active'); return; }
  r.startPivot((ok, msg) => {
    $('pickPivot').classList.remove('active');
    setInfo(ok ? 'Точка вращения обновлена' : (msg || 'Точка вращения не выбрана'));
  });
  $('pickPivot').classList.add('active');
  setInfo('Тапните место в 3D для точки вращения');
});

// ---------- PWA ----------
if ('serviceWorker' in navigator) {
  addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

// ---------- Инициализация ----------
r2.resize();
syncSidebarBounds();

// ---------- Восстановление сессии из IndexedDB ----------
// Если пользователь ещё не успел загрузить файлы вручную — поднимаем сохранённые слои.
(async () => {
  try {
    const saved = await loadSession();
    if (!saved || state.layers.length !== 0) return;
    state.layers = saved.layers;
    state.activeId = saved.activeId;
    state.labelConfig = saved.labelConfig || {};
    state.hiddenStreams.clear();
    for (const id of saved.hiddenStreams || []) state.hiddenStreams.add(id);
    recomputePdfAffine();
    layersPanel.render();
    setInfo(summary(state));
    r2.fit();
    r2.draw();
  } catch (err) {
    console.warn('Не удалось восстановить сессию:', err);
  }
})();

window.addEventListener('resize', syncSidebarBounds);
if ('ResizeObserver' in window) {
  const ro = new ResizeObserver(syncSidebarBounds);
  ro.observe(topEl);
  ro.observe(infoEl);
}