// Парсер .str (Surpac). Плоский формат на TypedArray: точки каждого стринга
// идут подряд, поэтому слой описывается массивами без сотен тысяч JS-объектов.

// kind: 'line' — линия, 'points' — точка (может быть устьем скважины со стволом).
// labelField: какое значение показывать рядом с точкой: 'z' | 'd1' | 'd3' | ...
//   (labelZ: true — устаревший синоним labelField: 'z', оставлен для совместимости)
// centerD: N — в центре контура подпись из поля DN
export const STYLES = {
  1:   { kind: 'line',   color: '#000000', width: 1 },
  2:   { kind: 'line',   color: '#0000ff', width: 2 },
  3:   { kind: 'line',   color: '#33ffff', width: 1 },
  4:   { kind: 'line',   color: '#cc6600', width: 2 },
  5:   { kind: 'line',   color: '#ff3333', width: 1 },
  6:   { kind: 'line',   color: '#ffff00', width: 1 },
  7:   { kind: 'line',   color: '#ff9933', width: 1 },
  8:   { kind: 'line',   color: '#00ff00', width: 2 },
  103: { kind: 'points', color: '#808080', size: 1 },
  216: { kind: 'line',   color: '#99CCFF', width: 1 },
  503: { kind: 'points', color: '#000000', size: 1, labelField: 'z' },
  202: { kind: 'line',   color: '#000000', width: 2 },
  203: { kind: 'line',   color: '#000000', width: 1 },
  211: { kind: 'line',   color: '#a0522d', width: 1 },
  465: { kind: 'line',   color: '#ff0000', width: 2, centerD: 4 },
  467: { kind: 'line',   color: '#0000cc', width: 2, centerD: 4 },

  // ── Скважины БВР (172–179).
  // Ствол строится автоматически, если у точки заполнены D9 (азимут) и D10 (наклон).
  // labelField: 'd3' — рядом с устьем показывается номер скважины (поле D3).
  172: { kind: 'points', color: '#0000ff', size: 3, width: 1, labelField: 'd3' },
  173: { kind: 'points', color: '#000000', size: 3, width: 1, labelField: 'd3' },
  174: { kind: 'points', color: '#ff0000', size: 3, width: 1, labelField: 'd3' },
  175: { kind: 'points', color: '#ff0000', size: 3, width: 2, labelField: 'd3' },
  176: { kind: 'points', color: '#ff0000', size: 3, width: 1, labelField: 'd3' },
  177: { kind: 'points', color: '#000000', size: 3, width: 1, labelField: 'd3' },
  178: { kind: 'points', color: '#0000ff', size: 3, width: 1, labelField: 'd3' },
  179: { kind: 'points', color: '#00ff33', size: 3, width: 1, labelField: 'd3' },
};
// Для остальных номеров — как «стринг 1» по умолчанию в Surpac
export const DEFAULT_STYLE = { kind: 'line', color: '#000000', width: 1 };

// Словарь полей .str (D1..D26). Используется в статус-строке и в будущем UI выбора поля.
export const STR_FIELDS = {
  1:  'БВР / имя точки',
  2:  'БВР-блок',
  3:  '№ скважины',
  4:  'Глубина проект',
  5:  'Диаметр скважины',
  8:  'Перебур',
  9:  'Азимут',
  10: 'Угол наклона',
  21: 'Маркшейдер',
  22: 'Проектировщик',
  23: 'Глубина факт',
  24: 'Карьер',
  25: 'Горизонт',
  26: '№ блока',
};

// Общий пустой массив D-полей: не создаём новый на каждую точку рельефа.
const EMPTY_D = Object.freeze([]);
// Общий декодер плоского словаря D-полей (не-fatal: байты уже нормализованы).
const dDecoder = new TextDecoder('utf-8');

// ── Хелперы ──
const numField = v => {
  if (v == null || v === '') return null;
  const n = +v;
  return Number.isFinite(n) ? n : null;
};

