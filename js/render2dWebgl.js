import { buildGroupDrillFlags } from '../parsers/strParser.js';

// WebGL1-рендер векторного слоя 2D-карты: линии .str/.txt, стволы скважин и точки.
// Рисует на отдельном канвасе ПОД основным 2D-канвасом. Canvas 2D остаётся для
// подписей, подсветки и измерений. Без внешних библиотек.
//
// Координаты в шейдере повторяют toScreen(p) из render2d.js один-в-один:
//   sx = (x - cx) * s + W/2 + ox
//   sy = H/2 - (y - cy) * s + oy
// Чтобы не терять точность float32 на больших координатах, в буферы пишутся
// относительные координаты (p - origin), а origin передаётся через u_delta.

const LINE_VS = `
attribute vec2 a_pos;
attribute vec3 a_color;
uniform vec2 u_delta;
uniform float u_scale;
uniform vec2 u_offset;
uniform vec2 u_res;
varying vec3 v_color;
void main() {
  float sx = (a_pos.x + u_delta.x) * u_scale + u_res.x * 0.5 + u_offset.x;
  float sy = u_res.y * 0.5 - (a_pos.y + u_delta.y) * u_scale + u_offset.y;
  vec2 ndc = vec2((sx / u_res.x) * 2.0 - 1.0, 1.0 - (sy / u_res.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_color = a_color;
}`;

const POINT_VS = `
attribute vec2 a_pos;
attribute vec3 a_color;
attribute float a_size;
uniform vec2 u_delta;
uniform float u_scale;
uniform vec2 u_offset;
uniform vec2 u_res;
varying vec3 v_color;
void main() {
  float sx = (a_pos.x + u_delta.x) * u_scale + u_res.x * 0.5 + u_offset.x;
  float sy = u_res.y * 0.5 - (a_pos.y + u_delta.y) * u_scale + u_offset.y;
  vec2 ndc = vec2((sx / u_res.x) * 2.0 - 1.0, 1.0 - (sy / u_res.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  gl_PointSize = a_size;
  v_color = a_color;
}`;

const LINE_FS = `
precision mediump float;
varying vec3 v_color;
void main() {
  gl_FragColor = vec4(v_color, 1.0);
}`;

const POINT_FS = `
precision mediump float;
varying vec3 v_color;
void main() {
  // Круглая точка: отбрасываем углы квадратного спрайта.
  if (length(gl_PointCoord - vec2(0.5)) > 0.5) discard;
  gl_FragColor = vec4(v_color, 1.0);
}`;

/** Разбирает цвет CSS (#rgb, #rrggbb, rgb(), rgba()) в целые [r,g,b] (0..255). */
function parseColor(c) {
  if (!c) return [0, 0, 0];
  if (c[0] === '#') {
    let hex = c.slice(1);
    if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    const n = parseInt(hex, 16);
    if (!Number.isFinite(n)) return [0, 0, 0];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const m = /rgba?\(([^)]+)\)/.exec(c);
  if (m) {
    const p = m[1].split(',').map(s => parseFloat(s));
    return [Math.round(p[0] || 0), Math.round(p[1] || 0), Math.round(p[2] || 0)];
  }
  return [0, 0, 0];
}

/**
 * Создаёт WebGL1-рендер для 2D-карты.
 * @param {HTMLCanvasElement} canvas отдельный канвас под 2D-слоем
 * @returns {null | {updateBuffers: Function, render: Function}}
 */
