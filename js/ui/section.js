// Модал вертикального разреза по скважине.
// Плоскость проходит через устье вдоль проектного азимута D9:
//   s = 0 — устье, s > 0 — вдоль азимута, z — отметка по вертикали.
// Треугольники выбранных .dtm пересекаются с плоскостью, проектный/фактический
// стволы строятся по той же векторной математике, что и computeDrill в strParser.js.
import {
  createSignaturePad, canvasesToPdfBlob, renderPlanSheets,
  gostSheetLayout, drawGostFrame, drawGostLegendGrid, drawGostStamp,
} from './planExport.js';

const DEG = Math.PI / 180;

// Радиусы дуг углов (px): откос — самый большой, проектная скважина — средний,
// фактическая — меньше. Базовый шаг между дугами: проект ≥ факт + 38 px,
// откос ≥ проект + 42 px — чтобы подписи градусов и стрелки не накладывались
// при близком расположении забоев и откоса.
const SLOPE_RADIUS = 122;
const PROJ_WELL_RADIUS = 80;
const FACT_WELL_RADIUS = 42;

// Радиусы захвата: на тачскрине крупнее, чтобы попадать пальцем.
const SNAP_RADIUS_MOUSE = 12;
const SNAP_RADIUS_TOUCH = 22;
const HIT_TOL_MOUSE = 12;
const HIT_TOL_TOUCH = 22;

// ── Лист А4 для печати (книжная ориентация, 200 DPI) ─────────────────────────
// 210×297 мм при 200 DPI → 1654×2339 px. Такой размер чётко печатается и
// безопасен по памяти на мобильных браузерах.
const A4_W = 1654;
const A4_H = 2339;
// Описание листа для общей геометрии по ГОСТ (рамка, легенда, штамп).
const A4_SHEET = { w: A4_W, h: A4_H, mmW: 210, mmH: 297 };
// Полоса условных обозначений разреза выше обычной: 4 пункта в сетку 2×2.
const SECTION_LEGEND_H_MM = 13.5;

/** Число из поля .str / таблицы промера. Пустые и «завал»/«не отбур» → null. */
function num(v) {
  if (v == null || v === '') return null;
  const n = +String(v).replace(',', '.');
  return Number.isFinite(n) ? n : null;
}

/** Название блока — имя слоя без расширения файла (vi-976-90.str → vi-976-90). */
function blockNameOf(layer) {
  if (!layer || !layer.name) return '';
  return String(layer.name).replace(/\.[^.]+$/, '').trim();
}

// ── Геометрия плоскости разреза ──────────────────────────────────────────────

/** Горизонтальное направление вдоль азимута: 0°=север, 90°=восток. */
function planeDir(az) {
  const a = az * DEG;
  return { dx: Math.sin(a), dy: Math.cos(a) };
}

// ── Пространственный индекс .dtm для быстрых разрезов ────────────────────────
// Сетка N×N в плоской CSR-структуре (offsets + tris) — без массивов-в-массивах,
// минимальный расход ОЗУ. Строится лениво и кэшируется в layer._sectionGrid.
const GRID_N = 64;
const GRID_MIN_TRIS = 2000;

/**
 * Лениво строит 2D-сетку по треугольникам .dtm.
 * Для мелких поверхностей (< GRID_MIN_TRIS) возвращает null — прямой проход дешевле.
 */
function ensureDtmGrid(layer) {
  if (layer._sectionGrid !== undefined) return layer._sectionGrid;
  if (!layer.verts || !layer.indices || !layer.triCount || layer.triCount < GRID_MIN_TRIS) {
    layer._sectionGrid = null;
    return null;
  }

  const N = GRID_N;
  const verts = layer.verts;
  const idx = layer.indices;
  const triCount = layer.triCount;

  // Габарит поверхности по X/Y.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    const x = verts[i], y = verts[i + 1];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const spanX = (maxX - minX) || 1;
  const spanY = (maxY - minY) || 1;
  const invW = N / spanX;
  const invH = N / spanY;

  // Диапазон ячеек треугольника по его AABB (результат в out[0..3]).
  const range = [0, 0, 0, 0];
  const cellRange = (t) => {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const x0 = verts[a], x1 = verts[b], x2 = verts[c];
    const y0 = verts[a + 1], y1 = verts[b + 1], y2 = verts[c + 1];
    let tminX = x0 < x1 ? x0 : x1; if (x2 < tminX) tminX = x2;
    let tmaxX = x0 > x1 ? x0 : x1; if (x2 > tmaxX) tmaxX = x2;
    let tminY = y0 < y1 ? y0 : y1; if (y2 < tminY) tminY = y2;
    let tmaxY = y0 > y1 ? y0 : y1; if (y2 > tmaxY) tmaxY = y2;
    let tx0 = Math.floor((tminX - minX) * invW);
    let tx1 = Math.floor((tmaxX - minX) * invW);
    let ty0 = Math.floor((tminY - minY) * invH);
    let ty1 = Math.floor((tmaxY - minY) * invH);
    if (tx0 < 0) tx0 = 0; if (tx1 > N - 1) tx1 = N - 1;
    if (ty0 < 0) ty0 = 0; if (ty1 > N - 1) ty1 = N - 1;
    range[0] = tx0; range[1] = tx1; range[2] = ty0; range[3] = ty1;
  };

  // Проход 1: количество треугольников в каждой ячейке.
  const counts = new Uint32Array(N * N);
  for (let t = 0; t < triCount; t++) {
    cellRange(t);
    for (let cy = range[2]; cy <= range[3]; cy++) {
      const row = cy * N;
      for (let cx = range[0]; cx <= range[1]; cx++) counts[row + cx]++;
    }
  }

  // Префиксные суммы → смещения ячеек в плоском массиве tris.
  const offsets = new Uint32Array(N * N + 1);
  for (let i = 0; i < N * N; i++) offsets[i + 1] = offsets[i] + counts[i];

  // Проход 2: заполнение CSR.
  const cursor = offsets.slice(0, N * N);
  const tris = new Uint32Array(offsets[N * N]);
  for (let t = 0; t < triCount; t++) {
    cellRange(t);
    for (let cy = range[2]; cy <= range[3]; cy++) {
      const row = cy * N;
      for (let cx = range[0]; cx <= range[1]; cx++) {
        const cell = row + cx;
        tris[cursor[cell]++] = t;
      }
    }
  }

  layer._sectionGrid = {
    N, minX, minY, maxX, maxY,
    cellW: spanX / N, cellH: spanY / N, invW, invH,
    offsets, tris,
  };
  return layer._sectionGrid;
}

/**
 * Пересечение треугольника t с вертикальной плоскостью без аллокаций.
 * Пишет отрезок {s1,z1,s2,z2} в out, если после обрезки по [sMin, sMax] он непуст.
 * nx, ny — горизонтальная нормаль плоскости; dx, dy — направление вдоль неё.
 */
function intersectTriangleToOut(layer, t, ox, oy, dx, dy, nx, ny, sMin, sMax, out) {
  const verts = layer.verts;
  const idx = layer.indices;
  const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
  const x0 = verts[a], y0 = verts[a + 1], z0 = verts[a + 2];
  const x1 = verts[b], y1 = verts[b + 1], z1 = verts[b + 2];
  const x2 = verts[c], y2 = verts[c + 1], z2 = verts[c + 2];

  const d0 = (x0 - ox) * nx + (y0 - oy) * ny;
  const d1 = (x1 - ox) * nx + (y1 - oy) * ny;
  const d2 = (x2 - ox) * nx + (y2 - oy) * ny;

  // Треугольник целиком по одну сторону плоскости — пересечения нет.
  if ((d0 > 1e-9 && d1 > 1e-9 && d2 > 1e-9) ||
      (d0 < -1e-9 && d1 < -1e-9 && d2 < -1e-9)) return;

  // Крайние точки пересечения (по координате s вдоль плоскости).
  let minS = 0, zAtMinS = 0, maxS = 0, zAtMaxS = 0;
  let count = 0;

  const addPoint = (hx, hy, hz) => {
    const s = (hx - ox) * dx + (hy - oy) * dy;
    if (count === 0) {
      minS = maxS = s; zAtMinS = zAtMaxS = hz; count = 1; return;
    }
    // Дубликаты точек (совпадающие s и z) отбрасываем, как и раньше.
    if (Math.abs(s - minS) < 1e-6 && Math.abs(hz - zAtMinS) < 1e-6) return;
    if (Math.abs(s - maxS) < 1e-6 && Math.abs(hz - zAtMaxS) < 1e-6) return;
    if (s < minS) { minS = s; zAtMinS = hz; }
    if (s > maxS) { maxS = s; zAtMaxS = hz; }
    count++;
  };

  // Вершины, лежащие на плоскости.
  if (Math.abs(d0) < 1e-9) addPoint(x0, y0, z0);
  if (Math.abs(d1) < 1e-9) addPoint(x1, y1, z1);
  if (Math.abs(d2) < 1e-9) addPoint(x2, y2, z2);

  // Рёбра, пересекающие плоскость.
  const edge = (xa, ya, za, xb, yb, zb, da, db) => {
    if ((da > 0 && db < 0) || (da < 0 && db > 0)) {
      const tt = da / (da - db);
      addPoint(xa + (xb - xa) * tt, ya + (yb - ya) * tt, za + (zb - za) * tt);
    }
  };
  edge(x0, y0, z0, x1, y1, z1, d0, d1);
  edge(x1, y1, z1, x2, y2, z2, d1, d2);
  edge(x2, y2, z2, x0, y0, z0, d2, d0);

  if (count < 2) return;

  // Обрезка по [sMin, sMax] на скалярах (аналог clipSeg).
  let s1 = minS, zz1 = zAtMinS, s2 = maxS, zz2 = zAtMaxS;
  if (s2 < sMin || s1 > sMax) return;
  if (s1 < sMin) {
    const tt = (sMin - s1) / (s2 - s1);
    zz1 = zz1 + (zz2 - zz1) * tt;
    s1 = sMin;
  }
  if (s2 > sMax) {
    const tt = (sMax - s1) / (s2 - s1);
    zz2 = zz1 + (zz2 - zz1) * tt;
    s2 = sMax;
  }
  out.push({ s1, z1: zz1, s2, z2: zz2 });
}

/** Пересечение прямой (s1,z1)-(s2,z2) с горизонталью z = zFloor. */
function lineAtZ(s1, z1, s2, z2, zFloor) {
  if (Math.abs(z2 - z1) < 1e-9) return null;
  const t = (zFloor - z1) / (z2 - z1);
  return { s: s1 + (s2 - s1) * t, t };
}

/**
 * Точка пересечения оси скважины с подошвой zFloor.
 * Луч скважины всегда направлен вверх — от подошвы к устью (dz > 0).
 * Если скважина не доходит до подошвы — луч математически продолжается вниз.
 */
function wellFloorVertex(well, z0, zFloor) {
  if (!well || zFloor == null) return null;
  // Подошва выше устья — угла у подошвы нет.
  if (z0 <= zFloor + 1e-6) return null;
  const hit = lineAtZ(0, z0, well.s, well.z, zFloor);
  if (!hit) return null;
  return { s: hit.s, z: zFloor, target: { s: 0, z: z0 }, angle: well.angle };
}

/** Все отрезки сечения слоя .dtm в пределах [sMin, sMax]. */
function collectSegments(layer, ox, oy, dx, dy, sMin, sMax) {
  if (!layer || !layer.verts || !layer.indices || !layer.triCount) return [];
  const out = [];
  const nx = -dy, ny = dx;

  const grid = ensureDtmGrid(layer);

  // Мелкий .dtm — прямой проход по всем треугольникам.
  if (!grid) {
    for (let t = 0; t < layer.triCount; t++) {
      intersectTriangleToOut(layer, t, ox, oy, dx, dy, nx, ny, sMin, sMax, out);
    }
    return out;
  }

  // AABB отрезка разреза в мировых координатах.
  const ax = ox + dx * sMin, ay = oy + dy * sMin;
  const bx = ox + dx * sMax, by = oy + dy * sMax;
  const qMinX = ax < bx ? ax : bx, qMaxX = ax > bx ? ax : bx;
  const qMinY = ay < by ? ay : by, qMaxY = ay > by ? ay : by;

  // Отрезок вне габарита поверхности — пересечений нет.
  if (qMaxX < grid.minX || qMinX > grid.maxX || qMaxY < grid.minY || qMinY > grid.maxY) return [];

  const N = grid.N;
  let cx0 = Math.floor((qMinX - grid.minX) * grid.invW);
  let cx1 = Math.floor((qMaxX - grid.minX) * grid.invW);
  let cy0 = Math.floor((qMinY - grid.minY) * grid.invH);
  let cy1 = Math.floor((qMaxY - grid.minY) * grid.invH);
  if (cx0 < 0) cx0 = 0; if (cx1 > N - 1) cx1 = N - 1;
  if (cy0 < 0) cy0 = 0; if (cy1 > N - 1) cy1 = N - 1;

  // Вдоль отрезка разреза попадает лишь несколько сотен треугольников.
  const visited = new Set();
  for (let cy = cy0; cy <= cy1; cy++) {
    const y0 = grid.minY + cy * grid.cellH;
    const y1 = y0 + grid.cellH;
    for (let cx = cx0; cx <= cx1; cx++) {
      const x0 = grid.minX + cx * grid.cellW;
      const x1 = x0 + grid.cellW;

      // Знаковые расстояния 4 углов ячейки до плоскости разреза.
      const d00 = (x0 - ox) * nx + (y0 - oy) * ny;
      const d10 = (x1 - ox) * nx + (y0 - oy) * ny;
      const d01 = (x0 - ox) * nx + (y1 - oy) * ny;
      const d11 = (x1 - ox) * nx + (y1 - oy) * ny;
      // Ячейка целиком по одну сторону плоскости — пропускаем.
      if ((d00 > 1e-6 && d10 > 1e-6 && d01 > 1e-6 && d11 > 1e-6) ||
          (d00 < -1e-6 && d10 < -1e-6 && d01 < -1e-6 && d11 < -1e-6)) continue;

      const cell = cy * N + cx;
      const kEnd = grid.offsets[cell + 1];
      for (let k = grid.offsets[cell]; k < kEnd; k++) {
        const t = grid.tris[k];
        if (visited.has(t)) continue;
        visited.add(t);
        intersectTriangleToOut(layer, t, ox, oy, dx, dy, nx, ny, sMin, sMax, out);
      }
    }
  }
  return out;
}