/** Центроид полигона (для подписи контура). */
export function centroid(P) {
  let A = 0, cx = 0, cy = 0;
  for (let i = 0; i < P.length; i++) {
    const p = P[i], q = P[(i + 1) % P.length];
    const w = p.x * q.y - q.x * p.y;
    A += w; cx += (p.x + q.x) * w; cy += (p.y + q.y) * w;
  }
  if (Math.abs(A) < 1e-9) {
    return { x: P.reduce((s, p) => s + p.x, 0) / P.length,
             y: P.reduce((s, p) => s + p.y, 0) / P.length };
  }
  return { x: cx / (3 * A), y: cy / (3 * A) };
}

/** Центроид полигона по плоским координатам в диапазоне [start .. end). */
function centroidFlat(coords, start, end) {
  const n = end - start;
  if (n <= 0) return { x: 0, y: 0 };
  let A = 0, cx = 0, cy = 0;
  for (let i = 0; i < n; i++) {
    const p = start + i, q = start + ((i + 1) % n);
    const px = coords[p * 3], py = coords[p * 3 + 1];
    const qx = coords[q * 3], qy = coords[q * 3 + 1];
    const w = px * qy - qx * py;
    A += w; cx += (px + qx) * w; cy += (py + qy) * w;
  }
  if (Math.abs(A) < 1e-9) {
    let sx = 0, sy = 0;
    for (let i = start; i < end; i++) { sx += coords[i * 3]; sy += coords[i * 3 + 1]; }
    return { x: sx / n, y: sy / n };
  }
  return { x: cx / (3 * A), y: cy / (3 * A) };
}

/**
 * Упрощение полилинии по алгоритму Дугласа–Пекера (итеративно, на стеке —
 * чтобы не переполнять стек на очень длинных стрингах).
 * Работает по координатам X, Y (в метрах). Первая и последняя точки
 * сохраняются всегда. Возвращает подмножество исходных объектов точек.
 *
 * @param {Array<{x:number,y:number}>} points исходная полилиния
 * @param {number} tolerance допуск в метрах
 * @returns {Array<{x:number,y:number}>} упрощённая полилиния
 */
export function simplifyPolyline2D(points, tolerance) {
  const n = points.length;
  if (n <= 2) return points.slice();
  const tol2 = tolerance * tolerance;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    if (last - first < 2) continue;
    const ax = points[first].x, ay = points[first].y;
    const bx = points[last].x, by = points[last].y;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let maxDist2 = -1, maxIdx = -1;
    for (let i = first + 1; i < last; i++) {
      const px = points[i].x - ax, py = points[i].y - ay;
      let d2;
      if (len2 === 0) {
        // Вырожденный отрезок: расстояние до точки.
        d2 = px * px + py * py;
      } else {
        // Расстояние от точки до отрезка (с проекцией, ограниченной концами).
        let t = (px * dx + py * dy) / len2;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const ex = px - t * dx, ey = py - t * dy;
        d2 = ex * ex + ey * ey;
      }
      if (d2 > maxDist2) { maxDist2 = d2; maxIdx = i; }
    }
    if (maxDist2 > tol2) {
      keep[maxIdx] = 1;
      stack.push([first, maxIdx], [maxIdx, last]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i]);
  return out;
}

/**
 * Упрощение полилинии по плоским координатам в диапазоне [start .. end).
 * Возвращает массив абсолютных индексов точек (в layer.coords), которые нужно
 * оставить. Без промежуточных массивов объектов и без Map.
 */
