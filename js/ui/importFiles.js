// Импорт файлов: определение типа по расширению, парсинг, добавление в state.layers.
import { parseStr } from '../parsers/strParser.js';
import { parseTxt } from '../parsers/txtParser.js';
import { parseDtm } from '../parsers/dtmParser.js';
import { loadPdf } from '../parsers/pdfOverlay.js';
import { setPerfLoad } from '../perfDiag.js';

const MAX_LAYERS = 10;
let uid = 0;
const newLayerId = () => 'L' + (++uid) + '_' + Date.now();

// Палитра контрастных цветов для поверхностей .dtm.
// Цвета подбираются по кругу, чтобы несколько .dtm сразу отличались.
const DTM_PALETTE = [
  '#2563eb', // синий
  '#16a34a', // зелёный
  '#ea580c', // оранжевый
  '#9333ea', // фиолетовый
  '#0891b2', // бирюзовый
  '#db2777', // розовый
  '#ca8a04', // жёлто-коричневый
  '#dc2626', // красный
];
let dtmColorCursor = 0;
const nextDtmColor = () => DTM_PALETTE[dtmColorCursor++ % DTM_PALETTE.length];
const DEFAULT_DTM_OPACITY = 0.6;

/** basename в lower-case для сопоставления .dtm ↔ .str. */
function baseName(name) {
  return (String(name || '').split(/[\\/]/).pop() || '').toLowerCase();
}

/**
 * Материализует вершины .dtm из парного .str по 1-based таблице records.
 * После этого слой .dtm автономен: копирует координаты в плоский Float64Array
 * и переводит индексы треугольников в локальные 0-based (Uint32Array).
 * Без Map и без объектов {x,y,z} — только типизированные массивы.
 */
function materializeDtm(dtmLayer, strLayer) {
  const raw = dtmLayer.rawIndices;
  if (!raw || !raw.length) {
    dtmLayer.verts = new Float64Array(0);
    dtmLayer.indices = new Uint32Array(0);
    dtmLayer.triCount = 0;
    dtmLayer.rawIndices = null;
    dtmLayer.resolved = true;
    dtmLayer.strLayerId = strLayer.id;
    return;
  }

  // Плоский .str: records[k] — 0-based индекс точки или -1 (разделитель/битая строка).
  const records = strLayer.records;
  const coords = strLayer.coords;
  const ptCount = strLayer.ptCount;
  const recCount = strLayer.recordCount != null ? strLayer.recordCount : records.length;

  // ptToLocal[индекс точки в .str] → локальный индекс вершины в .dtm (-1 = ещё нет).
  const ptToLocal = new Int32Array(ptCount).fill(-1);
  const vertsBuf = new Float64Array(Math.min(ptCount, raw.length) * 3);
  const idxBuf = new Uint32Array(raw.length);
  let vertCount = 0;
  let idxWrite = 0;

  // Возвращает локальный индекс вершины, при первом обращении копирует координаты.
  const localOf = (pi) => {
    let li = ptToLocal[pi];
    if (li < 0) {
      li = vertCount++;
      ptToLocal[pi] = li;
      const o = li * 3;
      vertsBuf[o] = coords[pi * 3];
      vertsBuf[o + 1] = coords[pi * 3 + 1];
      vertsBuf[o + 2] = coords[pi * 3 + 2];
    }
    return li;
  };

  for (let t = 0; t < raw.length; t += 3) {
    const r1 = raw[t] - 1, r2 = raw[t + 1] - 1, r3 = raw[t + 2] - 1;
    if (r1 < 0 || r1 >= recCount || r2 < 0 || r2 >= recCount || r3 < 0 || r3 >= recCount) continue;
    const p1 = records[r1], p2 = records[r2], p3 = records[r3];
    if (p1 < 0 || p2 < 0 || p3 < 0) continue;
    if (p1 >= ptCount || p2 >= ptCount || p3 >= ptCount) continue;
    idxBuf[idxWrite++] = localOf(p1);
    idxBuf[idxWrite++] = localOf(p2);
    idxBuf[idxWrite++] = localOf(p3);
  }

  // Обрезаем буферы по фактической длине и освобождаем промежуточный rawIndices.
  dtmLayer.verts = vertsBuf.slice(0, vertCount * 3);
  dtmLayer.indices = idxBuf.slice(0, idxWrite);
  dtmLayer.triCount = idxWrite / 3;
  dtmLayer.rawIndices = null;
  dtmLayer.resolved = true;
  dtmLayer.strLayerId = strLayer.id;
}

