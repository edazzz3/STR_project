// Парсер Surpac .dtm (триангуляция поверхности).
// Формат:
//   1) первая строка — имя парного .str до первой запятой;
//   2) блок строк со стрингом `1` до `OBJECT, 1,` — внешний контур (координаты `1, Y, X, Z,`);
//   3) секция OBJECT / TRISOLATION — треугольники `triId, v1, v2, v3, n1, n2, n3`,
//      где v1..v3 — 1-based номера записей парного .str (см. records в strParser.js).

/**
 * @param {string} text  содержимое .dtm
 * @param {boolean} swap поменять X/Y (то же преобразование, что и для .str)
 * @returns {{strName: string, boundary: Array<{x,y,z}>, rawIndices: Uint32Array, triCount: number}}
 *   rawIndices — плоский массив 1-based номеров вершин [v1, v2, v3, ...] (по 3 на треугольник).
 */
export function parseDtm(text, swap = false) {
  const lines = text.split(/\r?\n/);
  const strName = (lines[0] || '').split(',')[0].trim();
  const boundary = [];
  // Плоский список 1-based индексов вершин: поля id и n треугольников нигде не используются.
  const raw = [];
  let inObject = false;

  for (let n = 1; n < lines.length; n++) {
    const line = lines[n];
    if (!line || !line.trim()) continue;
    const f = line.split(',').map(s => s.trim());
    const head = (f[0] || '').toUpperCase();

    // Начало секции объектов / триангуляции.
    if (head === 'OBJECT' || head === 'TRISOLATION') { inObject = true; continue; }

    if (!inObject) {
      // Внешний контур: `1, Y, X, Z,` — координаты, не индексы. На этом этапе не рисуется.
      if (f[0] === '1' && f.length >= 4) {
        const a = parseFloat(f[1]), b = parseFloat(f[2]), z = parseFloat(f[3]);
        if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(z)) {
          boundary.push({ x: swap ? a : b, y: swap ? b : a, z });
        }
      }
      continue;
    }

    // Треугольник: triId, v1, v2, v3, n1, n2, n3 — берём только номера вершин.
    if (f.length < 4) continue;
    const id = parseInt(f[0], 10);
    const v1 = parseInt(f[1], 10), v2 = parseInt(f[2], 10), v3 = parseInt(f[3], 10);
    if (!Number.isFinite(id) || !Number.isFinite(v1) || !Number.isFinite(v2) || !Number.isFinite(v3)) continue;
    raw.push(v1, v2, v3);
  }

  return { strName, boundary, rawIndices: new Uint32Array(raw), triCount: raw.length / 3 };
}

/** Декодирует байты: UTF-8, при ошибке — Windows-1251 (как в readText). */
function decodeBytes(sub) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(sub);
  } catch {
    return new TextDecoder('windows-1251').decode(sub);
  }
}

/** Сравнивает ASCII-слово без учёта регистра; после слова должен идти разделитель. */
function matchKeyword(u8, p, len, kw) {
  const n = kw.length;
  if (p + n > len) return false;
  for (let i = 0; i < n; i++) {
    let c = u8[p + i];
    if (c >= 97 && c <= 122) c -= 32; // to upper
    if (c !== kw.charCodeAt(i)) return false;
  }
  if (p + n < len) {
    const d = u8[p + n];
    if (d !== 44 && d !== 32 && d !== 9 && d !== 13 && d !== 10) return false;
  }
  return true;
}

/** Возвращает позицию начала следующей строки (после \r\n / \n / \r). */
function skipLine(u8, p, len) {
  while (p < len && u8[p] !== 13 && u8[p] !== 10) p++;
  if (p < len && u8[p] === 13) p++;
  if (p < len && u8[p] === 10) p++;
  return p;
}

