// Web Worker: декодирование и парсинг тяжёлых .str/.dtm в фоне.
// Модуль подключается как `new Worker(url, { type: 'module' })`.
import { parseStrBytes, ensureLiteGeometry } from './strParser.js';
import { parseDtmBytes } from './dtmParser.js';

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
    if (kind === 'str') {
      // .str парсим прямо по байтам — без декодирования в строку.
      const result = parseStrBytes(new Uint8Array(buffer), !!swap);
      // Упрощённую геометрию для lite-режима тоже считаем в фоне.
      if (liteMode) ensureLiteGeometry(result);
      // Передаём все ArrayBuffer результата без копирования (Transferable).
      const transfer = [
        result.coords.buffer, result.ptIds.buffer, result.records.buffer,
        result.groupIds.buffer, result.groupOffsets.buffer, result.groupBboxes.buffer,
        // Плоский словарь D-полей (flatVersion: 2).
        result.ptDIdx.buffer, result.dBlob.buffer, result.dBlobOffsets.buffer,
      ];
      if (result.liteIndices) transfer.push(result.liteIndices.buffer);
      if (result.liteOffsets) transfer.push(result.liteOffsets.buffer);
      self.postMessage({ id, ok: true, result }, transfer);
      return;
    }

    if (kind === 'dtm') {
      // .dtm парсим прямо по байтам — без декодирования в строку.
      const result = parseDtmBytes(new Uint8Array(buffer), !!swap);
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