/** Чтение файла: UTF-8, при ошибке — Windows-1251. */
export async function readText(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('windows-1251').decode(buf); }
}

// ── Фоновый парсинг .str/.dtm в Web Worker с фолбэком на основной поток ──────
// Воркер создаётся лениво при первом импорте .str/.dtm. Если module worker
// не поддерживается (старый WebView) — разбор мягко выполняется на основном потоке.
let worker = null;
let workerDisabled = false;
let workerSeq = 0;
const pending = new Map(); // id -> { resolve, reject }

/** Специальная ошибка «воркер недоступен» — повод для фолбэка на основной поток. */
class WorkerFallbackError extends Error {}

function rejectAllPending(err) {
  for (const { reject } of pending.values()) reject(err);
  pending.clear();
}

/** Отключает воркер и отклоняет все ожидающие промисы ошибкой фолбэка. */
function disableWorker(err) {
  workerDisabled = true;
  if (worker) {
    try { worker.terminate(); } catch { /* ignore */ }
    worker = null;
  }
  rejectAllPending(err || new WorkerFallbackError('worker disabled'));
}

/** Лениво создаёт воркер; возвращает null, если он недоступен. */
function ensureWorker() {
  if (workerDisabled) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL('../parsers/parseWorker.js', import.meta.url), { type: 'module' });
  } catch {
    disableWorker(new WorkerFallbackError('worker init failed'));
    return null;
  }
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    // Резолвим весь ответ (result + timing), чтобы замерить этапы импорта.
    if (data.ok) p.resolve(data);
    else p.reject(new Error(data.error || 'Ошибка парсинга'));
  };
  // Ошибка загрузки/инициализации модуля воркера — переключаемся на основной поток.
  worker.onerror = () => disableWorker(new WorkerFallbackError('worker error'));
  return worker;
}

/**
 * Парсит .str/.dtm в воркере. При недоступности воркера (или ошибке его
 * инициализации/загрузки) мягко разбирает файл на основном потоке.
 * Ошибки самого парсера пробрасываются наверх без фолбэка.
 * Возвращает { result, mode, readMs, parseMs, liteMs, ipcMs } для диагностики.
 */
async function parseFileOffThread(kind, file, { swap = false, liteMode = false } = {}) {
  const w = ensureWorker();
  if (w) {
    try {
      const tRead0 = performance.now();
      const buffer = await file.arrayBuffer();
      const readMs = performance.now() - tRead0;
      const id = ++workerSeq;
      const tIpc0 = performance.now();
      const data = await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          w.postMessage({ id, kind, buffer, swap, liteMode }, [buffer]);
        } catch {
          pending.delete(id);
          reject(new WorkerFallbackError('postMessage failed'));
        }
      });
      const ipcTotal = performance.now() - tIpc0;
      const timing = data.timing || { tDecode: 0, tParse: 0, tLite: 0 };
      const parseMs = (timing.tDecode || 0) + (timing.tParse || 0);
      const liteMs = timing.tLite || 0;
      // Накладные расходы Structured Clone: ожидание минус полезная работа воркера.
      const ipcMs = Math.max(0, ipcTotal - parseMs - liteMs);
      return { result: data.result, mode: 'worker', readMs, parseMs, liteMs, ipcMs };
    } catch (err) {
      // Ошибка самого парсера — пробрасываем наверх.
      if (!(err instanceof WorkerFallbackError)) throw err;
      // Иначе — фолбэк на основной поток ниже.
    }
  }
  const tRead0 = performance.now();
  const text = await readText(file);
  const readMs = performance.now() - tRead0;
  const tParse0 = performance.now();
  const result = kind === 'str' ? parseStr(text, !!swap) : parseDtm(text, !!swap);
  const parseMs = performance.now() - tParse0;
  return { result, mode: 'main', readMs, parseMs, liteMs: 0, ipcMs: 0 };
}