/** Быстрый сканер чисел с плавающей точкой через запятую (без parseInt/подстрок). */
function scanNumbers(u8, p, len, maxCount) {
  const out = [];
  while (p < len && out.length < maxCount) {
    while (p < len && (u8[p] === 32 || u8[p] === 9 || u8[p] === 44)) p++;
    if (p >= len || u8[p] === 13 || u8[p] === 10) break;
    let sign = 1;
    if (u8[p] === 45) { sign = -1; p++; }
    else if (u8[p] === 43) { p++; }
    let intPart = 0;
    let hasDigits = false;
    while (p < len && u8[p] >= 48 && u8[p] <= 57) {
      intPart = intPart * 10 + (u8[p] - 48);
      hasDigits = true;
      p++;
    }
    let frac = 0, fracDiv = 1;
    if (p < len && u8[p] === 46) {
      p++;
      while (p < len && u8[p] >= 48 && u8[p] <= 57) {
        frac = frac * 10 + (u8[p] - 48);
        fracDiv *= 10;
        hasDigits = true;
        p++;
      }
    }
    if (!hasDigits) break;
    out.push(sign * (intPart + frac / fracDiv));
  }
  return out;
}

/** Быстрый сканер целых чисел через запятую (без parseInt/подстрок). */
function scanInts(u8, p, len, maxCount) {
  const out = [];
  while (p < len && out.length < maxCount) {
    while (p < len && (u8[p] === 32 || u8[p] === 9 || u8[p] === 44)) p++;
    if (p >= len || u8[p] === 13 || u8[p] === 10) break;
    let sign = 1;
    if (u8[p] === 45) { sign = -1; p++; }
    else if (u8[p] === 43) { p++; }
    let val = 0;
    let hasDigits = false;
    while (p < len && u8[p] >= 48 && u8[p] <= 57) {
      val = val * 10 + (u8[p] - 48);
      hasDigits = true;
      p++;
    }
    if (!hasDigits) break;
    out.push(sign * val);
  }
  return out;
}

/**
 * Быстрый парсер .dtm прямо по Uint8Array — за один проход, без декодирования
 * всего файла в строку и без split/map. Используется в Web Worker.
 * @param {Uint8Array} u8  содержимое .dtm
 * @param {boolean} swap   поменять X/Y (как в parseDtm)
 * @returns {{strName: string, boundary: Array<{x,y,z}>, rawIndices: Uint32Array, triCount: number}}
 */
export function parseDtmBytes(u8, swap = false) {
  const len = u8.length;
  let pos = 0;

  // Первая строка — имя парного .str до первой запятой.
  let lineEnd = pos;
  while (lineEnd < len && u8[lineEnd] !== 13 && u8[lineEnd] !== 10) lineEnd++;
  const strName = decodeBytes(u8.subarray(0, lineEnd)).split(',')[0].trim();
  pos = skipLine(u8, lineEnd, len);

  const boundary = [];
  let inObject = false;
  // Растущий буфер 1-based индексов вершин (по 3 на треугольник).
  let buf = new Uint32Array(65536);
  let writeLen = 0;

  while (pos < len) {
    let p = pos;
    // Пропускаем пробелы/табы в начале строки.
    while (p < len && (u8[p] === 32 || u8[p] === 9)) p++;
    // Пустая строка.
    if (p >= len || u8[p] === 13 || u8[p] === 10) {
      pos = skipLine(u8, p, len);
      continue;
    }

    // Начало секции объектов / триангуляции.
    if (matchKeyword(u8, p, len, 'OBJECT') || matchKeyword(u8, p, len, 'TRISOLATION')) {
      inObject = true;
      pos = skipLine(u8, p, len);
      continue;
    }

    if (!inObject) {
      // Внешний контур: строка начинается на `1,` — координаты, не индексы.
      if (u8[p] === 49 && p + 1 < len && u8[p + 1] === 44) {
        const nums = scanNumbers(u8, p + 2, len, 3);
        if (nums.length >= 3) {
          const a = nums[0], b = nums[1], z = nums[2];
          boundary.push({ x: swap ? a : b, y: swap ? b : a, z });
        }
      }
      pos = skipLine(u8, p, len);
      continue;
    }

    // Треугольник: triId, v1, v2, v3, n1, n2, n3 — берём только номера вершин.
    const ints = scanInts(u8, p, len, 4);
    if (ints.length >= 4) {
      if (writeLen + 3 > buf.length) {
        const nb = new Uint32Array(buf.length * 2);
        nb.set(buf);
        buf = nb;
      }
      buf[writeLen++] = ints[1];
      buf[writeLen++] = ints[2];
      buf[writeLen++] = ints[3];
    }
    pos = skipLine(u8, p, len);
  }

  return { strName, boundary, rawIndices: buf.slice(0, writeLen), triCount: writeLen / 3 };
}
