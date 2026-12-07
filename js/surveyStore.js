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

/**
 * Экспорт всех записей промера в JSON-строку (для переноса между устройствами).
 * Формат: { version: 1, exportedAt: ISO-дата, records: { [fileName]: { [stringId]: {...} } } }
 */
export function exportSurveyJson() {
  return JSON.stringify({
    version: 1,
    exportedAt: new Date().toISOString(),
    records: collectAllRecords(),
  }, null, 2);
}

/**
 * Импорт записей промера из JSON-строки с объединением (merge) с текущими данными.
 * Совпадающие скважины перезаписываются значениями из файла, остальные сохраняются.
 * @returns {number} количество загруженных скважин
 */
export function importSurveyJson(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('файл не является корректным JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('неверный формат файла: ожидается объект с записями');
  }

  // Новый формат: { version, exportedAt, records }. Старый — плоский объект записей.
  let records;
  if ('records' in parsed) {
    records = parsed.records;
    if (!records || typeof records !== 'object' || Array.isArray(records)) {
      throw new Error('неверный формат файла: поле "records" должно быть объектом');
    }
  } else {
    records = parsed;
  }

  let count = 0;
  for (const fileName of Object.keys(records)) {
    const strings = records[fileName];
    if (!strings || typeof strings !== 'object' || Array.isArray(strings)) continue;

    const current = loadSurvey(fileName);
    for (const sid of Object.keys(strings)) {
      const wells = strings[sid];
      if (!wells || typeof wells !== 'object' || Array.isArray(wells)) continue;

      const target = (current[sid] && typeof current[sid] === 'object') ? current[sid] : (current[sid] = {});
      for (const wk of Object.keys(wells)) {
        const v = wells[wk];
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        target[wk] = { ...(target[wk] || {}), ...v };
        count++;
      }
    }
    saveSurvey(fileName, current);
  }

  return count;
}

/**
 * Экспорт текущего стринга в CSV.
 * @param {object} opts
 *   fileName   — имя исходного .str (без пути)
 *   stringId   — ID стринга (число или 'txt')
 *   blockName  — название блока (D2)
 *   wells      — массив { num, projectDepth, depth, angle }
 */
export function exportSurveyCsv({ fileName, stringId, blockName, wells }) {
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
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}