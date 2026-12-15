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
    // Замеры этапов для диагностической панели (perfDiag).
    const tDecode0 = performance.now();
    const text = decodeBuffer(buffer);
    const tDecode = performance.now() - tDecode0;

    if (kind === 'str') {
      const tParse0 = performance.now();
      const result = parseStr(text, !!swap);
      const tParse = performance.now() - tParse0;
      // Упрощённую геометрию для lite-режима тоже считаем в фоне.
      let tLite = 0;
      if (liteMode) {
        const tLite0 = performance.now();
        ensureLiteGeometry(result);
        tLite = performance.now() - tLite0;
      }
      self.postMessage({ id, ok: true, result, timing: { tDecode, tParse, tLite } });
      return;
    }

    if (kind === 'dtm') {
      const tParse0 = performance.now();
      const result = parseDtm(text, !!swap);
      const tParse = performance.now() - tParse0;
      const timing = { tDecode, tParse, tLite: 0 };
      // rawIndices передаём без копирования (Transferable).
      if (result.rawIndices && result.rawIndices.buffer) {
        self.postMessage({ id, ok: true, result, timing }, [result.rawIndices.buffer]);
      } else {
        self.postMessage({ id, ok: true, result, timing });
      }
      return;
    }

    throw new Error('Неизвестный тип файла: ' + kind);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