// ── Векторная математика для ручных размеров ─────────────────────────────────

/** Нормализация угла в (-PI, PI]. */
function normAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a <= -Math.PI) a += Math.PI * 2;
  return a;
}

/** Нормализация угла в [0, 2PI). */
function norm2pi(a) {
  a %= Math.PI * 2;
  if (a < 0) a += Math.PI * 2;
  return a;
}

/** Попадает ли угол a в дугу от a0 до a1 (с учётом направления). */
function angleInArc(a, a0, a1, ccw) {
  a = norm2pi(a); a0 = norm2pi(a0); a1 = norm2pi(a1);
  const eps = 0.06;
  if (!ccw) {
    if (a0 <= a1) return a >= a0 - eps && a <= a1 + eps;
    return a >= a0 - eps || a <= a1 + eps;
  }
  if (a1 <= a0) return a >= a1 - eps && a <= a0 + eps;
  return a >= a1 - eps || a <= a0 + eps;
}

/** Пересечение двух прямых, заданных отрезками в мировых (s,z). */
function lineIntersect(l1, l2) {
  const x1 = l1.s1, y1 = l1.z1, x2 = l1.s2, y2 = l1.z2;
  const x3 = l2.s1, y3 = l2.z1, x4 = l2.s2, y4 = l2.z2;
  const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(den) < 1e-9) return null;
  const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den;
  return { s: x1 + (x2 - x1) * t, z: y1 + (y2 - y1) * t };
}

/** Параллельны ли два отрезка (по направлению). */
function isParallel(l1, l2) {
  const ax = l1.s2 - l1.s1, ay = l1.z2 - l1.z1;
  const bx = l2.s2 - l2.s1, by = l2.z2 - l2.z1;
  const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
  if (la < 1e-9 || lb < 1e-9) return true;
  return Math.abs(ax * by - ay * bx) / (la * lb) < 0.02;
}

/** Выбор луча прямой, направленного в сторону целевого угла. */
function rayToward(a, target) {
  const d = Math.abs(normAngle(a - target));
  return d <= Math.PI / 2 ? a : a + Math.PI;
}

// ── Скачивание файлов ────────────────────────────────────────────────────────
// PDF собирается общим многостраничным генератором canvasesToPdfBlob
// из js/ui/planExport.js (импортируется выше).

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

// ── Модал ────────────────────────────────────────────────────────────────────

