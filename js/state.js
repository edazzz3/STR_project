// Единое состояние приложения.
// layers — массив слоёв:
//   { id, kind: 'pdf'|'str'|'txt', name, visible, locked,
//     pts, groups,                                 // txt (объектный формат)
//     canvas, width, height, affine, userAffine }  // pdf
//   Плоский .str (flat: true) — без JS-объектов точек:
//     { id, kind:'str', name, visible, locked, flat:true,
//       ptCount, coords: Float64Array(ptCount*3),   // [x0,y0,z0, x1,y1,z1, ...]
//       ptIds: Int32Array(ptCount),                 // ID стринга каждой точки
//       records: Int32Array(recordCount),           // 0-based индекс точки | -1
//       recordCount,
//       groupCount, groupIds: Int32Array(groupCount),
//       groupOffsets: Uint32Array(groupCount+1),    // [start .. end) точек стринга
//       groupBboxes: Float64Array(groupCount*4),    // [minX,maxX,minY,maxY]
//       groupTexts: Array<{gIdx,text,x,y}>,         // подписи centerD
//       flatVersion: 2,                             // формат плоского словаря D-полей
//       ptDIdx: Uint32Array(ptCount),               // 0 — нет D-полей, 1..dCount — индекс словаря
//       dBlob: Uint8Array,                          // склеенные UTF-8 байты наборов через '\x1f'
//       dBlobOffsets: Uint32Array(dCount+1),        // байтовые границы: [did-1 .. did)
//       dCount,                                     // число уникальных наборов D-полей
//       streamDCols: { [streamId]: number[] },      // 1-based номера непустых D-полей стринга
//       drills: Map<number,{az,dip,depth,actual,end}>,
//       header, bbox,
//       liteIndices: Uint32Array|null, liteOffsets: Uint32Array|null }
//   { id, kind: 'dtm', name, visible, locked, resolved, waitingFor,
//     verts: Float64Array|null,      // [x0,y0,z0, x1,y1,z1, ...] — вершины поверхности
//     indices: Uint32Array|null,     // [i1,i2,i3, ...] — 0-based индексы треугольников
//     rawIndices: Uint32Array|null,  // 1-based индексы из .dtm до материализации
//     triCount, boundary, color, opacity }   // dtm
// labelConfig — карта: { [streamId]: { fields: ['d3','d9'], round: false } }
//   приоритет над STYLES[id].labelField; отсутствие ключа → дефолт из STYLES;
//   { fields: [] } → ничего не показывать.
// hiddenStreams — Set строковых ID стрингов, скрытых пользователем.
//   Не действует на заблокированные слои (у них всё видно всегда).
// Цвет и прозрачность поверхностей .dtm задаются индивидуально на каждом слое
// (layer.color, layer.opacity), а не глобально.
export const state = {
  layers: [],
  activeId: null,
  mode3d: false,
  labelConfig: {},
  hiddenStreams: new Set(),
  theme: 'light',
};