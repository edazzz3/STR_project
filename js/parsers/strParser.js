// Парсер .str (Surpac). Логика перенесена из исходного index.html без изменений.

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
 * Лениво строит упрощённую геометрию линий слоя .str для lite-режима.
 * Для каждой группы-линии с числом точек > 4 сохраняет `g.liteIdx` —
 * массив индексов в `layer.pts` (подмножество `g.idx`). Исходные `g.idx`
 * и координаты точек не меняются: расчёты/разрезы/экспорт используют их.
 * Идемпотентна: повторные вызовы не пересчитывают уже готовые группы.
 */
export function ensureLiteGeometry(layer) {
  if (!layer || !layer.groups || !layer.pts) return;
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
function computeDrill(p) {
  const az  = numField(p.d[8]);    // D9
  const dip = numField(p.d[9]);    // D10
  if (az == null || dip == null) return null;

  const d23 = numField(p.d[22]);   // D23
  const d4  = numField(p.d[3]);    // D4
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
    end: { x: p.x + dx, y: p.y + dy, z: p.z + dz },
  };
}

/**
 * Служебная строка осей Surpac: `0, 0.000, ...` (id=0 и 6 нулевых полей).
 * Она не входит в 1-based таблицу записей, используемую .dtm.
 */
function isAxisLine(line) {
  if (!line) return false;
  const f = line.split(',').map(s => s.trim());
  if (f.length < 7) return false;
  if (parseInt(f[0], 10) !== 0) return false;
  for (let i = 1; i < f.length; i++) {
    if (f[i] === '') continue;
    if (parseFloat(f[i]) !== 0) return false;
  }
  return true;
}

/**
 * @param {string} text  содержимое файла
 * @param {boolean} swap поменять X/Y
 * @returns {{pts: Array, groups: Array, header: string, records: Array<number|null>, recordCount: number, bbox: Object|null}}
 *   pts:    {id, x, y, z, d:[D1,...], drill?: {az, dip, depth, actual, end}}
 *   groups: подряд идущие записи с одним номером стринга {id, idx[], text?, center?, bbox?}
 *   records: 1-based таблица записей .str; records[k-1] = индекс в pts | null (разделитель).
 *            Нужна для материализации вершин .dtm. Пустые строки слот не занимают.
 *   bbox:   {minX, maxX, minY, maxY} всего слоя (null — нет точек). Считается один раз
 *           при парсинге и используется 2D-рендером для отсечения по экрану.
 */
export function parseStr(text, swap = false) {
  const pts = [], groups = [], records = [];
  let cur = null;
  const lines = text.split(/\r?\n/);
  const header = lines[0] || '';
  // Строка 0 — заголовок, строка 1 — служебная ось (если есть). Записи начинаются после них.
  const start = isAxisLine(lines[1]) ? 2 : 1;
  for (let n = start; n < lines.length; n++) {
    const raw = lines[n];
    if (!raw || !raw.trim()) continue;               // пустые строки не занимают слот
    const f = raw.split(',').map(s => s.trim());
    const id = parseInt(f[0], 10);
    if (f.length < 4 || isNaN(id)) { records.push(null); continue; }
    if (id === 0) { cur = null; records.push(null); continue; } // 0 = конец стринга / разделитель
    const a = parseFloat(f[1]), b = parseFloat(f[2]), z = parseFloat(f[3]);
    if (isNaN(a) || isNaN(b) || isNaN(z)) { records.push(null); continue; }
    const x = swap ? a : b;                          // в файле: Y, X, Z
    const y = swap ? b : a;
    if (!cur || cur.id !== id) { cur = { id, idx: [] }; groups.push(cur); }
    cur.idx.push(pts.length);
    records.push(pts.length);
    pts.push({ id, x, y, z, d: f.slice(4) });        // d[0]=D1 ... d[25]=D26
  }

  // ── Скважины: считаем стволы по D9/D10/D23/D4 ──
  for (const p of pts) {
    const st = STYLES[p.id];
    if (!st || st.kind !== 'points') continue;
    const drill = computeDrill(p);
    if (drill) p.drill = drill;
  }

  // подпись в центре контура (D-поле) — один раз
  for (const g of groups) {
    const st = STYLES[g.id];
    if (st && st.centerD) {
      const P = g.idx.map(i => pts[i]);
      g.text = P.map(p => p.d[st.centerD - 1]).find(Boolean) || '';
      g.center = centroid(P);
    }
  }

  // ── Bounding box: считается один раз при парсинге (для отсечения по экрану) ──
  // В bbox стринга включаем и концы стволов скважин, чтобы не отсечь их при culling.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const g of groups) {
    let gminX = Infinity, gmaxX = -Infinity, gminY = -Infinity, gmaxY = -Infinity;
    for (const i of g.idx) {
      const p = pts[i];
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
    if (gminX === Infinity) continue;
    g.bbox = { minX: gminX, maxX: gmaxX, minY: gminY, maxY: gmaxY };
    if (gminX < minX) minX = gminX;
    if (gmaxX > maxX) maxX = gmaxX;
    if (gminY < minY) minY = gminY;
    if (gmaxY > maxY) maxY = gmaxY;
  }
  const bbox = minX === Infinity ? null : { minX, maxX, minY, maxY };

  return { pts, groups, header, records, recordCount: records.length, bbox };
}