export function createSectionModal({ state, renderPlanSheet }) {
  const modal = document.getElementById('sectionModal');
  const canvas = document.getElementById('sectionCanvas');
  const wrap = canvas.parentElement;
  const selWell = document.getElementById('sectionWell');
  const selFact = document.getElementById('sectionFactDtm');
  const selProj = document.getElementById('sectionProjDtm');
  const inpHalf = document.getElementById('sectionHalfWidth');
  const btnPrev = document.getElementById('sectionPrev');
  const btnNext = document.getElementById('sectionNext');
  const btnFit = document.getElementById('sectionFit');
  const btnLinear = document.getElementById('sectionDimLinear');
  const btnParallel = document.getElementById('sectionDimParallel');
  const btnAngle = document.getElementById('sectionDimAngle');
  const btnDelete = document.getElementById('sectionDimDelete');
  const btnExport = document.getElementById('sectionExport');
  const btnClose = document.getElementById('sectionClose');
  const backdrop = modal.querySelector('.modal-backdrop');

  // ── Мобильная шапка: спойлер дополнительных настроек ──
  const btnExportTop = document.getElementById('sectionExportTop');
  const btnToggleExtra = document.getElementById('sectionToggleExtra');
  const extraControls = document.getElementById('sectionExtraControls');

  // ── Окно пакетного экспорта (план блока + разрезы скважин) ──
  const exportModal = document.getElementById('sectionExportModal');
  const exportBackdrop = exportModal ? exportModal.querySelector('.modal-backdrop') : null;
  const inpAuthor = document.getElementById('sectionAuthor');
  const chkPlan = document.getElementById('sectionExportPlan');
  const selPlanOrientation = document.getElementById('sectionPlanOrientation');
  const inpPlanScale = document.getElementById('sectionPlanScale');
  const inpSectionScale = document.getElementById('sectionSectionScale');
  const selExportFormat = document.getElementById('sectionExportFormat');
  const wellsGrid = document.getElementById('sectionWellsGrid');
  const btnWellsAll = document.getElementById('sectionWellsAll');
  const btnWellsNone = document.getElementById('sectionWellsNone');
  const exportStatus = document.getElementById('sectionExportStatus');
  const btnExportDownload = document.getElementById('sectionExportDownload');
  const btnExportCancel = document.getElementById('sectionExportCancel');

  // Разовая рукописная подпись: только в памяти canvas, нигде не сохраняется.
  const signaturePad = createSignaturePad(
    document.getElementById('sectionSignature'),
    document.getElementById('sectionSignatureClear')
  );

  const g2d = canvas.getContext('2d');

  let ctx = null;                 // { layer, stringId, wells, data }
  let cam = { s: 0, z: 0, scale: 1 };
  let scene = null;
  let dpr = 1;
  let fitted = false;

  // ── Правки размеров (в памяти по ID скважины, пока открыт модал) ──
  const dimMemory = new Map();    // wellKey -> { vert, offset, radii, manual[], hidden:Set }
  let hits = [];                  // экранная геометрия размеров для hit-test
  let dimTool = null;             // 'linear' | 'parallel' | 'angle' | null
  let pending = [];               // накопленные выборы незавершённого размера
  let hoverSnap = null;           // текущая привязка/курсор {s,z,kind}
  let drag = null;                // активное перетаскивание размера
  let selected = null;            // выделенный размер {kind,id}
  let lastPointerType = 'mouse';  // тип последнего указателя (mouse/touch/pen)

  // ── Данные ──
  /** Слой-поверхность по id: только .dtm (триангуляция). */
  function findSurfaceLayer(id) {
    if (!id) return null;
    return state.layers.find(L => L.id === id && L.kind === 'dtm') || null;
  }

  function currentWell() {
    if (!ctx || !ctx.wells || !ctx.wells.length) return null;
    return ctx.wells[Math.max(0, selWell.selectedIndex)] || null;
  }

  function surveyValues() {
    if (!ctx) return {};
    return (ctx.data && ctx.data[ctx.stringId]) || {};
  }

  /** Название блока — имя слоя текущей выбранной скважины без расширения. */
  function blockName() {
    return blockNameOf(ctx && ctx.layer);
  }

  // ── Память правок размеров по скважине ──
  /** Стабильный ключ скважины для хранения правок размеров. */
  function wellKeyOf(w) {
    if (!w) return 'default';
    if (w.key != null) return String(w.key);
    if (w.num != null && w.num !== '') return 'n' + w.num;
    return 'default';
  }

  /** Состояние размеров скважины: смещения авторазмеров, радиусы дуг, ручные и скрытые. */
  function dimStateFor(w) {
    const k = wellKeyOf(w);
    let st = dimMemory.get(k);
    if (!st) {
      st = {
        vert: 0,      // горизонтальный вынос вертикального размера между забоями, px
        offset: 0,    // вертикальный вынос горизонтального размера отклонения, px
        radii: {
          slope: SLOPE_RADIUS,
          proj: PROJ_WELL_RADIUS,
          fact: FACT_WELL_RADIUS,
          projFb: 34, // фолбэк-дуги у устья (нет горизонта zFloor)
          factFb: 60,
        },
        manual: [],   // [{ id, type, ... }]
        hidden: new Set(), // скрытые автоматические размеры (id)
      };
      dimMemory.set(k, st);
    }
    return st;
  }

  // Подошва уступа ищется строго ниже устья: минимальный перепад от устья, м.
  const FLOOR_MIN_DROP = 2;
  // Допуск по высоте относительно забоя проектной скважины, м.
  const FLOOR_TOL = 4;

  /**
   * Разбор проектного профиля в плоскости разреза.
   * Горизонтальные участки → подошва уступа (zFloor), наклонные → откос.
   * Подошва выбирается строго ниже устья и ближайшая по высоте к забою
   * проектной скважины, чтобы дуги углов всегда стояли на нижней подошве,
   * а не на верхней площадке на уровне устья.
   * sProj — горизонтальная координата забоя проектной скважины: по ней
   * выбирается откос, ближайший к скважине.
   */
  function analyzeProjectSurface(segs, zCollar, zProj, sProj) {
    const horiz = [], slopes = [];
    for (const s of segs) {
      const ds = Math.abs(s.s2 - s.s1);
      const dz = Math.abs(s.z2 - s.z1);
      const dist = Math.abs((s.s1 + s.s2) / 2);
      if (ds > 0.5 && dz > 0.5) {
        slopes.push({ seg: s, angle: Math.atan2(dz, ds) / DEG, dist });
      } else if (ds > 0.5 && dz <= 0.5) {
        horiz.push({ seg: s, z: (s.z1 + s.z2) / 2, dist });
      }
    }

    // 1. Подошва: только площадки ниже устья — верхняя площадка на уровне
    //    устья подошвой уступа не является и отбрасывается.
    const below = horiz.filter(h => h.z < zCollar - FLOOR_MIN_DROP);
    let horizon = null;
    if (zProj != null) {
      // Ближайшая по высоте к забою проектной скважины площадка в рабочей зоне.
      for (const h of below) {
        const dz = Math.abs(h.z - zProj);
        if (dz > FLOOR_TOL) continue;
        if (!horizon || dz < horizon.dz || (dz === horizon.dz && h.dist < horizon.dist)) {
          horizon = { seg: h.seg, z: h.z, dist: h.dist, dz };
        }
      }
    } else if (below.length) {
      // Забоя нет — берём ближайшую площадку под устьем.
      horizon = below.reduce((a, b) => (b.z > a.z ? b : a));
    }

    // 2. Откос рабочего уступа: наклонный участок, который целиком лежит
    //    в пределах высоты уступа [zFloor, zCollar] и не уходит вниз ниже
    //    подошвы (иначе это откос следующего нижнего уступа).
    const zFloor = horizon ? horizon.z : zProj;
    // Крутизна откоса рабочего уступа: 35°…88°.
    const SLOPE_MIN_ANGLE = 35;
    const SLOPE_MAX_ANGLE = 88;

    // Опорная координата скважины на уровне подошвы: пересечение оси
    // проектной скважины с zFloor (для вертикальной скважины — устье s = 0).
    let sRef = 0;
    if (sProj != null) {
      const axisHit = (zProj != null && zFloor != null)
        ? lineAtZ(0, zCollar, sProj, zProj, zFloor)
        : null;
      sRef = axisHit ? axisHit.s : sProj;
    }

    /** Горизонтальная координата откоса на уровне подошвы (или середина). */
    const slopeSAtFloor = s => {
      const hit = zFloor != null
        ? lineAtZ(s.seg.s1, s.seg.z1, s.seg.s2, s.seg.z2, zFloor)
        : null;
      return hit ? hit.s : (s.seg.s1 + s.seg.s2) / 2;
    };

    let slope = null;
    if (zFloor != null) {
      let best = null;
      for (const s of slopes) {
        const zLo = Math.min(s.seg.z1, s.seg.z2);
        const zHi = Math.max(s.seg.z1, s.seg.z2);
        // Оба конца не ниже подошвы, верх заметно выше неё и не выше устья:
        // сегмент должен пересекать интервал высот [zFloor + 0.5, zCollar].
        if (zLo < zFloor - 0.5) continue;
        if (zHi < zFloor + 0.5) continue;
        if (zLo > zCollar + 0.5) continue;
        if (s.angle < SLOPE_MIN_ANGLE || s.angle > SLOPE_MAX_ANGLE) continue;
        // Из нескольких откосов берём ближайший к скважине по горизонтали.
        const dWell = Math.abs(slopeSAtFloor(s) - sRef);
        if (!best || dWell < best.dWell) best = { ...s, dWell };
      }
      slope = best;
    }
    if (!slope) {
      // Фолбэк: ближайший к скважине наклонный участок в пределах уступа
      // (без ограничения крутизны) — только чтобы размер не пропадал.
      for (const s of slopes) {
        const zLo = Math.min(s.seg.z1, s.seg.z2);
        // Откос верхней площадки на уровне устья — не наш случай.
        if (zLo >= zCollar - FLOOR_MIN_DROP) continue;
        // Уходящий ниже подошвы откос следующего уступа игнорируем.
        if (zFloor != null && zLo < zFloor - 0.5) continue;
        const dWell = Math.abs(slopeSAtFloor(s) - sRef);
        if (!slope || dWell < slope.dWell) slope = { ...s, dWell };
      }
    }

    return { slope, horizon, zFloor };
  }

  function buildScene() {
    // Режим произвольного разреза по линии A–B (2D-карта).
    if (ctx && ctx.mode === 'line') {
      const dxRaw = ctx.p2.x - ctx.p1.x, dyRaw = ctx.p2.y - ctx.p1.y;
      const len = Math.hypot(dxRaw, dyRaw);
      if (len < 1e-6) { scene = null; return; }
      const dx = dxRaw / len, dy = dyRaw / len;
      const az = ((Math.atan2(dx, dy) / DEG) + 360) % 360;

      const factLayer = findSurfaceLayer(selFact.value);
      const projLayer = findSurfaceLayer(selProj.value);
      const factSegs = collectSegments(factLayer, ctx.p1.x, ctx.p1.y, dx, dy, 0, len);
      const projSegs = collectSegments(projLayer, ctx.p1.x, ctx.p1.y, dx, dy, 0, len);

      scene = {
        mode: 'line', well: { key: 'free_section' }, p1: ctx.p1, p2: ctx.p2,
        len, az, sMin: 0, sMax: len, factSegs, projSegs,
        projWell: null, factWell: null, projDims: null, zFloor: null,
        slopeVertex: null, projWellVertex: null, factWellVertex: null,
        hasFact: !!factLayer, hasProj: !!projLayer,
      };
      return;
    }

    const w = currentWell();
    if (!w || !w.point) { scene = null; return; }

    const p = w.point;
    const az = num(p.d[8]);       // D9
    const dip = num(p.d[9]);      // D10
    const projDepth = num(p.d[3]); // D4
    const half = Math.max(1, num(inpHalf.value) || 20);
    const sMin = -half, sMax = half;

    const ox = p.x, oy = p.y, z0 = p.z;
    const dir = az != null ? planeDir(az) : { dx: 0, dy: 1 };

    const factLayer = findSurfaceLayer(selFact.value);
    const projLayer = findSurfaceLayer(selProj.value);

    const factSegs = collectSegments(factLayer, ox, oy, dir.dx, dir.dy, sMin, sMax);
    const projSegs = collectSegments(projLayer, ox, oy, dir.dx, dir.dy, sMin, sMax);

    // Проектная скважина: от устья по D10 и D4.
    const projWell = (dip != null && projDepth != null && projDepth > 0)
      ? {
          s: projDepth * Math.cos(dip * DEG),
          z: z0 + projDepth * Math.sin(dip * DEG),
          depth: projDepth,
          angle: Math.abs(dip),
        }
      : null;

    // Фактическая скважина: глубина/угол из таблицы промера.
    const vals = surveyValues()[w.key] || {};
    const factDepth = num(vals.depth);
    const factAngleRaw = num(vals.angle);
    let factWell = null;
    if (factDepth != null && factDepth > 0) {
      // Если факт. угол пуст — берём проектный D10. Угол — от горизонтали вниз.
      const angle = factAngleRaw != null ? Math.abs(factAngleRaw) : (dip != null ? Math.abs(dip) : null);
      if (angle != null) {
        const fdip = -angle * DEG; // вниз от горизонтали
        factWell = {
          s: factDepth * Math.cos(fdip),
          z: z0 + factDepth * Math.sin(fdip),
          depth: factDepth,
          angle,
        };
      }
    }

    const projDims = analyzeProjectSurface(
      projSegs, z0, projWell ? projWell.z : null, projWell ? projWell.s : null);
    const zFloor = projDims.zFloor;

    // Вершина угла откоса — пересечение наклонного сегмента с подошвой zFloor.
    let slopeVertex = null;
    if (zFloor != null && projDims.slope) {
      const sg = projDims.slope.seg;
      const hit = lineAtZ(sg.s1, sg.z1, sg.s2, sg.z2, zFloor);
      if (hit) {
        // Луч вдоль откоса всегда вверх от подошвы (dz > 0).
        let ds = sg.s2 - sg.s1;
        let dz = sg.z2 - sg.z1;
        if (dz < 0) { ds = -ds; dz = -dz; }
        if (dz > 1e-9) {
          slopeVertex = {
            s: hit.s, z: zFloor,
            target: { s: hit.s + ds, z: zFloor + dz },
            angle: projDims.slope.angle,
          };
        }
      }
    }

    // Точки пересечения осей скважин с горизонтом (луч продолжается вниз).
    const projWellVertex = wellFloorVertex(projWell, z0, zFloor);
    const factWellVertex = wellFloorVertex(factWell, z0, zFloor);

    scene = {
      well: w, p, az, dip, z0, sMin, sMax,
      factSegs, projSegs, projWell, factWell,
      projDims, zFloor, slopeVertex, projWellVertex, factWellVertex,
      hasFact: !!factLayer,
      hasProj: !!projLayer,
    };
  }

  // ── Цвета ──
  function themeColors(exportMode) {
    if (exportMode) {
      // Печать: белый лист, чёрные линии и текст, серая сетка горизонтов.
      return {
        bg: '#ffffff', fact: '#000000', proj: '#e11d48',
        actual: '#2563eb', text: '#000000', dim: '#000000', grid: '#c8c8c8',
        // Линейные размеры при экспорте — всегда чёрные.
        dimLine: '#000000',
      };
    }
    const dark = state.theme === 'dark';
    const css = getComputedStyle(document.documentElement);
    const text = css.getPropertyValue('--text').trim() || (dark ? '#f1f5f9' : '#0f172a');
    return {
      bg: dark ? '#0f172a' : '#ffffff',
      fact: dark ? text : '#000000',
      proj: '#e11d48',
      actual: '#2563eb',
      text,
      dim: css.getPropertyValue('--text-dim').trim() || '#64748b',
      grid: dark ? '#334155' : '#e2e8f0',
      // Линейные размеры: чёрный в светлой теме, контрастный --text в тёмной.
      dimLine: dark ? text : '#000000',
    };
  }

  // ── Отрисовка ──
  // Горизонтальная сетка с фиксированным шагом 8 м от отметки горизонта.
  // Вертикальные линии и подписи по оси s не рисуются.
  const GRID_STEP = 8;

  function drawGrid(g, W, H, camera, C, X, Y) {
    const zMin = camera.z - (H / 2) / camera.scale;
    const zMax = camera.z + (H / 2) / camera.scale;
    // Базовая отметка: целый горизонт (840 → ..., 824, 832, 840, 848, ...).
    const zBase = scene && scene.zFloor != null ? Math.round(scene.zFloor) : 0;
    // На глубоком разрезе через весь карьер шаг 8 м слишком плотный — берём 20 м.
    const step = (zMax - zMin) > 100 ? 20 : GRID_STEP;

    g.strokeStyle = C.grid;
    g.lineWidth = 1;
    g.fillStyle = C.dim;
    g.font = '10px system-ui, sans-serif';
    g.textAlign = 'left';
    // Подпись рисуется НАД линией сетки, чтобы линия не перечёркивала текст.
    g.textBaseline = 'bottom';

    const kMin = Math.ceil((zMin - zBase) / step);
    const kMax = Math.floor((zMax - zBase) / step);
    for (let k = kMin; k <= kMax; k++) {
      const z = zBase + k * step;
      const y = Y(z);
      g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
      g.fillText(`гор. ${z.toFixed(0)}`, 7, y - 4);
    }
  }

  // Залитая острая стрелка по ГОСТ: узкий вытянутый клин.
  // Длина ~9.5 px, полуширина у основания ~2.1 px (угол при вершине ~24°).
  const ARROW_LEN = 9.5;
  const ARROW_HALF = 2.1;

  /**
   * Залитая стрелка-клин по ГОСТ.
   * (x, y) — остриё, ang — направление острия (рад), color — цвет заливки.
   */
  function drawArrow(g, x, y, ang, color) {
    const bx = x - Math.cos(ang) * ARROW_LEN;
    const by = y - Math.sin(ang) * ARROW_LEN;
    const nx = -Math.sin(ang) * ARROW_HALF;
    const ny = Math.cos(ang) * ARROW_HALF;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(bx + nx, by + ny);
    g.lineTo(bx - nx, by - ny);
    g.closePath();
    g.fillStyle = color;
    g.fill();
  }

  /**
   * Стрелки на концах линейного размера (p1 → p2).
   * Если размерная линия достаточно длинная — стрелки внутри, остриём к
   * выносным линиям. Если короче MIN_ARROW_LEN — стрелки снаружи, остриём внутрь,
   * с короткими выносными хвостиками размерной линии.
   */
  const MIN_ARROW_LEN = 22;
  function drawDimArrows(g, x1, y1, x2, y2, color) {
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) return;
    const ux = dx / len, uy = dy / len;
    const ang = Math.atan2(uy, ux);

    g.strokeStyle = color;
    g.lineWidth = 1.2;

    if (len >= MIN_ARROW_LEN) {
      // Длинная линия: стрелки внутри, остриё в концах, направлено наружу.
      drawArrow(g, x1, y1, ang + Math.PI, color);
      drawArrow(g, x2, y2, ang, color);
    } else {
      // Короткая линия: стрелки снаружи, остриё в концах, направлено внутрь.
      drawArrow(g, x1, y1, ang, color);
      drawArrow(g, x2, y2, ang + Math.PI, color);
      // Короткие выносные хвостики размерной линии наружу от оснований стрелок.
      const tail = ARROW_LEN + 4;
      g.beginPath();
      g.moveTo(x1 - ux * ARROW_LEN, y1 - uy * ARROW_LEN);
      g.lineTo(x1 - ux * tail, y1 - uy * tail);
      g.moveTo(x2 + ux * ARROW_LEN, y2 + uy * ARROW_LEN);
      g.lineTo(x2 + ux * tail, y2 + uy * tail);
      g.stroke();
    }
  }

  /**
   * Геометрия дуги углового размера: кратчайший путь между горизонтальным
   * опорным лучом aHor и лучом линии aLine, а также экранная позиция подписи
   * (середина дуги, смещённая наружу). Используется и для отрисовки, и для
   * предварительного расчёта зазоров между подписями соседних дуг.
   */
  function arcGeom(vx, vy, radius, aHor, aLine) {
    let delta = normAngle(aLine - aHor);
    // Кратчайший путь: тупой угол не рисуем — берём горизонталь с другой стороны.
    if (Math.abs(delta) > Math.PI / 2) {
      aHor += Math.PI;
      delta = normAngle(aLine - aHor);
    }
    const aEnd = aHor + delta;
    const ccw = delta < 0;
    const sgn = delta >= 0 ? 1 : -1;
    const mid = aHor + delta / 2;
    const lr = radius + 7;
    return {
      aHor, aEnd, ccw, sgn, mid,
      lx: vx + Math.cos(mid) * lr,
      ly: vy + Math.sin(mid) * lr,
    };
  }

  /**
   * Дуга углового размера по кратчайшему пути между горизонтальным опорным
   * лучом aHor и лучом линии aLine. Раствор дуги всегда <= 90°: если угол
   * получился тупым, горизонтальный луч автоматически разворачивается в
   * противоположную сторону (влево/вправо). Стрелки — по касательным,
   * подпись — посередине дуги снаружи.
   */
  function drawArcDim(g, vx, vy, radius, aHor, aLine, color, label, bg, id) {
    const geom = arcGeom(vx, vy, radius, aHor, aLine);
    const { aEnd, ccw, sgn, mid, lx, ly } = geom;

    g.strokeStyle = color;
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(vx, vy, radius, geom.aHor, aEnd, ccw);
    g.stroke();

    // Залитые стрелки на концах дуги, остриё строго по касательной.
    drawArrow(g, vx + Math.cos(geom.aHor) * radius, vy + Math.sin(geom.aHor) * radius,
      geom.aHor - sgn * Math.PI / 2, color);
    drawArrow(g, vx + Math.cos(aEnd) * radius, vy + Math.sin(aEnd) * radius,
      aEnd + sgn * Math.PI / 2, color);

    // Подпись строго посередине дуги, снаружи, повёрнутая по касательной.
    g.save();
    g.translate(lx, ly);
    let rot = normAngle(mid + Math.PI / 2);
    // Не вверх ногами: если угол вне (-90°, +90°], добавляем 180°.
    if (rot > Math.PI / 2 || rot <= -Math.PI / 2) rot += Math.PI;
    g.rotate(rot);
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    // Компактная подложка цветом фона под реальными границами текста.
    const m = g.measureText(label);
    const tw = m.width;
    const asc = m.actualBoundingBoxAscent || 6;
    const desc = m.actualBoundingBoxDescent || 6;
    if (bg) {
      g.fillStyle = bg;
      g.fillRect(-tw / 2 - 2, -asc - 1, tw + 4, asc + desc + 2);
    }
    // Белая обводка под цифрами градусов — чтобы они не сливались с линиями.
    g.strokeStyle = '#ffffff';
    g.lineWidth = 3;
    g.lineJoin = 'round';
    g.strokeText(label, 0, 0);
    g.fillStyle = color;
    g.fillText(label, 0, 0);
    g.restore();

    return {
      kind: 'arc', id: id || null,
      cx: vx, cy: vy, r: radius, a0: geom.aHor, a1: aEnd, ccw,
      label: { x: lx - tw / 2, y: ly - 8, w: tw, h: 16 },
    };
  }

  /** Фолбэк: угол наклона скважины от горизонтали у устья (нет подошвы zFloor). */
  function drawWellAngle(g, cx, cy, well, color, radius, bg, id) {
    if (!well) return null;
    // Раствор дуги ограничен 90° — больше угол наклона скважины не бывает.
    const ang = Math.min(Math.abs(well.angle), 90) * DEG;
    // Луч скважины идёт вниз от устья: вправо при s > 0, влево при s < 0.
    const dir = well.s >= 0 ? 1 : -1;
    const aHor = dir > 0 ? 0 : Math.PI;
    const aLine = aHor + dir * ang;
    return drawArcDim(g, cx, cy, radius, aHor, aLine, color,
      `${well.angle.toFixed(0)}°`, bg, id);
  }

  /**
   * Экранная вершина и направление луча линии для углового размера у подошвы.
   * Луч линии всегда берётся вверх от подошвы (dz > 0).
   * Возвращает { vx, vy, aLine } или null для горизонтальной линии.
   */
  function angleArcRay(X, Y, v) {
    const vx = X(v.s), vy = Y(v.z);
    // Направление вдоль линии — строго вверх от подошвы к устью.
    let ds = v.target.s - v.s;
    let dz = v.target.z - v.z;
    if (dz < 0) { ds = -ds; dz = -dz; }
    if (dz < 1e-9) return null;   // горизонтальная линия — угла нет
    const tx = X(v.s + ds), ty = Y(v.z + dz);
    return { vx, vy, aLine: Math.atan2(ty - vy, tx - vx) };
  }

  /**
   * Дуга угла между горизонталью z = zFloor и линией (откос или скважина).
   * v = { s, z, target:{s,z}, angle } — вершина на подошве и направление луча.
   * Луч линии всегда берётся вверх от подошвы (dz > 0), горизонтальный опорный
   * луч выбирается автоматически по остроте угла (см. drawArcDim).
   * opts.bg — цвет подложки под текстом (чтобы линии не перечёркивали цифры).
   */
  function drawAngleArc(g, X, Y, v, radius, color, label, opts = {}) {
    const ray = angleArcRay(X, Y, v);
    if (!ray) return null;
    return drawArcDim(g, ray.vx, ray.vy, radius, 0, ray.aLine, color, label, opts.bg, opts.id);
  }

  /** Линия подошвы z = zFloor: от левого края canvas до правого конца площадки. */
  function drawHorizonLine(g, X, Y, sc, C) {
    if (sc.zFloor == null) return;
    const h = sc.projDims && sc.projDims.horizon;
    const y = Y(sc.zFloor);
    // Конец линии — правый край площадки, но не короче зоны вершин дуг углов,
    // иначе дуги «висят» в воздухе над обрывом линии подошвы.
    let xEnd = h ? Math.max(X(h.seg.s1), X(h.seg.s2)) : X(sc.sMax);
    for (const v of [sc.slopeVertex, sc.projWellVertex, sc.factWellVertex]) {
      if (v) xEnd = Math.max(xEnd, X(v.s) + 8);
    }
    g.strokeStyle = C.proj;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(0, y);
    g.lineTo(xEnd, y);
    g.stroke();
  }

  /** Углы: от горизонта zFloor, иначе фолбэк от горизонтали у устья. */
  function drawAngles(g, X, Y, sc, C, ds, hidden) {
    const out = [];
    const hid = hidden || new Set();
    const radii = ds ? ds.radii : {
      slope: SLOPE_RADIUS, proj: PROJ_WELL_RADIUS, fact: FACT_WELL_RADIUS,
      projFb: 34, factFb: 60,
    };

    if (sc.zFloor == null) {
      // Проектная .dtm не выбрана — углы от горизонтали у устья.
      if (!hid.has('projFb')) {
        const h1 = drawWellAngle(g, X(0), Y(sc.z0), sc.projWell, C.proj, radii.projFb, C.bg, 'projFb');
        if (h1) out.push(h1);
      }
      if (sc.factWell && !hid.has('factFb')) {
        const differs = sc.projWell && Math.abs(sc.factWell.angle - sc.projWell.angle) > 0.5;
        if (differs || !sc.projWell) {
          // Зазор 26 px между проектным и фактическим радиусами — как в основном режиме.
          const h2 = drawWellAngle(g, X(0), Y(sc.z0), sc.factWell, C.actual,
            sc.projWell ? radii.factFb : radii.projFb, C.bg, 'factFb');
          if (h2) out.push(h2);
        }
      }
      return out;
    }

    // Масштаб экрана (px на метр) и высота уступа на экране.
    const scale = Math.abs(X(1) - X(0)) || 1;
    const benchHeightPx = Math.max(1, (sc.z0 - sc.zFloor) * scale);
    // Внешняя дуга не должна вылезать выше устья скважины.
    const maxR = Math.max(36, 0.82 * benchHeightPx);

    // Дуги в порядке от меньшей к большей: факт → проект → откос.
    const items = [];
    if (sc.factWellVertex && !hid.has('fact')) {
      const differs = sc.projWell && Math.abs(sc.factWell.angle - sc.projWell.angle) > 0.5;
      if (differs || !sc.projWell) {
        items.push({ v: sc.factWellVertex, r: radii.fact, color: C.actual, id: 'fact' });
      }
    }
    if (sc.projWellVertex && !hid.has('proj')) {
      items.push({ v: sc.projWellVertex, r: radii.proj, color: C.proj, id: 'proj' });
    }
    if (sc.slopeVertex && !hid.has('slope')) {
      items.push({ v: sc.slopeVertex, r: radii.slope, color: C.proj, id: 'slope' });
    }

    const drawnLabels = [];
    let prevR = 0;
    for (const it of items) {
      const ray = angleArcRay(X, Y, it.v);
      if (!ray) continue;

      // Базовый шаг радиусов: проект ≥ факт + 38 px, откос ≥ проект + 42 px.
      const gap = it.id === 'proj' ? 38 : it.id === 'slope' ? 42 : 0;
      let r = Math.min(Math.max(it.r, prevR + gap), maxR);

      // Разводим подписи: пока подпись ближе 30 px к уже нарисованной —
      // увеличиваем радиус шагом 12 px (в пределах maxR).
      let geom = arcGeom(ray.vx, ray.vy, r, 0, ray.aLine);
      while (r + 12 <= maxR &&
             drawnLabels.some(p => Math.hypot(geom.lx - p.x, geom.ly - p.y) < 30)) {
        r += 12;
        geom = arcGeom(ray.vx, ray.vy, r, 0, ray.aLine);
      }

      const h = drawAngleArc(g, X, Y, it.v, r, it.color,
        `${it.v.angle.toFixed(0)}°`, { bg: C.bg, id: it.id });
      if (h) {
        out.push(h);
        drawnLabels.push({ x: geom.lx, y: geom.ly });
        prevR = r;
      }
    }
    return out;
  }

  /**
   * Вертикальный размер между забоями проектной и фактической скважин.
   * Горизонтальные выносные линии от обоих забоев идут вправо до общей
   * вертикальной размерной линии; подпись |z_факт − z_проект| без знака минус.
   */
  function drawBottomVertical(g, X, Y, sc, C, ds) {
    if (!sc.projWell || !sc.factWell) return null;
    const dz = Math.abs(sc.factWell.z - sc.projWell.z);
    if (dz < 0.05) return null;

    const y1 = Y(sc.projWell.z), y2 = Y(sc.factWell.z);
    // Размерная линия — правее обоих забоев (плюс пользовательский вынос).
    const xDim = Math.max(X(sc.projWell.s), X(sc.factWell.s)) + 24 + (ds ? ds.vert : 0);
    const OVER = 4; // выход выносной линии за размерную, px

    g.strokeStyle = C.dimLine;
    // Тонкие горизонтальные выносные линии от забоев до размерной линии.
    g.lineWidth = 0.8;
    g.beginPath();
    g.moveTo(X(sc.projWell.s), y1); g.lineTo(xDim + OVER, y1);
    g.moveTo(X(sc.factWell.s), y2); g.lineTo(xDim + OVER, y2);
    g.stroke();

    // Вертикальная размерная линия со стрелками на концах.
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(xDim, y1); g.lineTo(xDim, y2); g.stroke();
    drawDimArrows(g, xDim, y1, xDim, y2, C.dimLine);

    // Подпись справа от размерной линии, без знака минус.
    const label = `${dz.toFixed(1)} м`;
    g.fillStyle = C.dimLine;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    const lx = xDim + 6, ly = (y1 + y2) / 2;
    g.fillText(label, lx, ly);
    const m = g.measureText(label);

    return {
      kind: 'vert', id: 'vert', x1: xDim, y1, x2: xDim, y2,
      label: { x: lx, y: ly - 8, w: m.width, h: 16 },
    };
  }

  /**
   * Горизонтальное отклонение забоя: расстояние между забоями проектной и
   * фактической скважин. Размерная линия — ниже самого нижнего забоя и ниже
   * горизонта zFloor, чтобы не пересекаться с вертикальным перебуром.
   */
  function drawBottomOffset(g, X, Y, sc, C, ds) {
    if (!sc.projWell || !sc.factWell) return null;
    const dsS = Math.abs(sc.factWell.s - sc.projWell.s);
    if (dsS < 0.05) return null;

    // Отметка размерной линии: ниже обоих забоев и ниже подошвы уступа.
    let zLow = Math.min(sc.projWell.z, sc.factWell.z);
    if (sc.zFloor != null) zLow = Math.min(zLow, sc.zFloor);
    const yDim = Y(zLow) + 26 + (ds ? ds.offset : 0); // 26 px ниже самой низкой точки
    const x1 = X(sc.projWell.s), x2 = X(sc.factWell.s);
    const OVER = 4;

    // Тонкие вертикальные выносные линии вниз от забоев.
    g.strokeStyle = C.dimLine;
    g.lineWidth = 0.8;
    g.beginPath();
    g.moveTo(x1, Y(sc.projWell.z)); g.lineTo(x1, yDim + OVER);
    g.moveTo(x2, Y(sc.factWell.z)); g.lineTo(x2, yDim + OVER);
    g.stroke();

    // Горизонтальная размерная линия со стрелками на концах.
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(x1, yDim); g.lineTo(x2, yDim); g.stroke();
    drawDimArrows(g, x1, yDim, x2, yDim, C.dimLine);

    // Подпись по центру, без знака минус.
    const label = `${dsS.toFixed(1)} м`;
    g.fillStyle = C.dimLine;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'top';
    const lx = (x1 + x2) / 2, ly = yDim + 6;
    g.fillText(label, lx, ly);
    const m = g.measureText(label);

    return {
      kind: 'offset', id: 'offset', x1, y1: yDim, x2, y2: yDim,
      label: { x: lx - m.width / 2, y: ly, w: m.width, h: 14 },
    };
  }

  // ── Ручные размеры ──────────────────────────────────────────────────────────

  /** Уникальный id ручного размера. */
  function newDimId() {
    return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  /**
   * Линейный размер (строго горизонтальный или вертикальный).
   * axis='h' — размерная линия горизонтальна, измеряется |ds|;
   * axis='v' — размерная линия вертикальна, измеряется |dz|.
   * offset — смещение размерной линии от точки A в px.
   */
  function drawLinearDim(g, X, Y, d, C) {
    const x1 = X(d.s1), y1 = Y(d.z1), x2 = X(d.s2), y2 = Y(d.z2);
    const off = d.offset || 0;
    const sgn = off >= 0 ? 1 : -1;
    const OVER = 4;

    let ax1, ay1, ax2, ay2, nx, ny, label, lx, ly, align;

    g.strokeStyle = C.dimLine;
    g.lineWidth = 0.8;

    if (d.axis === 'h') {
      const yDim = y1 + off;
      // Вертикальные выносные линии от точек до размерной линии.
      g.beginPath();
      g.moveTo(x1, y1); g.lineTo(x1, yDim + sgn * OVER);
      g.moveTo(x2, y2); g.lineTo(x2, yDim + sgn * OVER);
      g.stroke();

      g.lineWidth = 1.2;
      g.beginPath(); g.moveTo(x1, yDim); g.lineTo(x2, yDim); g.stroke();
      drawDimArrows(g, x1, yDim, x2, yDim, C.dimLine);

      label = `${Math.abs(d.s2 - d.s1).toFixed(1)} м`;
      lx = (x1 + x2) / 2;
      ly = yDim + sgn * 9;
      align = 'center';
      ax1 = x1; ay1 = yDim; ax2 = x2; ay2 = yDim;
      nx = 0; ny = 1;
    } else {
      const xDim = x1 + off;
      // Горизонтальные выносные линии от точек до размерной линии.
      g.beginPath();
      g.moveTo(x1, y1); g.lineTo(xDim + sgn * OVER, y1);
      g.moveTo(x2, y2); g.lineTo(xDim + sgn * OVER, y2);
      g.stroke();

      g.lineWidth = 1.2;
      g.beginPath(); g.moveTo(xDim, y1); g.lineTo(xDim, y2); g.stroke();
      drawDimArrows(g, xDim, y1, xDim, y2, C.dimLine);

      label = `${Math.abs(d.z2 - d.z1).toFixed(1)} м`;
      lx = xDim + sgn * 9;
      ly = (y1 + y2) / 2;
      align = sgn > 0 ? 'left' : 'right';
      ax1 = xDim; ay1 = y1; ax2 = xDim; ay2 = y2;
      nx = 1; ny = 0;
    }

    g.font = '11px system-ui, sans-serif';
    g.textAlign = align;
    g.textBaseline = 'middle';
    const m = g.measureText(label);
    let bx = lx;
    if (align === 'center') bx = lx - m.width / 2;
    else if (align === 'right') bx = lx - m.width;
    const by = ly - 8;
    if (C.bg) {
      g.fillStyle = C.bg;
      g.fillRect(bx - 2, by, m.width + 4, 16);
    }
    g.fillStyle = C.dimLine;
    g.fillText(label, lx, ly);

    return {
      kind: 'manual', id: d.id,
      x1: ax1, y1: ay1, x2: ax2, y2: ay2, nx, ny,
      label: { x: bx, y: by, w: m.width, h: 16 },
    };
  }

  /**
   * Параллельный размер: размерная линия параллельна AB, вынесена по нормали
   * на offset px. Подпись — истинное расстояние hypot(ds, dz).
   */
  function drawParallelDim(g, X, Y, d, C) {
    const x1 = X(d.s1), y1 = Y(d.z1), x2 = X(d.s2), y2 = Y(d.z2);
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) return null;

    const ux = dx / len, uy = dy / len;
    const nx = -uy, ny = ux;          // нормаль к размерной линии
    const off = d.offset || 0;
    const sgn = off >= 0 ? 1 : -1;
    const OVER = 4;
    const ext = off + sgn * OVER;

    const ax1 = x1 + nx * off, ay1 = y1 + ny * off;
    const ax2 = x2 + nx * off, ay2 = y2 + ny * off;

    // Тонкие выносные линии от измеряемых точек до размерной линии.
    g.strokeStyle = C.dimLine;
    g.lineWidth = 0.8;
    g.beginPath();
    g.moveTo(x1, y1); g.lineTo(x1 + nx * ext, y1 + ny * ext);
    g.moveTo(x2, y2); g.lineTo(x2 + nx * ext, y2 + ny * ext);
    g.stroke();

    // Размерная линия со стрелками по ГОСТ.
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(ax1, ay1); g.lineTo(ax2, ay2); g.stroke();
    drawDimArrows(g, ax1, ay1, ax2, ay2, C.dimLine);

    // Подпись «X.X м» снаружи размерной линии.
    const dist = Math.hypot(d.s2 - d.s1, d.z2 - d.z1);
    const label = `${dist.toFixed(1)} м`;
    const mx = (ax1 + ax2) / 2 + nx * sgn * 9;
    const my = (ay1 + ay2) / 2 + ny * sgn * 9;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const m = g.measureText(label);
    if (C.bg) {
      g.fillStyle = C.bg;
      g.fillRect(mx - m.width / 2 - 2, my - 8, m.width + 4, 16);
    }
    g.fillStyle = C.dimLine;
    g.fillText(label, mx, my);

    return {
      kind: 'manual', id: d.id,
      x1: ax1, y1: ay1, x2: ax2, y2: ay2, nx, ny,
      label: { x: mx - m.width / 2, y: my - 8, w: m.width, h: 16 },
    };
  }

  /**
   * Угловой размер между двумя прямыми. Вершина — пересечение прямых,
   * сектор выбирается по точке третьего тапа, радиус — расстояние до неё.
   */
  function drawAngleDim(g, X, Y, d, C) {
    const v = lineIntersect(d.l1, d.l2);
    if (!v) return null;
    const vx = X(v.s), vy = Y(v.z);

    // Направления прямых в экранных координатах (через переданные X/Y,
    // чтобы корректно работать и при экспорте PNG с другим масштабом).
    const p1ax = X(d.l1.s1), p1ay = Y(d.l1.z1);
    const p1bx = X(d.l1.s2), p1by = Y(d.l1.z2);
    const p2ax = X(d.l2.s1), p2ay = Y(d.l2.z1);
    const p2bx = X(d.l2.s2), p2by = Y(d.l2.z2);

    let a1 = Math.atan2(p1by - p1ay, p1bx - p1ax);
    let a2 = Math.atan2(p2by - p2ay, p2bx - p2ax);

    const tapX = X(d.tapS), tapY = Y(d.tapZ);
    const tapAng = Math.atan2(tapY - vy, tapX - vx);
    a1 = rayToward(a1, tapAng);
    a2 = rayToward(a2, tapAng);

    const delta = normAngle(a2 - a1);
    if (Math.abs(delta) < 1e-4) return null;

    const r = Math.max(20, d.radius || 60);
    const aEnd = a1 + delta;
    const ccw = delta < 0;

    g.strokeStyle = C.dimLine;
    g.lineWidth = 1.2;
    g.beginPath();
    g.arc(vx, vy, r, a1, aEnd, ccw);
    g.stroke();

    // Залитые стрелки по касательной на концах дуги.
    const t1 = a1 + (delta > 0 ? Math.PI / 2 : -Math.PI / 2);
    drawArrow(g, vx + Math.cos(a1) * r, vy + Math.sin(a1) * r, t1 + Math.PI, C.dimLine);
    const t2 = aEnd + (delta > 0 ? Math.PI / 2 : -Math.PI / 2);
    drawArrow(g, vx + Math.cos(aEnd) * r, vy + Math.sin(aEnd) * r, t2, C.dimLine);

    // Подпись по касательной посередине дуги с компактной подложкой.
    const mid = a1 + delta / 2;
    const lr = r + 7;
    const lx = vx + Math.cos(mid) * lr;
    const ly = vy + Math.sin(mid) * lr;
    const label = `${(Math.abs(delta) / DEG).toFixed(0)}°`;

    g.save();
    g.translate(lx, ly);
    let rot = normAngle(mid + Math.PI / 2);
    if (rot > Math.PI / 2 || rot <= -Math.PI / 2) rot += Math.PI;
    g.rotate(rot);
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const m = g.measureText(label);
    const tw = m.width;
    const asc = m.actualBoundingBoxAscent || 6;
    const desc = m.actualBoundingBoxDescent || 6;
    if (C.bg) {
      g.fillStyle = C.bg;
      g.fillRect(-tw / 2 - 2, -asc - 1, tw + 4, asc + desc + 2);
    }
    g.fillStyle = C.dimLine;
    g.fillText(label, 0, 0);
    g.restore();

    return {
      // kind:'manual' — чтобы удаление/перетаскивание шли по ручной ветке,
      // arc:true — чтобы hit-test и подсветка понимали дуговую геометрию.
      kind: 'manual', id: d.id, arc: true,
      cx: vx, cy: vy, r, a0: a1, a1: aEnd, ccw,
      label: { x: lx - tw / 2, y: ly - 8, w: tw, h: 16 },
    };
  }

  /** Диспетчер отрисовки ручного размера по типу. */
  function drawManualDim(g, X, Y, d, C) {
    if (d.type === 'angle') return drawAngleDim(g, X, Y, d, C);
    if (d.type === 'linear') return drawLinearDim(g, X, Y, d, C);
    // Старые/неизвестные записи трактуем как параллельный размер.
    return drawParallelDim(g, X, Y, d, C);
  }

  /** Маркер привязки: квадрат — точка, ромб — линия, круг — свободные координаты. */
  function drawSnapMarker(g, x, y, kind, C) {
    g.save();
    g.strokeStyle = C.actual;
    g.lineWidth = 1.5;
    if (kind === 'point') {
      g.strokeRect(x - 4, y - 4, 8, 8);
    } else if (kind === 'line') {
      g.beginPath();
      g.moveTo(x, y - 5); g.lineTo(x + 5, y); g.lineTo(x, y + 5); g.lineTo(x - 5, y);
      g.closePath();
      g.stroke();
    } else {
      g.beginPath(); g.arc(x, y, 4, 0, Math.PI * 2); g.stroke();
    }
    g.restore();
  }

  /** Предпросмотр ручного размера: привязка, выбранные точки и резиновая линия. */
  function drawDimPreview(g, X, Y, C) {
    // Подсветка уже выбранных элементов.
    for (const p of pending) {
      if (p.line) {
        g.save();
        g.strokeStyle = C.actual;
        g.lineWidth = 2;
        g.setLineDash([6, 4]);
        g.beginPath();
        g.moveTo(X(p.line.s1), Y(p.line.z1));
        g.lineTo(X(p.line.s2), Y(p.line.z2));
        g.stroke();
        g.restore();
      } else {
        g.fillStyle = C.actual;
        g.beginPath(); g.arc(X(p.s), Y(p.z), 4, 0, Math.PI * 2); g.fill();
      }
    }

    // Маркер привязки под курсором/пальцем.
    if (hoverSnap) drawSnapMarker(g, X(hoverSnap.s), Y(hoverSnap.z), hoverSnap.kind, C);

    // Резиновая линия от последней выбранной точки.
    if (pending.length && !pending[0].line && hoverSnap) {
      const A = pending[pending.length - 1];
      g.save();
      g.setLineDash([5, 4]);
      g.strokeStyle = C.dimLine;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(X(A.s), Y(A.z));
      g.lineTo(X(hoverSnap.s), Y(hoverSnap.z));
      g.stroke();
      g.restore();
    }
  }

  /** Яркая подсветка выделенного размера. */
  function drawHighlight(g, h, C) {
    g.save();
    g.strokeStyle = C.actual;
    g.globalAlpha = 0.35;
    g.lineWidth = 6;
    if (h.kind === 'arc' || h.arc) {
      g.beginPath();
      g.arc(h.cx, h.cy, h.r, h.a0, h.a1, !!h.ccw);
      g.stroke();
    } else {
      g.beginPath();
      g.moveTo(h.x1, h.y1);
      g.lineTo(h.x2, h.y2);
      g.stroke();
    }
    g.globalAlpha = 1;
    if (h.label) {
      g.lineWidth = 1.5;
      g.strokeRect(h.label.x - 2, h.label.y - 1, h.label.w + 4, h.label.h + 2);
    }
    g.restore();
  }

  // ── Привязка и hit-test ─────────────────────────────────────────────────────

  function screenToWorld(px, py) {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    return { s: (px - W / 2) / cam.scale + cam.s, z: (H / 2 - py) / cam.scale + cam.z };
  }

  function worldToScreen(s, z) {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    return { x: (s - cam.s) * cam.scale + W / 2, y: H / 2 - (z - cam.z) * cam.scale };
  }

  /** Характерные точки для магнитной привязки ручных размеров. */
  function snapPoints() {
    const out = [];
    if (!scene) return out;
    // В режиме линии устья нет — привязка идёт к узлам и отрезкам .dtm.
    if (scene.mode !== 'line') out.push({ s: 0, z: scene.z0 });        // устье
    if (scene.projWell) out.push({ s: scene.projWell.s, z: scene.projWell.z });
    if (scene.factWell) out.push({ s: scene.factWell.s, z: scene.factWell.z });
    for (const seg of scene.projSegs) {
      out.push({ s: seg.s1, z: seg.z1 }, { s: seg.s2, z: seg.z2 });    // узлы профиля
    }
    for (const seg of scene.factSegs) {
      out.push({ s: seg.s1, z: seg.z1 }, { s: seg.s2, z: seg.z2 });
    }
    if (scene.slopeVertex) out.push({ s: scene.slopeVertex.s, z: scene.slopeVertex.z });
    if (scene.projWellVertex) out.push({ s: scene.projWellVertex.s, z: scene.projWellVertex.z });
    if (scene.factWellVertex) out.push({ s: scene.factWellVertex.s, z: scene.factWellVertex.z });
    return out;
  }

  /** Все линии чертежа для привязки: оси скважин, сегменты .dtm, горизонт. */
  function snapLines() {
    const out = [];
    if (!scene) return out;
    if (scene.projWell) {
      out.push({ s1: 0, z1: scene.z0, s2: scene.projWell.s, z2: scene.projWell.z });
    }
    if (scene.factWell) {
      out.push({ s1: 0, z1: scene.z0, s2: scene.factWell.s, z2: scene.factWell.z });
    }
    // Пунктирное продолжение фактической скважины до горизонта.
    if (scene.factWell && scene.factWellVertex && scene.zFloor != null &&
        scene.factWell.z > scene.zFloor) {
      out.push({
        s1: scene.factWell.s, z1: scene.factWell.z,
        s2: scene.factWellVertex.s, z2: scene.zFloor,
      });
    }
    for (const seg of scene.projSegs) out.push({ s1: seg.s1, z1: seg.z1, s2: seg.s2, z2: seg.z2 });
    for (const seg of scene.factSegs) out.push({ s1: seg.s1, z1: seg.z1, s2: seg.s2, z2: seg.z2 });
    if (scene.zFloor != null) {
      out.push({ s1: scene.sMin, z1: scene.zFloor, s2: scene.sMax, z2: scene.zFloor });
    }
    return out;
  }

  function distToSeg(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + dx * t), py - (y1 + dy * t));
  }

  function inBox(px, py, b) {
    return !!b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
  }

  /** Ближайшая линия чертежа в радиусе (для углового размера). */
  function findLineSnap(px, py, radius) {
    let best = null, bestD = radius;
    for (const ln of snapLines()) {
      const a = worldToScreen(ln.s1, ln.z1);
      const b = worldToScreen(ln.s2, ln.z2);
      const d = distToSeg(px, py, a.x, a.y, b.x, b.y);
      if (d <= bestD) { bestD = d; best = { line: ln, dist: d }; }
    }
    return best;
  }

  /**
   * Привязка с приоритетом: точки → линии → свободные координаты.
   * Возвращает {s,z,kind} или null.
   */
  function findSnap(px, py, radius) {
    // 1. Характерные точки.
    let best = null, bestD = radius;
    for (const p of snapPoints()) {
      const sp = worldToScreen(p.s, p.z);
      const d = Math.hypot(sp.x - px, sp.y - py);
      if (d <= bestD) { bestD = d; best = { s: p.s, z: p.z, kind: 'point' }; }
    }
    if (best) return best;

    // 2. Ближайшая точка на любом отрезке.
    const ls = findLineSnap(px, py, radius);
    if (ls) {
      const a = worldToScreen(ls.line.s1, ls.line.z1);
      const b = worldToScreen(ls.line.s2, ls.line.z2);
      const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
      let t = len2 > 1e-9 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const wp = screenToWorld(a.x + dx * t, a.y + dy * t);
      return { s: wp.s, z: wp.z, kind: 'line' };
    }
    return null;
  }

  /** Поиск размера под указателем (сверху вниз — ручные приоритетнее). */
  function hitTest(px, py) {
    const tol = lastPointerType === 'touch' ? HIT_TOL_TOUCH : HIT_TOL_MOUSE;
    for (let i = hits.length - 1; i >= 0; i--) {
      const h = hits[i];
      if (h.kind === 'arc' || h.arc) {
        const d = Math.hypot(px - h.cx, py - h.cy);
        if (Math.abs(d - h.r) <= tol) {
          const a = Math.atan2(py - h.cy, px - h.cx);
          if (angleInArc(a, h.a0, h.a1, !!h.ccw)) return h;
        }
        if (inBox(px, py, h.label)) return h;
      } else {
        if (distToSeg(px, py, h.x1, h.y1, h.x2, h.y2) <= tol) return h;
        if (inBox(px, py, h.label)) return h;
      }
    }
    return null;
  }

  /**
   * Компактная подпись «Блок: <название>» в верхнем левом углу канваса.
   * Белая подложка под текстом — подпись не сливается с подписями горизонтов.
   */
  function drawBlockLabel(g, C) {
    const name = blockName();
    if (!name) return;
    const text = `Блок: ${name}`;
    g.save();
    g.font = 'bold 12px system-ui, sans-serif';
    g.textAlign = 'left';
    g.textBaseline = 'top';
    const m = g.measureText(text);
    // Плотная подложка цветом фона: подпись читается поверх сетки и линий.
    g.fillStyle = C.bg;
    g.fillRect(10, 8, m.width + 8, 18);
    g.fillStyle = C.text;
    g.fillText(text, 14, 11);
    g.restore();
  }

  function renderScene(g, W, H, camera, exportMode) {
    if (!exportMode) hits = [];
    const C = themeColors(exportMode);
    g.save();
    g.fillStyle = C.bg;
    g.fillRect(0, 0, W, H);

    const X = s => (s - camera.s) * camera.scale + W / 2;
    const Y = z => H / 2 - (z - camera.z) * camera.scale;

    if (!scene) {
      g.fillStyle = C.dim;
      g.font = '14px system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('Нет данных для разреза', W / 2, H / 2);
      g.restore();
      return;
    }

    drawGrid(g, W, H, camera, C, X, Y);

    // Поверхности: факт — чёрная/контрастная, проект — красная.
    g.lineWidth = 1.5;
    g.strokeStyle = C.fact;
    for (const s of scene.factSegs) {
      g.beginPath(); g.moveTo(X(s.s1), Y(s.z1)); g.lineTo(X(s.s2), Y(s.z2)); g.stroke();
    }
    g.strokeStyle = C.proj;
    for (const s of scene.projSegs) {
      g.beginPath(); g.moveTo(X(s.s1), Y(s.z1)); g.lineTo(X(s.s2), Y(s.z2)); g.stroke();
    }

    // Режим линии A–B: без устья, стволов и авторазмеров скважины.
    // Рисуем только границы разреза и ручные размеры (как в режиме скважины).
    if (scene.mode === 'line') {
      g.save();
      g.strokeStyle = C.dim;
      g.lineWidth = 1;
      g.setLineDash([4, 4]);
      g.beginPath();
      g.moveTo(X(0), 0); g.lineTo(X(0), H);
      g.moveTo(X(scene.len), 0); g.lineTo(X(scene.len), H);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = C.text;
      g.font = '12px system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'top';
      g.fillText('A', X(0), 6);
      g.fillText(`B (${scene.len.toFixed(1)} м)`, X(scene.len), 6);
      g.restore();

      const dsL = dimStateFor(scene.well);
      for (const d of dsL.manual) {
        const hm = drawManualDim(g, X, Y, d, C);
        if (hm && !exportMode) hits.push(hm);
      }
      if (!exportMode && dimTool) drawDimPreview(g, X, Y, C);
      if (!exportMode && selected) {
        const h = hits.find(x => x.kind === selected.kind && x.id === selected.id);
        if (h) drawHighlight(g, h, C);
      }
      if (!exportMode) drawBlockLabel(g, C);

      g.restore();
      return;
    }

    // Стволы скважин.
    const collarX = X(0), collarY = Y(scene.z0);
    if (scene.projWell) {
      g.strokeStyle = C.proj;
      g.lineWidth = 2.5;
      g.beginPath(); g.moveTo(collarX, collarY); g.lineTo(X(scene.projWell.s), Y(scene.projWell.z)); g.stroke();
    }
    if (scene.factWell) {
      g.strokeStyle = C.actual;
      g.lineWidth = 2.5;
      g.beginPath(); g.moveTo(collarX, collarY); g.lineTo(X(scene.factWell.s), Y(scene.factWell.z)); g.stroke();
    }
    // Короткая фактическая скважина не доходит до горизонта: продолжаем её ось
    // тонким пунктиром до пересечения с zFloor, чтобы стрелка дуги угла
    // упиралась в ось, а не в пустоту.
    if (scene.factWell && scene.factWellVertex && scene.zFloor != null &&
        scene.factWell.z > scene.zFloor) {
      g.save();
      g.strokeStyle = C.actual;
      g.lineWidth = 1;
      g.setLineDash([4, 4]);
      g.beginPath();
      g.moveTo(X(scene.factWell.s), Y(scene.factWell.z));
      g.lineTo(X(scene.factWellVertex.s), Y(scene.zFloor));
      g.stroke();
      g.setLineDash([]);
      g.restore();
    }

    // Устье: кружок + номер скважины + глубины (проект — красным, факт — синим).
    g.fillStyle = C.text;
    g.beginPath(); g.arc(collarX, collarY, 4, 0, Math.PI * 2); g.fill();

    g.font = '12px system-ui, sans-serif';
    g.textAlign = 'left';
    g.textBaseline = 'bottom';
    // Верхняя строка — только номер скважины.
    const numLabel = scene.well.num != null && scene.well.num !== '' ? String(scene.well.num) : '';
    if (numLabel) g.fillText(numLabel, collarX + 8, collarY - 6);

    // Нижняя строка — только числовые глубины: проект красным, факт синим через «/».
    g.textBaseline = 'top';
    const dy = collarY + 6;
    let dx = collarX + 8;
    if (scene.projWell) {
      const t = `${scene.projWell.depth.toFixed(1)} м`;
      g.fillStyle = C.proj;
      g.fillText(t, dx, dy);
      dx += g.measureText(t).width;
    }
    if (scene.factWell) {
      const sep = scene.projWell ? ' / ' : '';
      g.fillStyle = C.dim;
      g.fillText(sep, dx, dy);
      dx += g.measureText(sep).width;
      g.fillStyle = C.actual;
      g.fillText(`${scene.factWell.depth.toFixed(1)} м`, dx, dy);
    }

    const ds = dimStateFor(scene.well);
    const hidden = ds.hidden || new Set();

    // Авторазмеры по проектной поверхности: горизонт и углы.
    if (scene.hasProj && scene.projDims) {
      drawHorizonLine(g, X, Y, scene, C);
    }
    // Линейные размеры между забоями (проект vs факт): вертикаль и горизонталь.
    if (!hidden.has('vert')) {
      const hv = drawBottomVertical(g, X, Y, scene, C, ds);
      if (hv && !exportMode) hits.push(hv);
    }
    if (!hidden.has('offset')) {
      const ho = drawBottomOffset(g, X, Y, scene, C, ds);
      if (ho && !exportMode) hits.push(ho);
    }
    // Углы: от горизонта zFloor, иначе фолбэк от горизонтали у устья.
    const arcHits = drawAngles(g, X, Y, scene, C, ds, hidden);
    if (!exportMode) hits.push(...arcHits);

    // Ручные размеры (в памяти по скважине) — всегда, в т.ч. в экспорт PNG.
    for (const d of ds.manual) {
      const hm = drawManualDim(g, X, Y, d, C);
      if (hm && !exportMode) hits.push(hm);
    }
    // Предпросмотр незавершённого ручного размера.
    if (!exportMode && dimTool) drawDimPreview(g, X, Y, C);

    // Подсветка выделенного размера (после построения hits).
    if (!exportMode && selected) {
      const h = hits.find(x => x.kind === selected.kind && x.id === selected.id);
      if (h) drawHighlight(g, h, C);
    }

    // Компактная подпись блока — только на интерактивном канвасе.
    if (!exportMode) drawBlockLabel(g, C);

    g.restore();
  }

  // ── Камера ──
  /**
   * Границы для fit(): по вертикали — скважина и подошва уступа,
   * по горизонтали — область вокруг скважины и её углов (±12 м).
   * Высота верхнего откоса .dtm намеренно не учитывается, иначе скважина мелкая.
   */
  function computeBounds() {
    if (!scene) return null;

    // Режим линии A–B: границы по всем отрезкам поверхностей.
    if (scene.mode === 'line') {
      let minS = Infinity, maxS = -Infinity, minZ = Infinity, maxZ = -Infinity;
      const addSeg = s => {
        if (s.s1 < minS) minS = s.s1; if (s.s1 > maxS) maxS = s.s1;
        if (s.s2 < minS) minS = s.s2; if (s.s2 > maxS) maxS = s.s2;
        if (s.z1 < minZ) minZ = s.z1; if (s.z1 > maxZ) maxZ = s.z1;
        if (s.z2 < minZ) minZ = s.z2; if (s.z2 > maxZ) maxZ = s.z2;
      };
      for (const s of scene.factSegs) addSeg(s);
      for (const s of scene.projSegs) addSeg(s);
      if (!Number.isFinite(minS)) {
        return { sMin: 0, sMax: scene.len, zMin: 0, zMax: 20 };
      }
      const padS = Math.max((maxS - minS) * 0.08, 1);
      const padZ = Math.max((maxZ - minZ) * 0.12, 1);
      return { sMin: minS - padS, sMax: maxS + padS, zMin: minZ - padZ, zMax: maxZ + padZ };
    }

    // Горизонталь: центрируем вокруг устья (s = 0), запас ±12 м,
    // при необходимости расширяем под забои скважин.
    const sPad = 12;
    let sMin = -sPad, sMax = sPad;
    const addS = s => { sMin = Math.min(sMin, s - 2); sMax = Math.max(sMax, s + 2); };
    if (scene.projWell) addS(scene.projWell.s);
    if (scene.factWell) addS(scene.factWell.s);
    // Запас справа под вертикальную размерную линию между забоями.
    if (scene.projWell && scene.factWell) {
      sMax = Math.max(sMax, Math.max(scene.projWell.s, scene.factWell.s) + 4);
    }

    // Вертикаль: от min(забой, подошва) − запас до устья + 2.5 м.
    let zBottom = scene.z0;
    if (scene.projWell) zBottom = Math.min(zBottom, scene.projWell.z);
    if (scene.factWell) zBottom = Math.min(zBottom, scene.factWell.z);
    if (scene.zFloor != null) zBottom = Math.min(zBottom, scene.zFloor);
    // Под горизонтальный размер отклонения забоя нужно больше места снизу.
    const hasOffsetDim = scene.projWell && scene.factWell &&
      Math.abs(scene.factWell.s - scene.projWell.s) >= 0.05;
    const zMin = zBottom - (hasOffsetDim ? 3.5 : 1.5);
    const zMax = scene.z0 + 2.5;

    return { sMin, sMax, zMin, zMax };
  }

  function fitView() {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    const b = computeBounds();
    if (!b || W < 10 || H < 10) return;
    const pad = 90;
    const rangeS = Math.max(1, b.sMax - b.sMin);
    const rangeZ = Math.max(1, b.zMax - b.zMin);
    // Масштаб осей строго 1:1 — углы не искажаются.
    cam.scale = Math.min((W - pad * 2) / rangeS, (H - pad * 2) / rangeZ);
    cam.s = (b.sMin + b.sMax) / 2;
    cam.z = (b.zMin + b.zMax) / 2;
    fitted = true;
  }

  function draw() {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    g2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderScene(g2d, W, H, cam, false);
  }

  function resize() {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    draw();
  }

  function rebuild(refit) {
    // Смена скважины/поверхности/ширины сбрасывает незавершённый замер и выделение.
    pending = [];
    hoverSnap = null;
    selected = null;
    updateDeleteBtn();
    buildScene();
    if (refit || !fitted) fitView();
    draw();
  }

  // ── Спойлер дополнительных настроек (мобильные экраны) ──
  /** Раскрыт ли спойлер настроек. */
  function isExtraOpen() {
    return !!(extraControls && extraControls.classList.contains('open'));
  }

  /**
   * Раскрыть/свернуть спойлер настроек.
   * На ПК контейнер всегда видим (display: contents), поэтому класс .open
   * влияет на раскладку только на мобильных экранах.
   */
  function setExtraOpen(open) {
    if (!extraControls) return;
    const next = !!open;
    const changed = isExtraOpen() !== next;
    extraControls.classList.toggle('open', next);
    if (btnToggleExtra) {
      btnToggleExtra.classList.toggle('active', next);
      btnToggleExtra.setAttribute('aria-expanded', next ? 'true' : 'false');
    }
    if (!changed) return;
    // Канвас занимает освободившееся место: пересчёт размера и перерисовка.
    requestAnimationFrame(() => { resize(); fitView(); draw(); });
  }

  // ── Заполнение селектов ──
  function populateWells() {
    selWell.innerHTML = '';
    if (!ctx || !ctx.wells || !ctx.wells.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = '— нет скважин —';
      selWell.appendChild(o);
      selWell.disabled = true;
      return;
    }
    selWell.disabled = false;
    ctx.wells.forEach((w, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = w.num != null && w.num !== '' ? `Скв. ${w.num}` : `Скв. #${i + 1}`;
      selWell.appendChild(o);
    });
    selWell.selectedIndex = 0;
  }

  /** Списки поверхностей: только .dtm (триангуляция). */
  function populateSurfaces() {
    const surfaces = state.layers.filter(L => L.kind === 'dtm' && L.resolved !== false);

    for (const sel of [selFact, selProj]) {
      const prev = sel.value;
      sel.innerHTML = '';
      const none = document.createElement('option');
      none.value = '';
      none.textContent = 'Не выбрано';
      sel.appendChild(none);
      for (const L of surfaces) {
        const o = document.createElement('option');
        o.value = L.id;
        o.textContent = L.name;
        sel.appendChild(o);
      }
      if (prev && surfaces.some(L => L.id === prev)) sel.value = prev;
    }
    // Автовыбор: факт — первая поверхность, проект — вторая (если есть).
    if (!selFact.value && surfaces[0]) selFact.value = surfaces[0].id;
    if (!selProj.value && surfaces[1]) selProj.value = surfaces[1].id;
  }

  // ── Интерактивность ──
  const pointers = new Map();
  let lastPinch = null;

  function pinchInfo() {
    const arr = [...pointers.values()];
    const a = arr[0], b = arr[1];
    const rect = canvas.getBoundingClientRect();
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      cx: (a.x + b.x) / 2 - rect.left,
      cy: (a.y + b.y) / 2 - rect.top,
    };
  }

  function zoomAt(sx, sy, factor) {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    const sWorld = (sx - W / 2) / cam.scale + cam.s;
    const zWorld = (H / 2 - sy) / cam.scale + cam.z;
    cam.scale = Math.max(0.05, Math.min(200, cam.scale * factor));
    cam.s = sWorld - (sx - W / 2) / cam.scale;
    cam.z = zWorld - (H / 2 - sy) / cam.scale;
    draw();
  }

  /** Применение активного перетаскивания размера к состоянию скважины. */
  function applyDrag(px, py) {
    if (!scene || !drag) return;
    const ds = dimStateFor(scene.well);
    if (drag.kind === 'vert') {
      // Вертикальный размер: вынос по горизонтали.
      ds.vert = drag.startOffset + (px - drag.startX);
    } else if (drag.kind === 'offset') {
      // Горизонтальный размер: вынос по вертикали.
      ds.offset = drag.startOffset + (py - drag.startY);
    } else if (drag.kind === 'arc') {
      // Дуга автоугла: радиус = расстояние от вершины до курсора (мин. 20 px).
      const r = Math.hypot(px - drag.cx, py - drag.cy);
      ds.radii[drag.id] = Math.max(20, r);
    } else if (drag.kind === 'manual') {
      const d = ds.manual.find(m => m.id === drag.id);
      if (!d) return;
      if (d.type === 'angle') {
        // Радиус дуги ручного угла.
        d.radius = Math.max(20, Math.hypot(px - drag.cx, py - drag.cy));
      } else if (d.type === 'parallel') {
        // Вынос вдоль нормали к размерной линии.
        const proj = (px - drag.startX) * drag.nx + (py - drag.startY) * drag.ny;
        d.offset = drag.startOffset + proj;
      } else {
        // Линейный: горизонтальный вынос по Y, вертикальный — по X.
        if (d.axis === 'h') d.offset = drag.startOffset + (py - drag.startY);
        else d.offset = drag.startOffset + (px - drag.startX);
      }
    }
    draw();
  }

  /** Обновление подсветки кнопок инструментов. */
  function updateToolButtons() {
    if (btnLinear) btnLinear.classList.toggle('active', dimTool === 'linear');
    if (btnParallel) btnParallel.classList.toggle('active', dimTool === 'parallel');
    if (btnAngle) btnAngle.classList.toggle('active', dimTool === 'angle');
  }

  /** Кнопка «Удалить» активна только при выделенном размере. */
  function updateDeleteBtn() {
    if (!btnDelete) return;
    const on = !!selected;
    btnDelete.disabled = !on;
    btnDelete.classList.toggle('active', on);
  }

  /** Включение/выключение режима простановки (повторный тап выключает). */
  function setDimTool(tool) {
    dimTool = (dimTool === tool) ? null : tool;
    pending = [];
    hoverSnap = null;
    selected = null;
    updateDeleteBtn();
    updateToolButtons();
    canvas.style.cursor = dimTool ? 'crosshair' : '';
    draw();
  }

  /** Удаление выделенного ручного размера или скрытие автоматического. */
  function deleteSelected() {
    if (!selected || !scene) return;
    const ds = dimStateFor(scene.well);
    if (selected.kind === 'manual') {
      const i = ds.manual.findIndex(m => m.id === selected.id);
      if (i >= 0) ds.manual.splice(i, 1);
    } else if (selected.id) {
      ds.hidden.add(selected.id);
    }
    selected = null;
    updateDeleteBtn();
    draw();
  }

  /** Обработка тапа в режиме простановки размера. */
  function handleDimTap(px, py, isTouch) {
    if (!scene) return;
    const radius = isTouch ? SNAP_RADIUS_TOUCH : SNAP_RADIUS_MOUSE;

    // Угловой размер: две линии + сектор/радиус.
    if (dimTool === 'angle') {
      const ls = findLineSnap(px, py, radius);
      if (!ls) return;
      if (pending.length === 0) {
        pending.push({ line: ls.line });
      } else if (pending.length === 1) {
        if (isParallel(pending[0].line, ls.line)) return;
        pending.push({ line: ls.line });
      } else {
        const v = lineIntersect(pending[0].line, pending[1].line);
        if (!v) { pending = []; draw(); return; }
        const vp = worldToScreen(v.s, v.z);
        const r = Math.max(20, Math.hypot(px - vp.x, py - vp.y));
        const tap = screenToWorld(px, py);
        const ds = dimStateFor(scene.well);
        ds.manual.push({
          id: newDimId(), type: 'angle',
          l1: { ...pending[0].line }, l2: { ...pending[1].line },
          radius: r, tapS: tap.s, tapZ: tap.z,
        });
        pending = [];
      }
      draw();
      return;
    }

    // Линейный / параллельный: две точки + положение размерной линии.
    const snap = findSnap(px, py, radius);
    const pt = snap || screenToWorld(px, py);

    if (pending.length === 0) {
      pending.push({ s: pt.s, z: pt.z });
    } else if (pending.length === 1) {
      const A = pending[0];
      if (Math.hypot(pt.s - A.s, pt.z - A.z) < 1e-6) return;
      pending.push({ s: pt.s, z: pt.z });
    } else {
      const A = pending[0], B = pending[1];
      const ds = dimStateFor(scene.well);
      const sa = worldToScreen(A.s, A.z);
      const sb = worldToScreen(B.s, B.z);

      if (dimTool === 'linear') {
        // Смещение тапа от середины AB: больше по вертикали → горизонтальный размер.
        const midX = (sa.x + sb.x) / 2, midY = (sa.y + sb.y) / 2;
        const dxTap = Math.abs(px - midX), dyTap = Math.abs(py - midY);
        if (dyTap >= dxTap) {
          ds.manual.push({
            id: newDimId(), type: 'linear', axis: 'h',
            s1: A.s, z1: A.z, s2: B.s, z2: B.z,
            offset: py - sa.y,
          });
        } else {
          ds.manual.push({
            id: newDimId(), type: 'linear', axis: 'v',
            s1: A.s, z1: A.z, s2: B.s, z2: B.z,
            offset: px - sa.x,
          });
        }
      } else {
        // Параллельный: вынос по нормали к AB.
        const dx = sb.x - sa.x, dy = sb.y - sa.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len, ny = dx / len;
        const off = (px - sa.x) * nx + (py - sa.y) * ny;
        ds.manual.push({
          id: newDimId(), type: 'parallel',
          s1: A.s, z1: A.z, s2: B.s, z2: B.z,
          offset: off,
        });
      }
      pending = [];
    }
    // Обновляем маркер привязки под местом тапа (важно для тачскрина).
    hoverSnap = { s: pt.s, z: pt.z, kind: snap ? snap.kind : 'free' };
    draw();
  }

  canvas.addEventListener('pointerdown', e => {
    lastPointerType = e.pointerType || 'mouse';
    if (e.button === 2) return; // правый клик не используется
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;

    // Режим простановки размеров: тап задаёт точки/линии.
    if (dimTool && scene) {
      if (e.button !== 0) return;
      handleDimTap(px, py, lastPointerType === 'touch');
      e.preventDefault();
      return;
    }

    // Выделение и перетаскивание размера перехватывают событие — canvas не панорамируется.
    const hit = hitTest(px, py);
    if (hit && scene) {
      selected = { kind: hit.kind, id: hit.id };
      updateDeleteBtn();
      const ds = dimStateFor(scene.well);
      if (hit.kind === 'arc') {
        drag = { kind: 'arc', id: hit.id, cx: hit.cx, cy: hit.cy };
      } else if (hit.kind === 'manual') {
        const d = ds.manual.find(m => m.id === hit.id);
        if (d && d.type === 'angle') {
          drag = { kind: 'manual', id: hit.id, type: 'angle', cx: hit.cx, cy: hit.cy };
        } else if (d && d.type === 'parallel') {
          drag = {
            kind: 'manual', id: hit.id, type: 'parallel',
            startX: px, startY: py, startOffset: d.offset || 0,
            nx: hit.nx, ny: hit.ny,
          };
        } else {
          drag = {
            kind: 'manual', id: hit.id, type: 'linear',
            axis: d ? d.axis : 'h',
            startX: px, startY: py, startOffset: d ? (d.offset || 0) : 0,
          };
        }
      } else {
        drag = {
          kind: hit.kind, startX: px, startY: py,
          startOffset: hit.kind === 'vert' ? ds.vert : ds.offset,
        };
      }
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
      e.preventDefault();
      draw();
      return;
    }

    // Пустое место — снять выделение и начать панорамирование.
    if (selected) {
      selected = null;
      updateDeleteBtn();
      draw();
    }
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) lastPinch = pinchInfo();
  });

  canvas.addEventListener('pointermove', e => {
    lastPointerType = e.pointerType || lastPointerType;
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;

    // Активное перетаскивание размера.
    if (drag) { applyDrag(px, py); return; }

    // Режим простановки: подсветка привязки под курсором/пальцем.
    if (dimTool && scene) {
      const radius = lastPointerType === 'touch' ? SNAP_RADIUS_TOUCH : SNAP_RADIUS_MOUSE;
      if (dimTool === 'angle') {
        const ls = findLineSnap(px, py, radius);
        if (ls) {
          const a = worldToScreen(ls.line.s1, ls.line.z1);
          const b = worldToScreen(ls.line.s2, ls.line.z2);
          const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
          let t = len2 > 1e-9 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
          t = Math.max(0, Math.min(1, t));
          const wp = screenToWorld(a.x + dx * t, a.y + dy * t);
          hoverSnap = { s: wp.s, z: wp.z, kind: 'line' };
        } else {
          hoverSnap = null;
        }
      } else {
        const snap = findSnap(px, py, radius);
        const pt = snap || screenToWorld(px, py);
        hoverSnap = { s: pt.s, z: pt.z, kind: snap ? snap.kind : 'free' };
      }
      canvas.style.cursor = 'crosshair';
      draw();
      return;
    }

    if (!pointers.has(e.pointerId)) {
      // Наведение на размер — курсор «grab».
      canvas.style.cursor = hitTest(px, py) ? 'grab' : '';
      return;
    }

    const prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 1) {
      cam.s -= (e.clientX - prev.x) / cam.scale;
      cam.z += (e.clientY - prev.y) / cam.scale;
      draw();
    } else if (pointers.size === 2) {
      const info = pinchInfo();
      if (lastPinch && info.dist > 0) zoomAt(info.cx, info.cy, info.dist / lastPinch.dist);
      lastPinch = info;
    }
  });

  function endPointer(e) {
    if (drag) {
      drag = null;
      canvas.style.cursor = dimTool ? 'crosshair' : '';
      draw();
      return;
    }
    pointers.delete(e.pointerId);
    if (pointers.size < 2) lastPinch = null;
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  // Правый клик не используется для удаления — просто гасим контекстное меню.
  canvas.addEventListener('contextmenu', e => e.preventDefault());

  // Esc — отмена замера/режима/выделения; Delete/Backspace — удаление выделенного.
  document.addEventListener('keydown', e => {
    if (modal.hidden) return;
    // Открыто окно пакетного экспорта — Esc закрывает только его.
    if (exportModal && !exportModal.hidden) {
      if (e.key === 'Escape') closeExportModal();
      return;
    }
    const tag = (e.target && e.target.tagName) || '';
    const inField = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';

    if (e.key === 'Escape') {
      if (pending.length) {
        pending = [];
        draw();
      } else if (dimTool) {
        setDimTool(null);
      } else if (selected) {
        selected = null;
        updateDeleteBtn();
        draw();
      }
      return;
    }

    if ((e.key === 'Delete' || e.key === 'Backspace') && !inField && selected) {
      e.preventDefault();
      deleteSelected();
    }
  });

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  canvas.addEventListener('dblclick', () => { fitView(); draw(); });

  // ── Экспорт: лист А4 (книжная ориентация) под печать ──
  /**
   * Отрисовка листа А4 в offscreen-canvas: рамка по ГОСТ, разрез,
   * нижний блок (условные обозначения + основная надпись). Возвращает
   * готовый canvas 1654×2339.
   * scaleDenom — знаменатель точного масштаба 1:M (по умолчанию 1:100);
   * signatureCanvas — необязательный canvas подписи (для пакетного PDF).
   */
  function renderExportCanvas(author, signatureCanvas = null, scaleDenom = 100) {
    const out = document.createElement('canvas');
    out.width = A4_W;
    out.height = A4_H;
    const g = out.getContext('2d');

    // Геометрия листа по ГОСТ: рамка 20/5/5/5 мм, нижний блок (легенда + штамп).
    // Полоса легенды выше обычной — под сетку 2×2 из четырёх пунктов.
    const L = gostSheetLayout(A4_SHEET, { legendHmm: SECTION_LEGEND_H_MM });
    const pxPerMm = L.pxPerMm;

    // Точный масштаб листа: pxPerMeter = (1000 / M) * pxPerMm — единый по X и Y.
    const pxPerMeter = (1000 / Math.max(1, scaleDenom)) * pxPerMm;

    // Лист: чисто белый фон независимо от темы интерфейса.
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, A4_W, A4_H);

    // Чертёжная рамка по ГОСТ: 20 мм слева, по 5 мм с остальных сторон.
    drawGostFrame(g, L);

    // Область разреза — строго над нижним блоком (легенда + штамп).
    const areaX = L.drawRect.x;
    const areaY = L.drawRect.y;
    const areaW = L.drawRect.w;
    const areaH = L.drawRect.h;

    if (scene) {
      // Авто-фокус по рабочей зоне: bbox собираем только по ключевым точкам,
      // чтобы на листе не оставалось пустоты от общей ширины ±half.
      const ds = dimStateFor(scene.well);
      const isLine = scene.mode === 'line';
      const keyPts = isLine ? [] : [{ s: 0, z: scene.z0 }];

      if (isLine) {
        // Все узлы фактической и проектной поверхностей вдоль линии A–B.
        for (const s of scene.factSegs) keyPts.push({ s: s.s1, z: s.z1 }, { s: s.s2, z: s.z2 });
        for (const s of scene.projSegs) keyPts.push({ s: s.s1, z: s.z1 }, { s: s.s2, z: s.z2 });
      } else {
        // Забой проектной скважины.
        if (scene.projWell) keyPts.push({ s: scene.projWell.s, z: scene.projWell.z });

        // Забой фактической скважины и её пересечение с горизонтом zFloor.
        if (scene.factWell) {
          keyPts.push({ s: scene.factWell.s, z: scene.factWell.z });
          if (scene.factWellVertex) {
            keyPts.push({ s: scene.factWellVertex.s, z: scene.factWellVertex.z });
          }
        }

        // Точка пересечения линии откоса с горизонтом — только если она рядом с устьем.
        if (scene.slopeVertex && Math.abs(scene.slopeVertex.s) <= 12) {
          keyPts.push({ s: scene.slopeVertex.s, z: scene.slopeVertex.z });
        }
      }

      // Точки всех ручных размеров текущей скважины.
      for (const d of ds.manual) {
        if (d.type === 'angle') {
          if (d.l1) keyPts.push({ s: d.l1.s1, z: d.l1.z1 }, { s: d.l1.s2, z: d.l1.z2 });
          if (d.l2) keyPts.push({ s: d.l2.s1, z: d.l2.z1 }, { s: d.l2.s2, z: d.l2.z2 });
          if (d.tapS != null && d.tapZ != null) keyPts.push({ s: d.tapS, z: d.tapZ });
        } else {
          keyPts.push({ s: d.s1, z: d.z1 }, { s: d.s2, z: d.z2 });
        }
      }

      let minS = Infinity, maxS = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of keyPts) {
        if (!Number.isFinite(p.s) || !Number.isFinite(p.z)) continue;
        if (p.s < minS) minS = p.s;
        if (p.s > maxS) maxS = p.s;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }

      if (Number.isFinite(minS)) {
        // Поля в метрах: для скважины — фиксированные (откос, дуга, размеры у забоя),
        // для линии A–B — умеренный запас 2 м.
        const padS = isLine ? 2 : 7;
        const padSRight = isLine ? 2 : 5;
        const padZ = isLine ? 2 : 3.5;
        const boxMinS = minS - padS;
        const boxMaxS = maxS + padSRight;
        const boxMaxZ = maxZ + padZ;
        const boxMinZ = minZ - padZ;

        // K — фиксированное увеличение логического рендера: шрифты, толщины
        // линий и выносы размеров растут пропорционально.
        const K = 2.5;
        const lw = areaW / K;
        const lh = areaH / K;
        // Единый масштаб по X и Y: pxPerMeter переводим в логические пиксели.
        // Кадр центрируется по скважине и рабочему уступу (bbox ключевых точек).
        const camExp = {
          s: (boxMinS + boxMaxS) / 2,
          z: (boxMinZ + boxMaxZ) / 2,
          scale: pxPerMeter / K,
        };

        g.save();
        // Строгая обрезка разреза по границам области.
        g.beginPath();
        g.rect(areaX, areaY, areaW, areaH);
        g.clip();
        g.translate(areaX, areaY);
        g.scale(K, K);
        // exportMode=true: без подсветки выделения и маркеров привязки,
        // но с сохранением всех правок размеров пользователя.
        renderScene(g, lw, lh, camExp, true);
        g.restore();
      }
    }

    // Полоса «Условные обозначения» — верхняя часть нижнего блока.
    // Для линии A–B — только две поверхности; для скважины — 4 пункта в сетку 2×2.
    const isLineScene = !!(scene && scene.mode === 'line');
    const legendItems = isLineScene
      ? [
          { kind: 'line', color: '#e11d48', text: 'ПРГР 2027 г.' },
          { kind: 'line', color: '#000000', text: 'Фактическое положение карьера' },
        ]
      : [
          { kind: 'line', color: '#e11d48', text: 'ПРГР 2027 г.' },
          { kind: 'line', color: '#000000', text: 'Фактическое положение карьера' },
          { kind: 'well', color: '#2563eb', text: 'Фактическое положение скважины' },
          { kind: 'well', color: '#e11d48', text: 'Проектное положение скважины' },
        ];
    drawGostLegendGrid(g, L.frameLeft, L.legendTop, L.frameRight - L.frameLeft, L.legendH, pxPerMm, legendItems);

    // Основная надпись (штамп) — нижняя часть нижнего блока.
    const wNum = scene && scene.well && scene.well.num != null && scene.well.num !== ''
      ? String(scene.well.num) : '';
    const bName = blockName();
    drawGostStamp(g, L, {
      author,
      signatureCanvas,
      title: isLineScene
        ? 'Разрез по линии A–B'
        : (wNum ? `Разрез по скв. ${wNum}` : 'Разрез по скважине'),
      subtitle: isLineScene
        ? `Длина ${scene.len.toFixed(1)} м · азм. ${scene.az.toFixed(0)}°`
        : (bName ? `Блок: ${bName}` : ''),
      scaleText: `1:${scaleDenom}`,
      sheetText: '1',
    });

    return out;
  }

  // ── Пакетный экспорт: план блока + разрезы выбранных скважин ──

  /** Короткое сообщение в окне экспорта. */
  function setExportStatus(msg) {
    if (exportStatus) exportStatus.textContent = msg || '';
  }

  /** Безопасное имя файла из названия блока. */
  function safeFileName(name) {
    return String(name || 'razrez')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .replace(/^_+|_+$/g, '') || 'razrez';
  }

  /** Сетка плашек со всеми скважинами текущего стринга. */
  function renderWellsGrid() {
    if (!wellsGrid) return;
    wellsGrid.innerHTML = '';
    if (!ctx || !ctx.wells || !ctx.wells.length) return;
    const cur = Math.max(0, selWell.selectedIndex);
    ctx.wells.forEach((w, i) => {
      const label = document.createElement('label');
      label.className = 'section-well-chip';
      const inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.dataset.idx = String(i);
      inp.checked = i === cur;
      const span = document.createElement('span');
      span.textContent = w.num != null && w.num !== '' ? String(w.num) : `#${i + 1}`;
      label.appendChild(inp);
      label.appendChild(span);
      wellsGrid.appendChild(label);
    });
  }

  /** Отмеченные индексы скважин в порядке номеров. */
  function selectedWellIndices() {
    if (!wellsGrid || !ctx) return [];
    const out = [];
    wellsGrid.querySelectorAll('input[type=checkbox]').forEach(inp => {
      if (inp.checked) out.push(+inp.dataset.idx);
    });
    out.sort((a, b) => {
      const na = num(ctx.wells[a] && ctx.wells[a].num);
      const nb = num(ctx.wells[b] && ctx.wells[b].num);
      if (na != null && nb != null) return na - nb;
      if (na != null) return -1;
      if (nb != null) return 1;
      return a - b;
    });
    return out;
  }

  /** Отметить скважины по предикату (текущая / все / снять все). */
  function checkWells(predicate) {
    if (!wellsGrid) return;
    wellsGrid.querySelectorAll('input[type=checkbox]').forEach(inp => {
      inp.checked = predicate(+inp.dataset.idx);
    });
  }

  function openExportModal() {
    if (!ctx) return;
    const isLine = ctx.mode === 'line';
    if (inpAuthor) inpAuthor.value = localStorage.getItem('section_export_author') || '';
    // «План блока» отмечен по умолчанию при каждом открытии окна экспорта.
    if (chkPlan) chkPlan.checked = true;
    if (selPlanOrientation) selPlanOrientation.value = 'landscape';
    // Масштабы по умолчанию: план 1:500, разрезы 1:100.
    if (inpPlanScale) inpPlanScale.value = '500';
    if (inpSectionScale) inpSectionScale.value = '100';
    if (selExportFormat) selExportFormat.value = 'auto';
    // Для линии A–B план блока и выбор скважин не нужны — оставляем только
    // масштаб разреза, исполнителя, подпись и формат.
    const planRow = exportModal ? exportModal.querySelector('.section-export-plan-row') : null;
    const quick = exportModal ? exportModal.querySelector('.section-export-quick') : null;
    if (planRow) planRow.hidden = isLine;
    if (quick) quick.hidden = isLine;
    if (wellsGrid) wellsGrid.hidden = isLine;
    setExportStatus('');
    renderWellsGrid();
    signaturePad.clear();
    if (exportModal) exportModal.hidden = false;
  }

  function closeExportModal() {
    signaturePad.clear();
    if (exportModal) exportModal.hidden = true;
  }

  /** Сборка пакета листов и скачивание (PDF или PNG для одного листа). */
  function doExport() {
    if (!ctx) return;

    // Режим линии A–B: один лист, без плана блока и выбора скважин.
    if (ctx.mode === 'line') {
      const author = inpAuthor ? inpAuthor.value.trim() : '';
      localStorage.setItem('section_export_author', author);
      const sig = signaturePad.getCanvas();
      const sectionScale = Math.max(50, num(inpSectionScale && inpSectionScale.value) || 100);
      const canvas = renderExportCanvas(author, sig, sectionScale);
      if (!canvas) {
        setExportStatus('Не удалось подготовить лист для экспорта');
        return;
      }
      const asPng = selExportFormat && selExportFormat.value === 'png';
      if (asPng) {
        canvas.toBlob(blob => {
          if (blob) downloadBlob(blob, 'razrez_AB.png');
        }, 'image/png');
      } else {
        const blob = canvasesToPdfBlob([{ canvas, isLandscape: false }]);
        if (blob) downloadBlob(blob, 'razrez_AB.pdf');
      }
      signaturePad.clear();
      if (exportModal) exportModal.hidden = true;
      return;
    }

    const author = inpAuthor ? inpAuthor.value.trim() : '';
    localStorage.setItem('section_export_author', author);

    const wantPlan = !!(chkPlan && chkPlan.checked);
    const wellIdx = selectedWellIndices();

    if (!wantPlan && !wellIdx.length) {
      setExportStatus('Выберите план блока или хотя бы одну скважину');
      return;
    }

    // Копия подписи: рендер синхронный, canvas живёт до очистки поля.
    const sig = signaturePad.getCanvas();
    const pages = [];

    // Точные масштабы листов: план и разрезы задаются отдельно (1:M).
    const planScale = Math.max(50, num(inpPlanScale && inpPlanScale.value) || 500);
    const sectionScale = Math.max(50, num(inpSectionScale && inpSectionScale.value) || 100);

    // 1. План блока — первым листом (при нехватке кадра — несколькими листами).
    if (wantPlan) {
      const orientation = selPlanOrientation && selPlanOrientation.value === 'portrait'
        ? 'portrait' : 'landscape';

      // renderPlanSheets возвращает массив: 1 лист либо последовательные части.
      const sheets = typeof renderPlanSheets === 'function'
        ? renderPlanSheets({ orientation, scaleDenom: planScale, author, signatureCanvas: sig })
        : [];

      for (const canvas of sheets) {
        if (canvas) pages.push({ canvas, isLandscape: orientation === 'landscape' });
      }
    }

    // 2. Разрезы выбранных скважин — в порядке номеров, в общем масштабе.
    // Пакетный экспорт: переключаем скважину и сразу рендерим лист, без
    // промежуточных buildScene()/draw() на экране — это экономит время и ОЗУ.
    const prevWellIdx = selWell.selectedIndex;
    try {
      for (const idx of wellIdx) {
        selWell.selectedIndex = idx;
        buildScene();
        const canvas = renderExportCanvas(author, sig, sectionScale);
        if (canvas) pages.push({ canvas, isLandscape: false });
      }
    } finally {
      // Один раз возвращаем экран к той скважине, которую смотрел пользователь.
      selWell.selectedIndex = prevWellIdx;
      buildScene();
      draw();
    }

    if (!pages.length) {
      setExportStatus('Не удалось подготовить листы для экспорта');
      return;
    }

    // Больше одного листа — всегда один многостраничный PDF.
    const forcePdf = pages.length > 1;
    const asPng = !forcePdf && selExportFormat && selExportFormat.value === 'png';
    const base = `bvr_${safeFileName(blockName())}`;

    if (asPng) {
      pages[0].canvas.toBlob(blob => {
        if (blob) downloadBlob(blob, `${base}.png`);
      }, 'image/png');
    } else {
      const blob = canvasesToPdfBlob(pages);
      if (blob) downloadBlob(blob, `${base}.pdf`);
    }

    // Сразу после запуска скачивания: очистить подпись и закрыть окно экспорта.
    signaturePad.clear();
    if (exportModal) exportModal.hidden = true;
  }

  if (btnExport) btnExport.addEventListener('click', openExportModal);
  // Дублирующая кнопка «Экспорт» в мобильной шапке.
  if (btnExportTop) btnExportTop.addEventListener('click', openExportModal);
  // Переключатель спойлера дополнительных настроек.
  if (btnToggleExtra) {
    btnToggleExtra.addEventListener('click', () => setExtraOpen(!isExtraOpen()));
  }
  if (btnExportCancel) btnExportCancel.addEventListener('click', closeExportModal);
  if (exportBackdrop) exportBackdrop.addEventListener('click', closeExportModal);
  if (btnExportDownload) btnExportDownload.addEventListener('click', doExport);
  if (btnWellsAll) btnWellsAll.addEventListener('click', () => checkWells(() => true));
  if (btnWellsNone) btnWellsNone.addEventListener('click', () => checkWells(() => false));

  // ── События UI ──
  selWell.addEventListener('change', () => rebuild(true));
  selFact.addEventListener('change', () => rebuild(true));
  selProj.addEventListener('change', () => rebuild(true));
  inpHalf.addEventListener('change', () => rebuild(true));

  function stepWell(delta) {
    if (!ctx || !ctx.wells || !ctx.wells.length) return;
    const n = ctx.wells.length;
    selWell.selectedIndex = (selWell.selectedIndex + delta + n) % n;
    rebuild(true);
  }
  btnPrev.addEventListener('click', () => stepWell(-1));
  btnNext.addEventListener('click', () => stepWell(1));
  btnFit.addEventListener('click', () => { fitView(); draw(); });

  if (btnLinear) btnLinear.addEventListener('click', () => setDimTool('linear'));
  if (btnParallel) btnParallel.addEventListener('click', () => setDimTool('parallel'));
  if (btnAngle) btnAngle.addEventListener('click', () => setDimTool('angle'));
  if (btnDelete) btnDelete.addEventListener('click', deleteSelected);

  function close() {
    closeExportModal();
    modal.hidden = true;
  }
  btnClose.addEventListener('click', close);
  backdrop.addEventListener('click', close);

  if ('ResizeObserver' in window) {
    const ro = new ResizeObserver(() => { if (!modal.hidden) resize(); });
    ro.observe(wrap);
  }

  // ── Открытие ──
  function open(context) {
    ctx = context;
    const isLine = !!(context && context.mode === 'line');

    // Заголовок и видимость контролов зависят от режима.
    const titleEl = modal.querySelector('.section-title-text');
    const wellRow = modal.querySelector('.section-well-row');
    const halfLabel = inpHalf ? inpHalf.closest('label') : null;
    if (isLine) {
      // Ручные размеры от предыдущего разреза не должны оставаться на новом.
      dimMemory.delete('free_section');
      if (wellRow) wellRow.hidden = true;
      if (halfLabel) halfLabel.hidden = true;
      const p1 = context.p1, p2 = context.p2;
      const L = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const az = ((Math.atan2(p2.x - p1.x, p2.y - p1.y) / DEG) + 360) % 360;
      if (titleEl) titleEl.textContent = `Разрез A–B (${L.toFixed(1)} м · азм. ${az.toFixed(0)}°)`;
    } else {
      if (wellRow) wellRow.hidden = false;
      if (halfLabel) halfLabel.hidden = false;
      if (titleEl) titleEl.textContent = 'Разрез по скважине';
    }

    signaturePad.clear();
    fitted = false;
    pending = [];
    hoverSnap = null;
    drag = null;
    selected = null;
    dimTool = null;
    updateToolButtons();
    updateDeleteBtn();
    canvas.style.cursor = '';
    // На мобильных каждый раз стартуем со свёрнутым спойлером —
    // сразу открывается крупный чертёж на всю высоту.
    setExtraOpen(false);
    populateSurfaces();
    populateWells();
    modal.hidden = false;
    requestAnimationFrame(() => { resize(); rebuild(true); });
  }

  return { open, close };
}