/** Сводка по текущим слоям для статус-строки. */
export function summary(state) {
  if (!state.layers.length) return 'Нет слоёв. Нажмите «Импорт» для загрузки.';
  const parts = state.layers.map(L => {
    if (L.kind === 'pdf') return `PDF: ${L.name}${L.pageNum ? ` (лист ${L.pageNum})` : ''}`;
    if (L.kind === 'dtm') {
      return L.resolved
        ? `DTM: ${L.name} (${L.triCount || 0} треуг.)`
        : `DTM: ${L.name} (ожидает ${L.waitingFor})`;
    }
    return `${L.name}: точек ${L.ptCount ?? (L.pts ? L.pts.length : 0)}, линий ${L.groupCount ?? (L.groups ? L.groups.length : 0)}`;
  });
  return parts.join(' | ') + '. Нажмите на точку, чтобы увидеть данные.';
}

export function createImportHandler({
  state,
  r2,
  pdfPagesModal,
  layersPanel,
  setInfo,
  redraw,
  recomputePdfAffine,
  reset3dPivot,
}) {
  async function handleFiles(fileList, opts = {}) {
    // Замеры этапов импорта для диагностической панели (perfDiag).
    const tStart = performance.now();
    const perf = { readMs: 0, parseMs: 0, liteMs: 0, ipcMs: 0, matMs: 0 };
    let sawWorker = false;
    let measured = false;
    // .str обрабатываем раньше .dtm, чтобы при одновременном выборе .dtm сразу нашёл пару.
    const rank = e => (e === 'str' ? 0 : e === 'dtm' ? 2 : 1);
    const files = [...fileList].sort((a, b) => {
      const ea = (a.name.split('.').pop() || '').toLowerCase();
      const eb = (b.name.split('.').pop() || '').toLowerCase();
      return rank(ea) - rank(eb);
    });
    if (!files.length) return;
    const swap = !!opts.swap;
    const drawLine = !!opts.drawLine;
    let lastErr = '';

    for (const f of files) {
      if (state.layers.length >= MAX_LAYERS) {
        lastErr = `Достигнут лимит ${MAX_LAYERS} слоёв`;
        break;
      }
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      try {
        if (ext === 'pdf') {
          setInfo('Загрузка PDF…');
          const tmpLib = window.pdfjsLib;
          if (!tmpLib) throw new Error('pdf.js не загружен');
          const doc = await tmpLib.getDocument({ data: await f.arrayBuffer() }).promise;
          const pageCount = doc.numPages;
          // В lite-режиме ограничиваем разрешение растра (экономия ОЗУ на 3 ГБ).
          const liteMode = document.body.classList.contains('lite-mode');

          try {
            let pages = [1];
            if (pageCount > 1) {
              const chosen = await pdfPagesModal.open(pageCount);
              if (!chosen) { continue; }
              pages = chosen;
            }

            for (const pageNum of pages) {
              if (state.layers.length >= MAX_LAYERS) {
                lastErr = `Достигнут лимит ${MAX_LAYERS} слоёв`;
                break;
              }
              // Передаём уже открытый doc — файл не парсится повторно на каждой странице.
              const pdf = await loadPdf(f, pageNum, { doc, liteMode });
              state.layers.push({
                id: newLayerId(), kind: 'pdf',
                name: pageCount > 1 ? `${f.name} (лист ${pageNum})` : f.name,
                pageNum, pageCount,
                visible: true, locked: false,
                canvas: pdf.canvas, width: pdf.width, height: pdf.height,
                affine: null, userAffine: false,
              });
            }
          } finally {
            // Освобождаем память pdf.js после рендера всех выбранных страниц.
            if (doc.destroy) doc.destroy();
          }
        } else if (ext === 'str') {
          setInfo('Загрузка ' + f.name + '…');
          const parsed = await parseFileOffThread('str', f, {
            swap: false,
            liteMode: document.body.classList.contains('lite-mode'),
          });
          measured = true;
          perf.readMs += parsed.readMs;
          perf.parseMs += parsed.parseMs;
          perf.liteMs += parsed.liteMs;
          perf.ipcMs += parsed.ipcMs;
          if (parsed.mode === 'worker') sawWorker = true;
          const result = parsed.result;
          const layer = {
            id: newLayerId(), kind: 'str', name: f.name,
            visible: true, locked: false,
            // Плоский формат на TypedArray (см. state.js).
            flat: true,
            ptCount: result.ptCount,
            coords: result.coords,
            ptIds: result.ptIds,
            records: result.records,
            recordCount: result.recordCount,
            groupCount: result.groupCount,
            groupIds: result.groupIds,
            groupOffsets: result.groupOffsets,
            groupBboxes: result.groupBboxes,
            groupTexts: result.groupTexts,
            dMap: result.dMap,
            drills: result.drills,
            header: result.header,
            // bbox слоя и стрингов посчитан парсером — нужен 2D-рендеру для отсечения.
            bbox: result.bbox,
            liteIndices: result.liteIndices,
            liteOffsets: result.liteOffsets,
          };
          state.layers.push(layer);
          // Резолвим ожидающие .dtm, которые ждали именно этот .str.
          for (const L of state.layers) {
            if (L.kind === 'dtm' && !L.resolved && L.waitingFor === baseName(f.name)) {
              const tMat0 = performance.now();
              materializeDtm(L, layer);
              perf.matMs += performance.now() - tMat0;
            }
          }
        } else if (ext === 'dtm') {
          setInfo('Загрузка ' + f.name + '…');
          const parsed = await parseFileOffThread('dtm', f, { swap: false });
          measured = true;
          perf.readMs += parsed.readMs;
          perf.parseMs += parsed.parseMs;
          perf.liteMs += parsed.liteMs;
          perf.ipcMs += parsed.ipcMs;
          if (parsed.mode === 'worker') sawWorker = true;
          const result = parsed.result;
          const layer = {
            id: newLayerId(), kind: 'dtm', name: f.name,
            visible: true, locked: false,
            resolved: false, waitingFor: baseName(result.strName),
            // Плоские типизированные массивы: verts — [x0,y0,z0,...], indices — 0-based тройки.
            verts: null, indices: null,
            rawIndices: result.rawIndices, triCount: result.triCount,
            boundary: result.boundary,
            // Индивидуальные цвет и прозрачность поверхности этого .dtm.
            color: nextDtmColor(),
            opacity: DEFAULT_DTM_OPACITY,
          };
          const target = state.layers.find(
            L => L.kind === 'str' && baseName(L.name) === baseName(result.strName)
          );
          if (target) {
            const tMat0 = performance.now();
            materializeDtm(layer, target);
            perf.matMs += performance.now() - tMat0;
          }
          state.layers.push(layer);
        } else if (ext === 'txt') {
          const text = await readText(f);
          const parsed = parseTxt(text, swap, drawLine);
          state.layers.push({
            id: newLayerId(), kind: 'txt', name: f.name,
            visible: true, locked: false,
            pts: parsed.pts, groups: parsed.groups,
          });
        } else {
          // Неподдерживаемый формат — понятное уведомление вместо попытки парсинга.
          lastErr = `«${f.name}»: формат не поддерживается (ожидается .str, .dtm, .txt или .pdf)`;
        }
      } catch (err) {
        lastErr = `«${f.name}»: ${err.message}`;
      }
    }

    recomputePdfAffine();
    r2.resetHighlight();
    reset3dPivot && reset3dPivot();
    layersPanel.render();
    setInfo(lastErr || summary(state));
    redraw(true);

    // totalMs — от начала handleFiles до завершения redraw(true) + один кадр rAF.
    if (measured) {
      requestAnimationFrame(() => {
        setPerfLoad({
          mode: sawWorker ? 'worker' : 'main',
          totalMs: performance.now() - tStart,
          readMs: perf.readMs,
          parseMs: perf.parseMs,
          liteMs: perf.liteMs,
          ipcMs: perf.ipcMs,
          matMs: perf.matMs,
        });
      });
    }
  }

  return handleFiles;
}