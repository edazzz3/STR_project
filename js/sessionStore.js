// Автосохранение сессии в IndexedDB: тяжёлые данные слоёв + лёгкое состояние UI.
// Позволяет восстановить загруженные файлы после выгрузки вкладки (HCE600).
// Без внешних библиотек; при недоступности/переполнении IDB — мягкий console.warn.
import { setPerfIdb } from './perfDiag.js';

const DB_NAME = 'str_viewer_session';
const DB_VERSION = 1;
const STORE_LAYERS = 'layerData';
const STORE_SESSION = 'session';
const SESSION_KEY = 'current';
const SAVE_DEBOUNCE_MS = 350;

let dbPromise = null;
// layer.id -> сигнатура записанных данных ('1'/'0' для dtm, '1' для остальных).
const savedSignatures = new Map();
let saveTimer = null;

/** Открывает (и при необходимости создаёт) базу IndexedDB. */
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB недоступна'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_LAYERS)) {
        db.createObjectStore(STORE_LAYERS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SESSION)) {
        db.createObjectStore(STORE_SESSION, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
  return dbPromise;
}

/** Сигнатура данных слоя: dtm меняется при переходе resolved false → true. */
function signatureOf(L) {
  if (L.kind === 'dtm') return L.resolved ? '1' : '0';
  return '1';
}

/** Сериализует тяжёлые данные слоя для записи в layerData. */
async function serializeLayerData(L) {
  if (L.kind === 'str') {
    // Плоский .str: TypedArray и Map сохраняются напрямую (structured clone IDB).
    if (L.flat) {
      return {
        id: L.id, kind: 'str', name: L.name, flat: true,
        ptCount: L.ptCount, coords: L.coords, ptIds: L.ptIds,
        records: L.records, recordCount: L.recordCount,
        groupCount: L.groupCount, groupIds: L.groupIds, groupOffsets: L.groupOffsets,
        groupBboxes: L.groupBboxes, groupTexts: L.groupTexts,
        // Плоский словарь D-полей (flatVersion: 2). _dCache не сохраняем.
        flatVersion: L.flatVersion,
        ptDIdx: L.ptDIdx, dBlob: L.dBlob, dBlobOffsets: L.dBlobOffsets,
        dCount: L.dCount, streamDCols: L.streamDCols,
        drills: L.drills, header: L.header || '', bbox: L.bbox || null,
        liteIndices: L.liteIndices || null, liteOffsets: L.liteOffsets || null,
      };
    }
    return {
      id: L.id, kind: 'str', name: L.name,
      pts: L.pts, groups: L.groups,
      header: L.header || '', records: L.records || [], bbox: L.bbox || null,
    };
  }
  if (L.kind === 'txt') {
    return {
      id: L.id, kind: 'txt', name: L.name,
      pts: L.pts, groups: L.groups, bbox: L.bbox || null,
    };
  }
  if (L.kind === 'dtm') {
    // Кэш _sectionGrid не сохраняем — он перестроится лениво.
    return {
      id: L.id, kind: 'dtm', name: L.name,
      resolved: !!L.resolved, waitingFor: L.waitingFor || '',
      verts: L.verts || null, indices: L.indices || null,
      rawIndices: L.rawIndices || null, triCount: L.triCount || 0,
      boundary: L.boundary || [], strLayerId: L.strLayerId || null,
    };
  }
  if (L.kind === 'pdf') {
    const blob = await new Promise(res => L.canvas.toBlob(res, 'image/png'));
    return {
      id: L.id, kind: 'pdf', name: L.name,
      pageNum: L.pageNum, pageCount: L.pageCount,
      width: L.width, height: L.height, blob,
    };
  }
  return null;
}

/** Восстанавливает canvas PDF из Blob. */
function blobToCanvas(blob, width, height) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = width || img.width;
      canvas.height = height || img.height;
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Не удалось восстановить PDF'));
    };
    img.src = url;
  });
}

/** Планирует сохранение сессии с debounce (350 мс). */
export function scheduleSaveSession(state) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveSession(state).catch(err => console.warn('Не удалось сохранить сессию:', err));
  }, SAVE_DEBOUNCE_MS);
}