export function createRender2dWebgl(canvas, opts = {}) {
  if (!canvas) return null;
  let gl = null;
  try {
    gl = canvas.getContext('webgl', {
      antialias: opts.antialias !== undefined ? !!opts.antialias : true,
      alpha: false,
      preserveDrawingBuffer: false,
    });
  } catch (e) {
    gl = null;
  }
  // WebGL недоступен — остаётся запасной путь на Canvas 2D.
  if (!gl) return null;

  function compile(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function link(vsSrc, fsSrc) {
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  const lineProg = link(LINE_VS, LINE_FS);
  const pointProg = link(POINT_VS, POINT_FS);
  if (!lineProg || !pointProg) return null;

  const lineLoc = {
    pos: gl.getAttribLocation(lineProg, 'a_pos'),
    color: gl.getAttribLocation(lineProg, 'a_color'),
    delta: gl.getUniformLocation(lineProg, 'u_delta'),
    scale: gl.getUniformLocation(lineProg, 'u_scale'),
    offset: gl.getUniformLocation(lineProg, 'u_offset'),
    res: gl.getUniformLocation(lineProg, 'u_res'),
  };
  const pointLoc = {
    pos: gl.getAttribLocation(pointProg, 'a_pos'),
    color: gl.getAttribLocation(pointProg, 'a_color'),
    size: gl.getAttribLocation(pointProg, 'a_size'),
    delta: gl.getUniformLocation(pointProg, 'u_delta'),
    scale: gl.getUniformLocation(pointProg, 'u_scale'),
    offset: gl.getUniformLocation(pointProg, 'u_offset'),
    res: gl.getUniformLocation(pointProg, 'u_res'),
  };

  // Буферы линий и точек.
  let linePosBuf = null, lineColBuf = null, lineCount = 0;
  let pointPosBuf = null, pointColBuf = null, pointSizeBuf = null, pointCount = 0;
  // Опорная точка для относительных координат (первая точка первого видимого слоя).
  let originX = 0, originY = 0;

  /** Загружает данные в новый буфер, освобождая старый. */
  function upload(oldBuf, data) {
    if (oldBuf) gl.deleteBuffer(oldBuf);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return buf;
  }

  /**
   * Пересобирает буферы по текущему составу видимых слоёв.
   * Вызывается только при изменении данных/слоёв/темы/liteMode, не на каждом кадре.
   */
  function updateBuffers(layers, opts = {}) {
    const { getStyle, isStreamHidden, liteMode, dpr = 1 } = opts;
    const linePos = [], lineCol = [];
    const pointPos = [], pointCol = [], pointSize = [];

    // Опорная точка — первая точка первого видимого слоя данных.
    let ox = null, oy = null;
    for (const L of layers) {
      if (!L || !L.visible) continue;
      if (L.kind !== 'str' && L.kind !== 'txt') continue;
      if (L.flat) {
        if (L.ptCount > 0) { ox = L.coords[0]; oy = L.coords[1]; break; }
      } else if (L.pts && L.pts.length) { ox = L.pts[0].x; oy = L.pts[0].y; break; }
    }
    originX = ox == null ? 0 : ox;
    originY = oy == null ? 0 : oy;

    for (const L of layers) {
      if (!L || !L.visible) continue;
      if (L.kind !== 'str' && L.kind !== 'txt') continue;

      // ── Плоский .str ──
      if (L.flat) {
        const coords = L.coords;
        const groupCount = L.groupCount;
        const groupIds = L.groupIds;
        const groupOffsets = L.groupOffsets;
        const drills = L.drills;
        const drillFlags = buildGroupDrillFlags(L);

        // Стволы скважин — отдельным проходом по Map (не сканируем все точки).
        if (drills && drills.size > 0) {
          for (const [pi, drill] of drills) {
            const id = L.ptIds[pi];
            if (isStreamHidden && isStreamHidden({ id }, L)) continue;
            const st = getStyle ? getStyle({ id }) : null;
            if (!st) continue;
            const col = parseColor(st.color);
            const e = drill.end;
            linePos.push(
              coords[pi * 3] - originX, coords[pi * 3 + 1] - originY,
              e.x - originX, e.y - originY,
            );
            lineCol.push(col[0], col[1], col[2], col[0], col[1], col[2]);
          }
        }

        for (let g = 0; g < groupCount; g++) {
          const id = groupIds[g];
          if (isStreamHidden && isStreamHidden({ id }, L)) continue;
          const st = getStyle ? getStyle({ id }) : null;
          if (!st) continue;
          const col = parseColor(st.color);
          const start = groupOffsets[g], end = groupOffsets[g + 1];

          if (st.kind === 'line') {
            const useLite = liteMode && L.liteOffsets && L.liteOffsets[g + 1] > L.liteOffsets[g];
            if (useLite) {
              const li = L.liteIndices, lo = L.liteOffsets;
              for (let k = lo[g] + 1; k < lo[g + 1]; k++) {
                const a = li[k - 1], b = li[k];
                linePos.push(
                  coords[a * 3] - originX, coords[a * 3 + 1] - originY,
                  coords[b * 3] - originX, coords[b * 3 + 1] - originY,
                );
                lineCol.push(col[0], col[1], col[2], col[0], col[1], col[2]);
              }
            } else {
              for (let p = start + 1; p < end; p++) {
                const a = p - 1, b = p;
                linePos.push(
                  coords[a * 3] - originX, coords[a * 3 + 1] - originY,
                  coords[b * 3] - originX, coords[b * 3 + 1] - originY,
                );
                lineCol.push(col[0], col[1], col[2], col[0], col[1], col[2]);
              }
            }
          } else if (st.kind === 'points') {
            const size = (st.size || 1) * 2.0 * dpr;
            const hasDrills = drillFlags[g] === 1;
            for (let p = start; p < end; p++) {
              if (hasDrills && !drills.has(p)) continue;
              pointPos.push(coords[p * 3] - originX, coords[p * 3 + 1] - originY);
              pointCol.push(col[0], col[1], col[2]);
              pointSize.push(size);
            }
          }
        }
        continue;
      }

      // ── .txt (объектный формат) ──
      const pts = L.pts || [];
      const groups = L.groups || [];
      for (const g of groups) {
        if (isStreamHidden && isStreamHidden(g, L)) continue;
        const st = getStyle ? getStyle(g) : null;
        if (!st) continue;
        const col = parseColor(st.color);

        // Стволы скважин — для любой группы (как в Canvas 2D-версии).
        for (const i of g.idx) {
          const p = pts[i];
          if (!p || !p.drill || !p.drill.end) continue;
          const e = p.drill.end;
          linePos.push(
            p.x - originX, p.y - originY,
            e.x - originX, e.y - originY,
          );
          lineCol.push(col[0], col[1], col[2], col[0], col[1], col[2]);
        }

        if (st.kind === 'line') {
          // В lite-режиме используем упрощённую геометрию, если она готова.
          const idx = (liteMode && g.liteIdx) ? g.liteIdx : g.idx;
          for (let k = 1; k < idx.length; k++) {
            const a = pts[idx[k - 1]];
            const b = pts[idx[k]];
            if (!a || !b) continue;
            linePos.push(
              a.x - originX, a.y - originY,
              b.x - originX, b.y - originY,
            );
            lineCol.push(col[0], col[1], col[2], col[0], col[1], col[2]);
          }
        } else if (st.kind === 'points') {
          const isDrillGroup = g.idx.some(i => pts[i] && pts[i].drill);
          // Диаметр точки в пикселях устройства: st.size — радиус в CSS-пикселях.
          const size = (st.size || 1) * 2.0 * dpr;
          for (const i of g.idx) {
            const p = pts[i];
            if (!p) continue;
            if (isDrillGroup && !p.drill) continue;
            pointPos.push(p.x - originX, p.y - originY);
            pointCol.push(col[0], col[1], col[2]);
            pointSize.push(size);
          }
        }
      }
    }

    linePosBuf = upload(linePosBuf, new Float32Array(linePos));
    // Цвета — Uint8Array (0..255): в 3 раза меньше памяти и трафика на GPU.
    lineColBuf = upload(lineColBuf, new Uint8Array(lineCol));
    lineCount = linePos.length / 2;

    pointPosBuf = upload(pointPosBuf, new Float32Array(pointPos));
    pointColBuf = upload(pointColBuf, new Uint8Array(pointCol));
    pointSizeBuf = upload(pointSizeBuf, new Float32Array(pointSize));
    pointCount = pointPos.length / 2;

    // Число вершин — для диагностической панели (perfDiag).
    return { lineVerts: lineCount, pointVerts: pointCount };
  }

  /** Рисует кадр: очистка фона + линии + точки. */
  function render(view, width, height, dpr, bgHex) {
    gl.viewport(0, 0, canvas.width, canvas.height);
    const bg = parseColor(bgHex || '#f4f6f8');
    gl.clearColor(bg[0] / 255, bg[1] / 255, bg[2] / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Смещение опорной точки относительно центра камеры (в float64 на CPU).
    const dx = originX - view.cx;
    const dy = originY - view.cy;

    if (lineCount > 0) {
      gl.useProgram(lineProg);
      gl.uniform2f(lineLoc.delta, dx, dy);
      gl.uniform1f(lineLoc.scale, view.s);
      gl.uniform2f(lineLoc.offset, view.ox, view.oy);
      gl.uniform2f(lineLoc.res, width, height);

      gl.bindBuffer(gl.ARRAY_BUFFER, linePosBuf);
      gl.enableVertexAttribArray(lineLoc.pos);
      gl.vertexAttribPointer(lineLoc.pos, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, lineColBuf);
      gl.enableVertexAttribArray(lineLoc.color);
      gl.vertexAttribPointer(lineLoc.color, 3, gl.UNSIGNED_BYTE, true, 0, 0);

      gl.drawArrays(gl.LINES, 0, lineCount);
    }

    if (pointCount > 0) {
      gl.useProgram(pointProg);
      gl.uniform2f(pointLoc.delta, dx, dy);
      gl.uniform1f(pointLoc.scale, view.s);
      gl.uniform2f(pointLoc.offset, view.ox, view.oy);
      gl.uniform2f(pointLoc.res, width, height);

      gl.bindBuffer(gl.ARRAY_BUFFER, pointPosBuf);
      gl.enableVertexAttribArray(pointLoc.pos);
      gl.vertexAttribPointer(pointLoc.pos, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, pointColBuf);
      gl.enableVertexAttribArray(pointLoc.color);
      gl.vertexAttribPointer(pointLoc.color, 3, gl.UNSIGNED_BYTE, true, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, pointSizeBuf);
      gl.enableVertexAttribArray(pointLoc.size);
      gl.vertexAttribPointer(pointLoc.size, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.POINTS, 0, pointCount);
    }
  }

  return { updateBuffers, render };
}