function simplifyFlatIndices(coords, start, end, tolerance) {
  const n = end - start;
  if (n <= 2) {
    const out = [];
    for (let i = start; i < end; i++) out.push(i);
    return out;
  }
  const tol2 = tolerance * tolerance;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    if (last - first < 2) continue;
    const ax = coords[(start + first) * 3], ay = coords[(start + first) * 3 + 1];
    const bx = coords[(start + last) * 3], by = coords[(start + last) * 3 + 1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let maxDist2 = -1, maxIdx = -1;
    for (let i = first + 1; i < last; i++) {
      const px = coords[(start + i) * 3] - ax, py = coords[(start + i) * 3 + 1] - ay;
      let d2;
      if (len2 === 0) {
        d2 = px * px + py * py;
      } else {
        let t = (px * dx + py * dy) / len2;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const ex = px - t * dx, ey = py - t * dy;
        d2 = ex * ex + ey * ey;
      }
      if (d2 > maxDist2) { maxDist2 = d2; maxIdx = i; }
    }
    if (maxDist2 > tol2) {
      keep[maxIdx] = 1;
      stack.push([first, maxIdx], [maxIdx, last]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(start + i);
  return out;
}

/**
 * Лениво строит упрощённую геометрию линий слоя для lite-режима.
 * Для плоского .str пишет результат в layer.liteIndices / layer.liteOffsets.
 * Для .txt (без layer.flat) — прежняя ветка с g.liteIdx.
 * Идемпотентна: повторные вызовы не пересчитывают уже готовые данные.
 */
export function ensureLiteGeometry(layer) {
  if (!layer) return;

  // ── Плоский .str ──
  if (layer.flat) {
    if (layer.liteOffsets) return;
    const gc = layer.groupCount;
    const off = layer.groupOffsets;
    const ids = layer.groupIds;
    const coords = layer.coords;
    const liteOffsets = new Uint32Array(gc + 1);
    let liteIndices = new Uint32Array(1024);
    let liteLen = 0;
    for (let g = 0; g < gc; g++) {
      const start = off[g], end = off[g + 1];
      const st = STYLES[ids[g]];
      const isLine = !st || st.kind === 'line';
      // Точки (устья скважин и т.п.) не упрощаем — иначе потеряем данные.
      if (!isLine || end - start <= 4) { liteOffsets[g + 1] = liteLen; continue; }
      const kept = simplifyFlatIndices(coords, start, end, 0.5);
      if (kept.length >= end - start) { liteOffsets[g + 1] = liteLen; continue; }
      if (liteLen + kept.length > liteIndices.length) {
        let cap = liteIndices.length;
        while (cap < liteLen + kept.length) cap *= 2;
        const nb = new Uint32Array(cap);
        nb.set(liteIndices);
        liteIndices = nb;
      }
      for (let k = 0; k < kept.length; k++) liteIndices[liteLen++] = kept[k];
      liteOffsets[g + 1] = liteLen;
    }
    layer.liteIndices = liteIndices.slice(0, liteLen);
    layer.liteOffsets = liteOffsets;
    return;
  }

  // ── .txt (объектный формат) ──
  if (!layer.groups || !layer.pts) return;
  for (const g of layer.groups) {
    if (g.liteIdx !== undefined) continue;
    const st = STYLES[g.id];
    // Явный kind группы (TXT) имеет приоритет; иначе — по стилю стринга.
    const isLine = g.kind ? g.kind === 'line' : (!st || st.kind === 'line');
    // Точки (устья скважин и т.п.) не упрощаем — иначе потеряем данные.
    if (!isLine || g.idx.length <= 4) { g.liteIdx = null; continue; }
    const P = g.idx.map(i => layer.pts[i]);
    const simp = simplifyPolyline2D(P, 0.5);
    if (simp.length >= P.length) { g.liteIdx = null; continue; }
    // Обратное сопоставление объектов точек → индексы в layer.pts.
    const pos = new Map();
    for (let k = 0; k < P.length; k++) pos.set(P[k], k);
    g.liteIdx = simp.map(p => g.idx[pos.get(p)]);
  }
}

/**
 * Ствол скважины по D9 (азимут), D10 (наклон) и глубине:
 *   D23 (факт) имеет приоритет над D4 (проект). Если оба пусты — ствола нет.
 * Соглашения: азимут 0°=север, 90°=восток, по часовой.
 *             наклон отрицательный вниз (−90° = вертикально вниз).
 * Глубина — по стволу (не проекция).
 */
function computeDrill(d, x, y, z) {
  const az  = numField(d[8]);    // D9
  const dip = numField(d[9]);    // D10
  if (az == null || dip == null) return null;

  const d23 = numField(d[22]);   // D23
  const d4  = numField(d[3]);    // D4
  const depth = d23 != null ? d23 : d4;
  if (depth == null || depth === 0) return null;

  const arad = az  * Math.PI / 180;
  const drad = dip * Math.PI / 180;
  const cos = Math.cos(drad), sin = Math.sin(drad);

  // x = восток, y = север, z = вверх
  const dx = depth * cos * Math.sin(arad);
  const dy = depth * cos * Math.cos(arad);
  const dz = depth * sin;

  return {
    az, dip, depth,
    actual: d23 != null,
    end: { x: x + dx, y: y + dy, z: z + dz },
  };
}

// ── Байтовый сканер ──
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const cp1251Decoder = new TextDecoder('windows-1251');

/** Декодирует срез байтов: UTF-8, при ошибке — Windows-1251. */
function decodeSlice(u8, start, end) {
  const sub = u8.subarray(start, end);
  try { return utf8Decoder.decode(sub); }
  catch { return cp1251Decoder.decode(sub); }
}

/** Индекс конца строки (до \r или \n). */
function findLineEnd(u8, p, len) {
  while (p < len && u8[p] !== 13 && u8[p] !== 10) p++;
  return p;
}

/** Позиция начала следующей строки (после \r\n / \n / \r). */
function nextLine(u8, p, len) {
  if (p < len && u8[p] === 13) p++;
  if (p < len && u8[p] === 10) p++;
  return p;
}

/**
 * Быстрый сканер одного числа (знак, целая часть, дробная, экспонента e/E).
 * Возвращает { ok, value, pos }.
 */
function scanNumber(u8, p, end) {
  while (p < end && (u8[p] === 32 || u8[p] === 9)) p++;
  let sign = 1;
  if (p < end && u8[p] === 45) { sign = -1; p++; }
  else if (p < end && u8[p] === 43) { p++; }
  let intPart = 0, hasDigits = false;
  while (p < end && u8[p] >= 48 && u8[p] <= 57) {
    intPart = intPart * 10 + (u8[p] - 48);
    hasDigits = true;
    p++;
  }
  let frac = 0, fracDiv = 1;
  if (p < end && u8[p] === 46) {
    p++;
    while (p < end && u8[p] >= 48 && u8[p] <= 57) {
      frac = frac * 10 + (u8[p] - 48);
      fracDiv *= 10;
      hasDigits = true;
      p++;
    }
  }
  let exp = 0, expSign = 1, hasExp = false;
  if (p < end && (u8[p] === 101 || u8[p] === 69)) {
    p++;
    if (p < end && u8[p] === 45) { expSign = -1; p++; }
    else if (p < end && u8[p] === 43) { p++; }
    let expDigits = false;
    while (p < end && u8[p] >= 48 && u8[p] <= 57) {
      exp = exp * 10 + (u8[p] - 48);
      expDigits = true;
      p++;
    }
    if (expDigits) hasExp = true;
  }
  if (!hasDigits) return { ok: false, value: 0, pos: p };
  let value = sign * (intPart + frac / fracDiv);
  if (hasExp) value *= Math.pow(10, expSign * exp);
  return { ok: true, value, pos: p };
}

/**
 * Читает первые `count` полей через запятую. Возвращает { ok, vals, pos },
 * где pos — позиция сразу после последнего прочитанного числа.
 */
function scanFields(u8, p, end, count) {
  const vals = [];
  let pos = p;
  for (let i = 0; i < count; i++) {
    const r = scanNumber(u8, pos, end);
    if (!r.ok) return { ok: false, vals, pos };
    vals.push(r.value);
    pos = r.pos;
    while (pos < end && (u8[pos] === 32 || u8[pos] === 9)) pos++;
    if (i < count - 1) {
      if (pos >= end || u8[pos] !== 44) return { ok: false, vals, pos };
      pos++;
    }
  }
  return { ok: true, vals, pos };
}

/**
 * Служебная строка осей Surpac: `0, 0.000, ...` (id=0 и 6+ нулевых полей).
 * Она не входит в 1-based таблицу записей, используемую .dtm.
 */
function isAxisLineBytes(u8, p, end) {
  const fields = [];
  let pos = p;
  while (true) {
    let q = pos;
    while (q < end && (u8[q] === 32 || u8[q] === 9)) q++;
    let fieldEnd = q;
    while (fieldEnd < end && u8[fieldEnd] !== 44) fieldEnd++;
    fields.push({ start: q, end: fieldEnd });
    if (fieldEnd >= end) break;
    pos = fieldEnd + 1;
  }
  if (fields.length < 7) return false;
  const f0 = scanNumber(u8, fields[0].start, fields[0].end);
  if (!f0.ok || Math.trunc(f0.value) !== 0) return false;
  for (let i = 1; i < fields.length; i++) {
    const f = fields[i];
    let empty = true;
    for (let k = f.start; k < f.end; k++) {
      if (u8[k] !== 32 && u8[k] !== 9) { empty = false; break; }
    }
    if (empty) continue;
    const r = scanNumber(u8, f.start, f.end);
    if (!r.ok || r.value !== 0) return false;
  }
  return true;
}

// ── Растущие буферы ──
function growF64(a) { const b = new Float64Array(a.length * 2); b.set(a); return b; }
function growI32(a) { const b = new Int32Array(a.length * 2); b.set(a); return b; }
function growU32(a) { const b = new Uint32Array(a.length * 2); b.set(a); return b; }

/**
 * Быстрый байтовый парсер .str — за один проход, без split/map по всему файлу.
 * @param {Uint8Array} u8  содержимое .str
 * @param {boolean} swap   поменять X/Y
 * @returns плоская структура слоя .str (см. комментарий в state.js)
 */
export function parseStrBytes(u8, swap = false) {
  const len = u8.length;
  let pos = 0;

  // Заголовок — первая строка.
  const headerEnd = findLineEnd(u8, 0, len);
  const header = decodeSlice(u8, 0, headerEnd);
  pos = nextLine(u8, headerEnd, len);

  // Строка 1 — служебная ось Surpac? Если да — пропускаем (не в records).
  if (pos < len) {
    const l1End = findLineEnd(u8, pos, len);
    if (isAxisLineBytes(u8, pos, l1End)) pos = nextLine(u8, l1End, len);
  }

  let coords = new Float64Array(4096 * 3);
  let ptIds = new Int32Array(4096);
  let records = new Int32Array(4096);
  let groupIds = new Int32Array(1024);
  let groupOffsets = new Uint32Array(1025);
  let ptCount = 0;
  let recordCount = 0;
  let groupCount = 0;
  let curId = null;
  const drills = new Map();
  // ── Плоский словарь уникальных наборов D-полей (flatVersion: 2) ──
  let ptDIdx = new Uint32Array(4096);       // 0 — нет D-полей, 1..dCount — индекс словаря
  let dBlob = new Uint8Array(4096);         // склеенные UTF-8 байты наборов через '\x1f'
  let dBlobLen = 0;
  let dBlobOffsets = new Uint32Array(1025); // байтовые границы: [did-1 .. did)
  dBlobOffsets[0] = 0;
  let dCount = 0;
  const tailToId = new Map();               // key (поля через '\x1f') -> did
  let didColBits = new Uint32Array(1025);   // битовая маска непустых колонок для did
  const streamColBits = new Map();          // streamId -> битовая маска колонок
  const dTailEncoder = new TextEncoder();
  // Кэш декодированных наборов на время парсинга (для скважин и подписей).
  const didCache = new Map();
  const getD = did => {
    let arr = didCache.get(did);
    if (!arr) {
      arr = dDecoder.decode(dBlob.subarray(dBlobOffsets[did - 1], dBlobOffsets[did])).split('\x1f');
      didCache.set(did, arr);
    }
    return arr;
  };
  // 1-элементный кэш предыдущего непустого хвоста D-полей.
  let prevStart = 0, prevLen = 0, prevDid = 0;

  while (pos < len) {
    const end = findLineEnd(u8, pos, len);
    // Пустая/пробельная строка — пропускаем (не занимает слот records).
    let q = pos;
    while (q < end && (u8[q] === 32 || u8[q] === 9)) q++;
    if (q >= end) { pos = nextLine(u8, end, len); continue; }

    const r = scanFields(u8, q, end, 4);
    if (!r.ok) {
      if (r.vals.length >= 1 && Math.trunc(r.vals[0]) === 0) curId = null;
      if (recordCount >= records.length) records = growI32(records);
      records[recordCount++] = -1;
      pos = nextLine(u8, end, len);
      continue;
    }
    const id = Math.trunc(r.vals[0]);
    if (id === 0) {
      curId = null;
      if (recordCount >= records.length) records = growI32(records);
      records[recordCount++] = -1;
      pos = nextLine(u8, end, len);
      continue;
    }
    const a = r.vals[1], b = r.vals[2], z = r.vals[3];
    const x = swap ? a : b;   // в файле: Y, X, Z
    const y = swap ? b : a;

    // Новая группа (стринг) — точки идут подряд.
    if (curId === null || curId !== id) {
      curId = id;
      if (groupCount >= groupIds.length) groupIds = growI32(groupIds);
      groupIds[groupCount] = id;
      if (groupCount >= groupOffsets.length) groupOffsets = growU32(groupOffsets);
      groupOffsets[groupCount] = ptCount;
      groupCount++;
    }

    // Запись точки в плоские буферы.
    if (ptCount * 3 + 3 > coords.length) coords = growF64(coords);
    if (ptCount >= ptIds.length) ptIds = growI32(ptIds);
    if (ptCount >= ptDIdx.length) ptDIdx = growU32(ptDIdx);
    coords[ptCount * 3] = x;
    coords[ptCount * 3 + 1] = y;
    coords[ptCount * 3 + 2] = z;
    ptIds[ptCount] = id;
    const ptIdx = ptCount;
    ptCount++;

    if (recordCount >= records.length) records = growI32(records);
    records[recordCount++] = ptIdx;

    // D-поля после 4-й запятой: декодируем только непустой хвост.
    let dPos = r.pos;
    while (dPos < end && (u8[dPos] === 32 || u8[dPos] === 9)) dPos++;
    if (dPos < end && u8[dPos] === 44) dPos++;
    let hasContent = false;
    for (let k = dPos; k < end; k++) {
      const c = u8[k];
      if (c !== 32 && c !== 9 && c !== 44) { hasContent = true; break; }
    }
    if (hasContent) {
      const tailLen = end - dPos;
      let did = 0;
      let dArr = null;
      // Быстрый путь: хвост побайтно совпадает с предыдущим непустым —
      // переиспользуем did без TextDecoder/split/TextEncoder.
      if (prevDid && tailLen === prevLen) {
        let same = true;
        for (let k = 0; k < tailLen; k++) {
          if (u8[dPos + k] !== u8[prevStart + k]) { same = false; break; }
        }
        if (same) did = prevDid;
      }
      if (!did) {
        dArr = decodeSlice(u8, dPos, end).split(',').map(s => s.trim());
        let any = false;
        for (let k = 0; k < dArr.length; k++) if (dArr[k] !== '') { any = true; break; }
        if (any) {
          const key = dArr.join('\x1f');
          did = tailToId.get(key) || 0;
          if (!did) {
            did = ++dCount;
            tailToId.set(key, did);
            const bytes = dTailEncoder.encode(key);
            if (dBlobLen + bytes.length > dBlob.length) {
              let cap = dBlob.length;
              while (cap < dBlobLen + bytes.length) cap *= 2;
              const nb = new Uint8Array(cap);
              nb.set(dBlob);
              dBlob = nb;
            }
            dBlob.set(bytes, dBlobLen);
            dBlobLen += bytes.length;
            if (dCount >= dBlobOffsets.length) dBlobOffsets = growU32(dBlobOffsets);
            dBlobOffsets[dCount] = dBlobLen;
            let bits = 0;
            for (let k = 0; k < dArr.length; k++) if (dArr[k] !== '') bits |= (1 << k);
            if (dCount >= didColBits.length) didColBits = growU32(didColBits);
            didColBits[dCount] = bits;
          }
        }
      }
      if (did) {
        ptDIdx[ptIdx] = did;
        // Битовая маска колонок текущего стринга — для streamDCols.
        const bits = didColBits[did];
        streamColBits.set(id, (streamColBits.get(id) || 0) | bits);
        const st = STYLES[id];
        if (st && st.kind === 'points') {
          const arr = dArr || getD(did);
          const drill = computeDrill(arr, x, y, z);
          if (drill) drills.set(ptIdx, drill);
        }
      }
      prevStart = dPos; prevLen = tailLen; prevDid = did;
    }

    pos = nextLine(u8, end, len);
  }

  // Завершаем groupOffsets: groupCount + 1 записей.
  if (groupCount >= groupOffsets.length) groupOffsets = growU32(groupOffsets);
  groupOffsets[groupCount] = ptCount;

  // Обрезаем буферы по фактической длине.
  const coordsOut = coords.slice(0, ptCount * 3);
  const ptIdsOut = ptIds.slice(0, ptCount);
  const recordsOut = records.slice(0, recordCount);
  const groupIdsOut = groupIds.slice(0, groupCount);
  const groupOffsetsOut = groupOffsets.slice(0, groupCount + 1);

  // ── Bbox стрингов и всего слоя (включая концы стволов скважин) ──
  const groupBboxes = new Float64Array(groupCount * 4);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let g = 0; g < groupCount; g++) {
    const start = groupOffsetsOut[g], end = groupOffsetsOut[g + 1];
    let gminX = Infinity, gmaxX = -Infinity, gminY = Infinity, gmaxY = -Infinity;
    for (let p = start; p < end; p++) {
      const px = coordsOut[p * 3], py = coordsOut[p * 3 + 1];
      if (px < gminX) gminX = px;
      if (px > gmaxX) gmaxX = px;
      if (py < gminY) gminY = py;
      if (py > gmaxY) gmaxY = py;
      const dr = drills.get(p);
      if (dr) {
        const e = dr.end;
        if (e.x < gminX) gminX = e.x;
        if (e.x > gmaxX) gmaxX = e.x;
        if (e.y < gminY) gminY = e.y;
        if (e.y > gmaxY) gmaxY = e.y;
      }
    }
    if (gminX === Infinity) { gminX = 0; gmaxX = 0; gminY = 0; gmaxY = 0; }
    groupBboxes[g * 4] = gminX;
    groupBboxes[g * 4 + 1] = gmaxX;
    groupBboxes[g * 4 + 2] = gminY;
    groupBboxes[g * 4 + 3] = gmaxY;
    if (gminX < minX) minX = gminX;
    if (gmaxX > maxX) maxX = gmaxX;
    if (gminY < minY) minY = gminY;
    if (gmaxY > maxY) maxY = gmaxY;
  }
  const bbox = minX === Infinity ? null : { minX, maxX, minY, maxY };

  // ── Подписи в центре контура (centerD) ──
  const groupTexts = [];
  for (let g = 0; g < groupCount; g++) {
    const st = STYLES[groupIdsOut[g]];
    if (!st || !st.centerD) continue;
    const start = groupOffsetsOut[g], end = groupOffsetsOut[g + 1];
    let text = '';
    for (let p = start; p < end; p++) {
      const did = ptDIdx[p];
      if (!did) continue;
      const d = getD(did);
      if (d && d[st.centerD - 1]) { text = d[st.centerD - 1]; break; }
    }
    const c = centroidFlat(coordsOut, start, end);
    groupTexts.push({ gIdx: g, text, x: c.x, y: c.y });
  }

  // ── Компактная карта непустых D-колонок по стрингам (для окна полей) ──
  const streamDCols = {};
  for (const [sid, bits] of streamColBits) {
    const cols = [];
    for (let k = 0; k < 26; k++) if (bits & (1 << k)) cols.push(k + 1);
    if (cols.length) streamDCols[sid] = cols;
  }

  return {
    flat: true,
    ptCount,
    coords: coordsOut,
    ptIds: ptIdsOut,
    records: recordsOut,
    recordCount,
    groupCount,
    groupIds: groupIdsOut,
    groupOffsets: groupOffsetsOut,
    groupBboxes,
    groupTexts,
    // Плоский словарь D-полей (flatVersion: 2).
    flatVersion: 2,
    ptDIdx: ptDIdx.slice(0, ptCount),
    dBlob: dBlob.slice(0, dBlobLen),
    dBlobOffsets: dBlobOffsets.slice(0, dCount + 1),
    dCount,
    streamDCols,
    drills,
    header,
    bbox,
    liteIndices: null,
    liteOffsets: null,
  };
}

/**
 * Строковый парсер .str (фолбэк на основном потоке). Возвращает ту же плоскую
 * структуру, что и parseStrBytes.
 */
export function parseStr(text, swap = false) {
  return parseStrBytes(new TextEncoder().encode(text), swap);
}

/**
 * Возвращает D-поля точки плоского .str-слоя (flatVersion: 2).
 * Декодирует набор из dBlob по ptDIdx и кэширует на слое (_dCache).
 * @param {object} layer плоский .str-слой
 * @param {number} idx   индекс точки в layer.coords
 * @returns {string[]} массив D1..D26 (или общий EMPTY_D)
 */
export function getPointD(layer, idx) {
  if (!layer || !layer.ptDIdx) return EMPTY_D;
  const did = layer.ptDIdx[idx];
  if (!did) return EMPTY_D;
  let cache = layer._dCache;
  if (!cache) { cache = new Map(); layer._dCache = cache; }
  let arr = cache.get(did);
  if (arr) return arr;
  const start = layer.dBlobOffsets[did - 1];
  const end = layer.dBlobOffsets[did];
  arr = dDecoder.decode(layer.dBlob.subarray(start, end)).split('\x1f');
  // Не копим память: при переполнении кэш очищается.
  if (cache.size > 4096) cache.clear();
  cache.set(did, arr);
  return arr;
}

/**
 * Собирает объект точки по индексу для одиночного клика/подсветки/UI.
 * @param {object} layer плоский .str-слой
 * @param {number} idx   индекс точки в layer.coords
 */
export function getStrPoint(layer, idx) {
  const c = layer.coords;
  const id = layer.ptIds[idx];
  const d = getPointD(layer, idx);
  const drill = layer.drills && layer.drills.get(idx);
  return {
    id,
    x: c[idx * 3],
    y: c[idx * 3 + 1],
    z: c[idx * 3 + 2],
    d,
    drill,
    _layerId: layer.id,
    _ptIdx: idx,
  };
}

/**
 * Флаги «в группе есть скважины» для плоского слоя: Uint8Array(groupCount).
 * Строится один раз бинарным поиском по groupOffsets — без сканирования точек.
 */
export function buildGroupDrillFlags(layer) {
  // Кэшируем на слое: флаги не меняются после парсинга.
  if (layer._drillFlags) return layer._drillFlags;
  const gc = layer.groupCount;
  const flags = new Uint8Array(gc);
  if (!layer.drills || !layer.drills.size) { layer._drillFlags = flags; return flags; }
  const off = layer.groupOffsets;
  for (const [pi] of layer.drills) {
    let lo = 0, hi = gc - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (pi < off[mid]) hi = mid - 1;
      else if (pi >= off[mid + 1]) lo = mid + 1;
      else { flags[mid] = 1; break; }
    }
  }
  layer._drillFlags = flags;
  return flags;
}