/** Записывает лёгкое состояние и новые/изменённые данные слоёв в IDB. */
async function saveSession(state) {
  let db;
  try {
    db = await openDb();
  } catch (err) {
    console.warn('IndexedDB недоступна:', err);
    return;
  }

  const layers = state.layers || [];
  const sessionRec = {
    key: SESSION_KEY,
    activeId: state.activeId,
    hiddenStreams: Array.from(state.hiddenStreams || []),
    labelConfig: state.labelConfig || {},
    layers: layers.map(L => ({
      id: L.id,
      visible: !!L.visible,
      locked: !!L.locked,
      color: L.color,
      opacity: L.opacity,
      affine: L.affine || null,
      userAffine: !!L.userAffine,
    })),
  };

  // Замер IDB: от начала сериализации (serializeLayerData / toBlob) до tx.oncomplete.
  const tIdb0 = performance.now();

  // Только новые/изменённые слои. PDF-сериализация (toBlob) — вне транзакции.
  const toPut = [];
  for (const L of layers) {
    const sig = signatureOf(L);
    if (savedSignatures.get(L.id) === sig) continue;
    const rec = await serializeLayerData(L);
    if (rec) toPut.push({ rec, sig });
  }

  const liveIds = new Set(layers.map(L => L.id));

  try {
    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction([STORE_LAYERS, STORE_SESSION], 'readwrite');
      } catch (err) {
        reject(err);
        return;
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('transaction aborted'));

      const layerStore = tx.objectStore(STORE_LAYERS);
      for (const { rec } of toPut) layerStore.put(rec);

      // Удаляем записи слоёв, которых больше нет в state.layers.
      const cursorReq = layerStore.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        if (!liveIds.has(cursor.key)) cursor.delete();
        cursor.continue();
      };

      tx.objectStore(STORE_SESSION).put(sessionRec);
    });
  } catch (err) {
    // QuotaExceededError и прочие ошибки IDB не должны ломать приложение.
    console.warn('Не удалось сохранить сессию:', err);
    return;
  }

  // Транзакция завершена — фиксируем время записи в диагностической панели.
  setPerfIdb(performance.now() - tIdb0, toPut.length);

  for (const { rec, sig } of toPut) savedSignatures.set(rec.id, sig);
  for (const id of [...savedSignatures.keys()]) {
    if (!liveIds.has(id)) savedSignatures.delete(id);
  }
}

/**
 * Восстанавливает сессию из IDB.
 * @returns {Promise<null|{layers:Array, activeId:any, hiddenStreams:string[], labelConfig:Object}>}
 */
export async function loadSession() {
  let db;
  try {
    db = await openDb();
  } catch (err) {
    console.warn('IndexedDB недоступна:', err);
    return null;
  }

  let sessionRec, dataRecs;
  try {
    [sessionRec, dataRecs] = await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_SESSION, STORE_LAYERS], 'readonly');
      const sReq = tx.objectStore(STORE_SESSION).get(SESSION_KEY);
      const lReq = tx.objectStore(STORE_LAYERS).getAll();
      tx.oncomplete = () => resolve([sReq.result, lReq.result]);
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('Не удалось прочитать сессию:', err);
    return null;
  }

  if (!sessionRec || !Array.isArray(sessionRec.layers) || !sessionRec.layers.length) return null;

  const byId = new Map((dataRecs || []).map(r => [r.id, r]));
  const layers = [];

  for (const meta of sessionRec.layers) {
    const data = byId.get(meta.id);
    if (!data) continue;

    // Старая не-плоская запись .str (без flat:true) или устаревший формат
    // D-полей (flatVersion !== 2) несовместимы — пропускаем.
    if (data.kind === 'str' && (!data.flat || data.flatVersion !== 2)) continue;

    const L = { ...data };
    L.visible = !!meta.visible;
    L.locked = !!meta.locked;
    if (meta.color !== undefined) L.color = meta.color;
    if (meta.opacity !== undefined) L.opacity = meta.opacity;
    L.affine = meta.affine || null;
    L.userAffine = !!meta.userAffine;

    if (L.kind === 'pdf') {
      if (!data.blob) continue;
      try {
        L.canvas = await blobToCanvas(data.blob, data.width, data.height);
      } catch {
        continue;
      }
      delete L.blob;
    }

    layers.push(L);
    // Восстановленные слои не перезаписываем без причины.
    savedSignatures.set(L.id, signatureOf(L));
  }

  if (!layers.length) return null;

  return {
    layers,
    activeId: sessionRec.activeId || null,
    hiddenStreams: Array.isArray(sessionRec.hiddenStreams) ? sessionRec.hiddenStreams : [],
    labelConfig: sessionRec.labelConfig || {},
  };
}
