// Хранилище промера БВР: localStorage + экспорт в CSV.

const KEY_PREFIX = 'survey::';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней

function keyFor(fileName) {
  return KEY_PREFIX + fileName;
}

/** Загружает данные промера для файла. Чистит устаревшие (>30 дней). */
export function loadSurvey(fileName) {
  try {
    const raw = localStorage.getItem(keyFor(fileName));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    if (parsed.updatedAt && Date.now() - parsed.updatedAt > MAX_AGE_MS) {
      localStorage.removeItem(keyFor(fileName));
      return {};
    }
    return parsed.strings || {};
  } catch {
    return {};
  }
}

/** Сохраняет данные промера для файла. data = { [stringId]: { [wellKey]: {depth, angle} } } */
export function saveSurvey(fileName, data) {
  try {
    localStorage.setItem(keyFor(fileName), JSON.stringify({
      updatedAt: Date.now(),
      strings: data,
    }));
  } catch (err) {
    // localStorage может быть переполнен — молча игнорируем
    console.warn('surveyStore: не удалось сохранить', err);
  }
}

/** Собирает все записи промера из localStorage: { [fileName]: { [stringId]: { [wellKey]: {...} } } }. */
function collectAllRecords() {
  const out = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith(KEY_PREFIX)) continue;
    const fileName = key.slice(KEY_PREFIX.length);
    try {
      const parsed = JSON.parse(localStorage.getItem(key));
      if (parsed && typeof parsed === 'object' && parsed.strings && typeof parsed.strings === 'object') {
        out[fileName] = parsed.strings;
      }
    } catch {
      // битую запись пропускаем — она не должна ломать экспорт
    }
  }
  return out;
}

// ── Перенос факт. данных между устройствами (CSV) ──
// Разделитель CSV и разделитель частей составного ключа скважины.
const CSV_SEP = ';';
const KEY_SEP = '|';

/** Составной ключ скважины в CSV: fileName|stringId|wellKey. */
function makeKey(fileName, stringId, wellKey) {
  return [fileName, stringId, wellKey].join(KEY_SEP);
}

/** Разбирает составной ключ обратно. Возвращает null, если ключ битый. */
function parseKey(key) {
  const parts = String(key == null ? '' : key).split(KEY_SEP);
  if (parts.length < 3) return null;
  const wellKey = parts.pop();
  const stringId = parts.pop();
  const fileName = parts.join(KEY_SEP);
  if (!fileName || !stringId || !wellKey) return null;
  return { fileName, stringId, wellKey };
}

