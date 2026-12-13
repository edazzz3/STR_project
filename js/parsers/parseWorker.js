// Web Worker: декодирование и парсинг тяжёлых .str/.dtm в фоне.
// Модуль подключается как `new Worker(url, { type: 'module' })`.
import { parseStr, ensureLiteGeometry } from './strParser.js';
import { parseDtm } from './dtmParser.js';

/** Декодирование буфера: UTF-8, при ошибке — Windows-1251 (как в readText). */
function decodeBuffer(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1251').decode(buf);
  }
}

self.onmessage = ({ data }) => {
  const { id, kind, buffer, swap, liteMode } = data || {};
  try {
    const text = decodeBuffer(buffer);

    if (kind === 'str') {
      const result = parseStr(text, !!swap);
      // Упрощённую геометрию для lite-режима тоже считаем в фоне.
      if (liteMode) ensureLiteGeometry(result);
      self.postMessage({ id, ok: true, result });
      return;
    }

    if (kind === 'dtm') {
      const result = parseDtm(text, !!swap);
      // rawIndices передаём без копирования (Transferable).
      if (result.rawIndices && result.rawIndices.buffer) {
        self.postMessage({ id, ok: true, result }, [result.rawIndices.buffer]);
      } else {
        self.postMessage({ id, ok: true, result });
      }
      return;
    }

    throw new Error('Неизвестный тип файла: ' + kind);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
