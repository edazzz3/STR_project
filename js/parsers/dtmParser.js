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