/** Экранирует ячейку CSV: кавычки, разделитель и переводы строк. */
function csvCell(value) {
  const s = value == null ? '' : String(value);
  if (/[";\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/** Разбивает строку CSV на ячейки с учётом двойных кавычек. */
function splitCsvLine(line, sep) {
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else { quoted = false; }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === sep) {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

/** Числовое значение из CSV: запятая → точка. Текст («завал», «не отбур») сохраняется как есть. */
function parseCsvNumber(value) {
  const s = String(value == null ? '' : value).trim();
  if (s === '') return '';
  const normalized = s.replace(',', '.');
  return Number.isFinite(+normalized) ? normalized : s;
}

/** Есть ли в хранилище хотя бы одна запись промера. */
export function hasSurveyRecords() {
  const all = collectAllRecords();
  for (const fileName of Object.keys(all)) {
    const strings = all[fileName];
    for (const sid of Object.keys(strings)) {
      const wells = strings[sid];
      if (wells && typeof wells === 'object' && Object.keys(wells).length) return true;
    }
  }
  return false;
}

/**
 * Экспорт всех записей промера в CSV-строку (для переноса между устройствами).
 * Формат: `key;factDepth;factAngle[;доп. поля]`, где key = fileName|stringId|wellKey.
 * BOM + `;` — чтобы файл корректно открывался в Excel с русской локалью.
 */
export function exportSurveyCsv() {
  const all = collectAllRecords();

  // Доп. поля записей (комментарий и т.п.) — собираем объединение, чтобы не потерять их.
  const extraFields = [];
  const seen = new Set();
  for (const fileName of Object.keys(all)) {
    const strings = all[fileName];
    for (const sid of Object.keys(strings)) {
      const wells = strings[sid] || {};
      for (const wk of Object.keys(wells)) {
        const rec = wells[wk];
        if (!rec || typeof rec !== 'object') continue;
        for (const field of Object.keys(rec)) {
          if (field === 'depth' || field === 'angle' || seen.has(field)) continue;
          seen.add(field);
          extraFields.push(field);
        }
      }
    }
  }

  const lines = [['key', 'factDepth', 'factAngle', ...extraFields].join(CSV_SEP)];

  for (const fileName of Object.keys(all)) {
    const strings = all[fileName];
    for (const sid of Object.keys(strings)) {
      const wells = strings[sid] || {};
      for (const wk of Object.keys(wells)) {
        const rec = wells[wk] || {};
        const row = [
          makeKey(fileName, sid, wk),
          rec.depth ?? '',
          rec.angle ?? '',
          ...extraFields.map(f => rec[f] ?? ''),
        ];
        lines.push(row.map(csvCell).join(CSV_SEP));
      }
    }
  }

  return '\uFEFF' + lines.join('\r\n');
}

/** Нормализует заголовок колонки: BOM, регистр, лишние пробелы. */
function normHeader(value) {
  return String(value == null ? '' : value)
    .replace(/\uFEFF/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Нормализованный номер скважины для сопоставления: «12» и «12.0» — одно и то же. */
function normWellNum(value) {
  const s = String(value == null ? '' : value).trim();
  if (s === '') return '';
  const n = +s.replace(',', '.');
  return Number.isFinite(n) ? String(n) : s;
}

/** Индекс колонки по предикату от нормализованного заголовка (-1, если не найдена). */
function findColumn(headers, test) {
  for (let i = 0; i < headers.length; i++) {
    if (test(headers[i])) return i;
  }
  return -1;
}

/**
 * Импорт записей промера из CSV-строки с объединением (merge) с текущими данными.
 * Совпадающие скважины перезаписываются значениями из файла, остальные сохраняются.
 *
 * Поддерживаются два формата:
 *  1) технический: `key;factDepth;factAngle`, где key = fileName|stringId|wellKey;
 *  2) отчёт промера БВР: строки метаданных `# Файл:` / `# Стринг:` и заголовок
 *     `№ скв,Факт глубина,Проект глубина,Факт угол`.
 *
 * @param {string} csvText
 * @param {{fileName?:string, stringId?:string|number, wells?:Array<{num:any,key:string}>}} [context]
 *        открытый в окне БВР файл/стринг и карта «номер скважины → ключ». Используется,
 *        если в CSV нет `#`-метаданных или они расходятся с открытым слоем.
 * @returns {number} количество загруженных (обновлённых) скважин
 */
export function importSurveyCsv(csvText, context) {
  if (typeof csvText !== 'string') throw new Error('файл пуст или не является CSV');

  const text = csvText.replace(/^\uFEFF/, '');
  const rawLines = text.split(/\r?\n/).filter(line => line.trim() !== '');
  if (!rawLines.length) throw new Error('файл не содержит данных');

  // Отделяем метаданные (`# Файл:`, `# Стринг:`, `# Блок:` …) от табличных строк.
  let metaFileName = '';
  let metaStringId = '';
  const lines = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) {
      const fileMatch = trimmed.match(/^#\s*файл\s*:\s*(.+)$/i);
      if (fileMatch) { metaFileName = fileMatch[1].trim(); continue; }
      const stringMatch = trimmed.match(/^#\s*стринг\s*:\s*(.+)$/i);
      if (stringMatch) { metaStringId = stringMatch[1].trim(); continue; }
      continue; // прочие метаданные для импорта не нужны
    }
    lines.push(line);
  }
  if (!lines.length) throw new Error('файл не содержит данных');

  // Разделитель определяем по первой табличной строке (заголовку), а не по `#`-метаданным.
  const sep = lines[0].includes(CSV_SEP) ? CSV_SEP : ',';

  const rawHeaders = splitCsvLine(lines[0], sep)
    .map(c => String(c == null ? '' : c).replace(/\uFEFF/g, '').trim());
  const headers = rawHeaders.map(normHeader);
  const isTechnical = headers[0] === 'key';

  // Контекст открытого окна БВР.
  const ctxFileName = context && context.fileName ? String(context.fileName) : '';
  const ctxStringId = (context && context.stringId != null && context.stringId !== '')
    ? String(context.stringId)
    : '';
  const ctxWells = new Map(); // нормализованный номер скважины → ключ в хранилище
  if (context && Array.isArray(context.wells)) {
    for (const w of context.wells) {
      if (!w) continue;
      const nk = normWellNum(w.num);
      if (nk && w.key) ctxWells.set(nk, w.key);
    }
  }

  // Кэш загруженных данных по файлам — чтобы не читать localStorage на каждую строку.
  const cache = new Map();
  let count = 0;

  /** Возвращает (и кэширует) данные промера файла. */
  function dataFor(fileName) {
    let d = cache.get(fileName);
    if (!d) {
      d = loadSurvey(fileName);
      cache.set(fileName, d);
    }
    return d;
  }

  /** Записывает запись скважины в хранилище (merge с уже сохранённым). */
  function put(fileName, stringId, wellKey, rec) {
    const d = dataFor(fileName);
    const target = (d[stringId] && typeof d[stringId] === 'object')
      ? d[stringId]
      : (d[stringId] = {});
    target[wellKey] = { ...(target[wellKey] || {}), ...rec };
    count++;
  }

  if (isTechnical) {
    const idxKey = headers.indexOf('key');
    const idxDepth = headers.indexOf('factdepth');
    const idxAngle = headers.indexOf('factangle');
    if (idxKey < 0) throw new Error('в файле нет колонки key');

    for (let i = 1; i < lines.length; i++) {
      const cells = splitCsvLine(lines[i], sep);
      const parsed = parseKey(cells[idxKey]);
      if (!parsed) continue; // битую строку пропускаем — она не должна ломать импорт

      const rec = {};
      if (idxDepth >= 0) rec.depth = parseCsvNumber(cells[idxDepth]);
      if (idxAngle >= 0) rec.angle = parseCsvNumber(cells[idxAngle]);
      // Остальные колонки (комментарий и т.п.) переносим как есть.
      for (let c = 0; c < headers.length; c++) {
        const norm = headers[c];
        if (!norm || norm === 'key' || norm === 'factdepth' || norm === 'factangle') continue;
        rec[rawHeaders[c] || norm] = cells[c] == null ? '' : cells[c];
      }
      put(parsed.fileName, parsed.stringId, parsed.wellKey, rec);
    }
  } else {
    // Формат отчёта промера БВР: колонки ищем по заголовку без учёта регистра/пробелов.
    const idxNum = findColumn(headers, h => h.includes('скв') || h === '№' || h.includes('номер'));
    const idxDepth = findColumn(headers, h => h.includes('факт') && h.includes('глубин'));
    const idxAngle = findColumn(headers, h => h.includes('факт') && h.includes('угол'));
    if (idxNum < 0 || (idxDepth < 0 && idxAngle < 0)) {
      throw new Error('не удалось распознать колонки промера БВР');
    }

    for (let i = 1; i < lines.length; i++) {
      const cells = splitCsvLine(lines[i], sep);
      const numRaw = String(cells[idxNum] ?? '').trim();
      const depthRaw = idxDepth >= 0 ? String(cells[idxDepth] ?? '').trim() : '';
      const angleRaw = idxAngle >= 0 ? String(cells[idxAngle] ?? '').trim() : '';
      // Строку без факт. данных пропускаем.
      if (depthRaw === '' && angleRaw === '') continue;

      // Ключ скважины собирается так же, как в survey.js: `n<номер>` (D3).
      const ctxKey = numRaw !== '' ? ctxWells.get(normWellNum(numRaw)) : undefined;
      let fileName;
      let stringId;
      let wellKey;
      if (ctxKey) {
        // Скважина есть в открытом стринге — пишем туда, даже если метаданные CSV расходятся.
        fileName = ctxFileName;
        stringId = ctxStringId;
        wellKey = ctxKey;
      } else {
        fileName = metaFileName || ctxFileName;
        stringId = metaStringId || ctxStringId;
        wellKey = numRaw !== '' ? `n${numRaw}` : '';
      }
      if (!fileName || !stringId || !wellKey) continue;

      const rec = {};
      // Число — с заменой `,` на `.`; текст («завал», «не отбур») сохраняется как есть.
      if (depthRaw !== '') rec.depth = parseCsvNumber(depthRaw);
      if (angleRaw !== '') rec.angle = parseCsvNumber(angleRaw);
      put(fileName, stringId, wellKey, rec);
    }
  }

  for (const [fileName, d] of cache) saveSurvey(fileName, d);

  return count;
}

/**
 * Экспорт текущего стринга в CSV (таблица промера одного стринга).
 * @param {object} opts
 *   fileName   — имя исходного .str (без пути)
 *   stringId   — ID стринга (число или 'txt')
 *   blockName  — название блока (D2)
 *   wells      — массив { num, projectDepth, depth, angle }
 */
export function exportStringCsv({ fileName, stringId, blockName, wells }) {
  const lines = [];
  lines.push('# Промер БВР');
  lines.push(`# Файл: ${fileName}`);
  lines.push(`# Стринг: ${stringId}`);
  lines.push(`# Блок: ${blockName || '—'}`);
  lines.push('№ скв,Факт глубина,Проект глубина,Факт угол');
  for (const w of wells) {
    lines.push([
      w.num ?? '',
      w.depth ?? '',
      w.projectDepth ?? '',
      w.angle ?? '',
    ].join(','));
  }
  // UTF-8 с BOM — чтобы Excel/телефоны корректно открыли кириллицу
  const csv = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });

  const baseName = fileName.replace(/\.[^.]+$/, '');
  const outName = `${baseName}_промер_стринг-${stringId}.csv`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = outName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Освобождаем URL с задержкой — иначе на Android/iOS скачивание не успевает начаться.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}