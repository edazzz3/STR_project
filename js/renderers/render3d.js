// 3D-режим на Three.js.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { STYLES, DEFAULT_STYLE, ensureLiteGeometry, buildGroupDrillFlags } from '../parsers/strParser.js';
import { createPivot } from './pivot.js';

const MS_COLOR = 0xff8800;
const PICK_RADIUS_PX = 20;
const TAP_MAX_MOVE_PX = 6;
const TAP_MAX_MS = 400;

const TXT_POINTS_STYLE = { kind: 'points', color: '#d02020', size: 3 };
const TXT_LINE_STYLE = { kind: 'line', color: '#d02020', width: 2 };
const TXT_VB_STYLE = { kind: 'line', color: '#000000', width: 2 };
const TXT_NB_STYLE = { kind: 'line', color: '#000000', width: 1 };
const TXT_OTM_STYLE = { kind: 'points', color: '#808080', size: 1 };

/** Адаптирует цвет под тёмную тему: тёмные цвета → светлые. */
function adaptColor(c, theme) {
  if (theme !== 'dark') return c;
  if (!c) return c;
  const hex = c.startsWith('#') ? c : '#' + c;
  if (hex.length === 7) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (lum < 0.35) return '#e2e8f0';
  }
  return c;
}

function styleFor(g, theme) {
  let st;
  if (STYLES[g.id]) {
    st = STYLES[g.id];
  } else {
    // Всё, что не в STYLES (zav, txt, произвольные описания) — как TXT
    st = g.kind === 'line' ? TXT_LINE_STYLE : TXT_POINTS_STYLE;
  }
  // Одиночная vb/nb точка: группа points, но стиль от стринга «line».
  if (g.kind === 'points' && st.kind === 'line') {
    st = { kind: 'points', color: st.color, size: 1 + (st.width || 1) };
}
  if (theme === 'dark' && st.color) {
    return { ...st, color: adaptColor(st.color, theme) };
  }
  return st;
}

function makeCircleTexture() {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.beginPath();
  g.arc(s / 2, s / 2, s / 2 - 2, 0, Math.PI * 2);
  g.fill();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createRender3d({ canvas, onInfo, getTheme, getHiddenStreams, getLiteMode }) {
  const liteNow = () => (getLiteMode ? getLiteMode() : false);
  // Сглаживание (MSAA) включено всегда: без него линии .str рассыпаются
  // на «лесенки» (эффект 144p). В lite-режиме нагрузка и так мала — .dtm скрыты.
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  // Ограничиваем DPR: на retina-экранах полный DPR (2–3) даёт 4–9× пикселей
  // и роняет FPS. 1.5 — компромисс между качеством картинки и скоростью.
  const BASE_DPR = 1.5;
  // В lite-режиме базовый DPR = 1.0 — заметно меньше пикселей на слабых GPU.
  const basePixelRatio = () => (liteNow() ? 1.0 : Math.min(window.devicePixelRatio || 1, BASE_DPR));
  renderer.setPixelRatio(basePixelRatio());
  // Тени в этом вьюере не используются — отключаем расчёт (экономия GPU).
  renderer.shadowMap.enabled = false;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf4f6f8);

  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1e6);
  camera.position.set(0, 100, 100);

  scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  const sun = new THREE.DirectionalLight(0xffffff, 0.6);
  sun.position.set(1, 2, 1);
  scene.add(sun);
  // HemisphereLight нужен для MeshLambertMaterial (.dtm), иначе меш будет чёрным.
  const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 0.6);
  hemi.position.set(0, 1, 0);
  scene.add(hemi);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.zoomToCursor = false;
  controls.rotateSpeed = 0.5;
  controls.zoomSpeed = 0.8;
  controls.panSpeed = 0.6;

  // Адаптивная скорость зума: у мыши deltaY большое (100+),
  // у тачпада — маленькое (1–10). OrbitControls умножает zoomSpeed
  // на deltaY, поэтому для тачпада поднимаем коэффициент.
  canvas.addEventListener('wheel', e => {
    const mag = Math.abs(e.deltaY);
    controls.zoomSpeed = mag >= 50 ? 0.8 : 15.0;
  }, { capture: true });

  const content = new THREE.Group();
  scene.add(content);
  const measureGroup = new THREE.Group();
  scene.add(measureGroup);
  let active = false;
  const circleTex = makeCircleTexture();

  // ---------- Рендер по требованию ----------
  // Сцена перерисовывается только когда что-то реально изменилось (камера,
  // слои, размер), а не каждый кадр — в простое GPU полностью простаивает.
  let renderScheduled = false;   // кадр уже запланирован в текущем тике
  let interacting = false;       // активный жест: вращение / зум / панорама
  let dampingRunning = false;    // камера ещё «затухает» после жеста (damping)

  /** Планирует один кадр; повторные вызовы в том же тике игнорируются. */
  function requestRender() {
    if (!active || renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(renderFrame);
  }

  function renderFrame() {
    renderScheduled = false;
    if (!active) return;
    // update() возвращает true, если камера действительно сдвинулась (damping).
    const moved = controls.update();
    renderer.render(scene, camera);
    // Пока инерция не затухла — продолжаем кадры, затем останавливаем цикл.
    if (dampingRunning && !interacting) {
      if (moved) requestRender();
      else dampingRunning = false;
    }
  }

  // Любое изменение камеры (в т.ч. из OrbitControls/pivot) → один кадр.
  controls.addEventListener('change', requestRender);

  // Меши поверхностей .dtm. В lite-режиме они полностью скрыты (visible=false)
  // на всё время действия режима, а не только на время жеста.
  const dtmMeshes = [];

  /** Показывает/скрывает все меши поверхностей .dtm. */
  function setDtmMeshesVisible(v) {
    for (const m of dtmMeshes) m.visible = v;
  }

  /**
   * Начало жеста. В lite-режиме DPR стабилен (1.0) и .dtm уже скрыты —
   * ничего не меняем, чтобы не было «прыжка» качества и мерцания.
   */
  function beginInteraction() {
    interacting = true;
    dampingRunning = true;
    if (liteNow()) {
      // Стабильный DPR 1.0 и в покое, и при вращении.
      renderer.setPixelRatio(1.0);
    } else {
      // На время жеста снижаем DPR до 1 — отклик важнее качества.
      renderer.setPixelRatio(1);
    }
  }

  /**
   * Конец жеста: возвращаем штатный DPR и один финальный кадр.
   * Видимость .dtm здесь НЕ трогаем: в lite-режиме они остаются скрытыми,
   * вне lite — были видимыми всё время.
   */
  function endInteraction() {
    interacting = false;
    renderer.setPixelRatio(basePixelRatio());
    requestRender();
  }

  controls.addEventListener('start', beginInteraction);
  controls.addEventListener('end', endInteraction);

  // Материалы поверхностей .dtm по id слоя — для мгновенного изменения
  // цвета и прозрачности без пересборки геометрии и сброса камеры.
  const dtmMats = new Map();

  /** Цвет из CSS-переменной (для совместимости с темами). */
  function cssVar(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  }

  /** Нормализует прозрачность слоя .dtm в диапазон 0..1. */
  function dtmOpacityOf(L) {
    const v = L && L.opacity != null ? +L.opacity : 0.6;
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.6;
  }

  /** Цвет поверхности слоя .dtm с учётом темы. */
  function dtmColorOf(L, theme) {
    const base = (L && L.color) || cssVar('--accent-1', '#2563eb');
    return adaptColor(base, theme);
  }

  /** Меш поверхности .dtm (без рёбер). */
  function buildDtmMesh(L, cx, cy, cz, theme) {
    // В lite-режиме («Режим контроллера») поверхность .dtm не строим вовсе:
    // BufferGeometry на десятки тысяч треугольников съедает десятки МБ ОЗУ
    // и секунды на сборку. При выключении lite-режима app.js пересоберёт сцену.
    if (liteNow()) return;
    if (!L.resolved || !L.verts || !L.indices || !L.triCount) return;

    // Индексированная геометрия: вершины не дублируются по треугольникам.
    // Координаты: X = восток, Y = вверх (это Z съёмки), Z = -север.
    const verts = L.verts;
    const pos = new Float32Array(verts.length);
    for (let i = 0; i < verts.length; i += 3) {
      pos[i] = verts[i] - cx;
      pos[i + 1] = verts[i + 2] - cz;
      pos[i + 2] = -(verts[i + 1] - cy);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setIndex(new THREE.BufferAttribute(L.indices, 1));
    // computeVertexNormals() не нужен: flatShading считает нормали граней в шейдере.

    // Лёгкий материал: Lambert вместо Standard (нет PBR-расчётов roughness/metalness).
    const mat = new THREE.MeshLambertMaterial({
      color: dtmColorOf(L, theme),
      side: THREE.DoubleSide,
      transparent: true,
      opacity: dtmOpacityOf(L),
      flatShading: true,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geom, mat);
    // В lite-режиме поверхность .dtm не показываем вовсе.
    mesh.visible = !liteNow();
    content.add(mesh);
    dtmMeshes.push(mesh);
    dtmMats.set(L.id, mat);
  }

  const themeNow = () => (getTheme ? getTheme() : 'light');
  const hiddenNow = () => (getHiddenStreams ? getHiddenStreams() : null);

  function isStreamHidden(g, L) {
    if (L.locked) return false;
    const hidden = hiddenNow();
    if (!hidden || !hidden.size) return false;
    return hidden.has(String(g.id));
  }

  // Материалы fat-lines (кэш по цвету+толщине)
  const lineMaterials = new Map();
  function getLineMaterial(color, width) {
    const key = color + '|' + width;
    let mat = lineMaterials.get(key);
    if (!mat) {
      mat = new LineMaterial({
        color,
        linewidth: width,
        worldUnits: false,
        resolution: new THREE.Vector2(innerWidth, innerHeight),
      });
      lineMaterials.set(key, mat);
    }
    return mat;
  }

  function createFatLine(points3, color, width) {
    const positions = [];
    for (const p of points3) positions.push(p.x, p.y, p.z);
    const geom = new LineGeometry();
    geom.setPositions(positions);
    const line = new Line2(geom, getLineMaterial(color, width));
    line.computeLineDistances();
    return line;
  }

  /**
   * Собирает геометрию одного слоя .str/.txt в минимальное число объектов:
   *  - все линии стрингов и стволы скважин → ОДИН THREE.LineSegments (vertexColors);
   *  - точки → по одному THREE.Points на каждый размер (vertexColors);
   *  - устья скважин → ОДИН THREE.InstancedMesh.
   * Это сокращает число draw calls с сотен/тысяч до 2–4 на слой.
   */
  /** Создаёт Three.js-объекты из собранных плоских массивов геометрии слоя. */
  function finalizeLayerGeometry(linePos, lineCol, pointBuckets, collarPos, collarCol, collarRadius) {
    // --- Один LineSegments на весь слой ---
    if (linePos.length) {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
      geom.setAttribute('color', new THREE.Float32BufferAttribute(lineCol, 3));
      content.add(new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ vertexColors: true })));
    }

    // --- Точки: один объект на каждый размер точки ---
    for (const [size, bucket] of pointBuckets) {
      if (!bucket.pos.length) continue;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(bucket.pos, 3));
      geom.setAttribute('color', new THREE.Float32BufferAttribute(bucket.col, 3));
      content.add(new THREE.Points(geom, new THREE.PointsMaterial({
        size, sizeAttenuation: false, map: circleTex,
        transparent: true, alphaTest: 0.5, vertexColors: true,
      })));
    }

    // --- Устья скважин: один InstancedMesh на слой ---
    if (collarPos.length) {
      const geom = new THREE.SphereGeometry(collarRadius, 8, 6);
      const mat = new THREE.MeshBasicMaterial({ color: 0xffffff });
      const mesh = new THREE.InstancedMesh(geom, mat, collarPos.length);
      const m = new THREE.Matrix4();
      for (let i = 0; i < collarPos.length; i++) {
        m.makeTranslation(collarPos[i].x, collarPos[i].y, collarPos[i].z);
        mesh.setMatrixAt(i, m);
        mesh.setColorAt(i, collarCol[i]);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      // Инстансы разбросаны по всей сцене — общий bbox не считаем.
      mesh.frustumCulled = false;
      content.add(mesh);

      // Невидимый прокси-объект для пика (точка вращения / измерение):
      // InstancedMesh не участвует в ручном переборе точек, а Points — участвует.
      // visible=false → draw call не создаётся, но traverse() его видит.
      const pickGeom = new THREE.BufferGeometry();
      const pickPos = [];
      for (const q of collarPos) pickPos.push(q.x, q.y, q.z);
      pickGeom.setAttribute('position', new THREE.Float32BufferAttribute(pickPos, 3));
      const pickProxy = new THREE.Points(pickGeom, new THREE.PointsMaterial({ size: 1 }));
      pickProxy.visible = false;
      content.add(pickProxy);
    }
  }

  /** Геометрия плоского .str-слоя (без JS-объектов точек). */
  function buildFlatLayerGeometry(L, theme, collarRadius, cx, cy, cz) {
    const coords = L.coords;
    const groupCount = L.groupCount;
    const groupIds = L.groupIds;
    const groupOffsets = L.groupOffsets;
    const drills = L.drills;
    const drillFlags = buildGroupDrillFlags(L);
    const lite = liteNow();

    const linePos = [];
    const lineCol = [];
    const pointBuckets = new Map();
    const collarPos = [];
    const collarCol = [];

    // Стволы скважин — отдельным проходом по Map (не сканируем все точки).
    if (drills && drills.size > 0) {
      for (const [pi, drill] of drills) {
        const id = L.ptIds[pi];
        if (isStreamHidden({ id }, L)) continue;
        const st = styleFor({ id }, theme);
        const col = new THREE.Color(st.color || '#888888');
        const ax = coords[pi * 3] - cx, ay = coords[pi * 3 + 2] - cz, az = -(coords[pi * 3 + 1] - cy);
        const e = drill.end;
        const bx = e.x - cx, by = e.z - cz, bz = -(e.y - cy);
        linePos.push(ax, ay, az, bx, by, bz);
        lineCol.push(col.r, col.g, col.b, col.r, col.g, col.b);
      }
    }

    for (let g = 0; g < groupCount; g++) {
      const id = groupIds[g];
      if (isStreamHidden({ id }, L)) continue;
      const st = styleFor({ id }, theme);
      const col = new THREE.Color(st.color || '#888888');
      const start = groupOffsets[g], end = groupOffsets[g + 1];

      if (st.kind === 'points') {
        const size = Math.max(3, (st.size || 3) * 2);
        let bucket = pointBuckets.get(size);
        if (!bucket) { bucket = { pos: [], col: [] }; pointBuckets.set(size, bucket); }
        const hasDrills = drillFlags[g] === 1;
        for (let p = start; p < end; p++) {
          if (hasDrills && !drills.has(p)) continue;
          const qx = coords[p * 3] - cx, qy = coords[p * 3 + 2] - cz, qz = -(coords[p * 3 + 1] - cy);
          // Устье скважины рисуем инстансом сферы, остальные точки — общим Points.
          if (drills && drills.has(p)) { collarPos.push({ x: qx, y: qy, z: qz }); collarCol.push(col); continue; }
          bucket.pos.push(qx, qy, qz);
          bucket.col.push(col.r, col.g, col.b);
        }
      } else {
        // Полилиния: lite-индексы или исходный диапазон точек.
        const useLite = lite && L.liteOffsets && L.liteOffsets[g + 1] > L.liteOffsets[g];
        if (useLite) {
          const li = L.liteIndices, lo = L.liteOffsets;
          for (let k = lo[g] + 1; k < lo[g + 1]; k++) {
            const a = li[k - 1], b = li[k];
            const ax = coords[a * 3] - cx, ay = coords[a * 3 + 2] - cz, az = -(coords[a * 3 + 1] - cy);
            const bx = coords[b * 3] - cx, by = coords[b * 3 + 2] - cz, bz = -(coords[b * 3 + 1] - cy);
            linePos.push(ax, ay, az, bx, by, bz);
            lineCol.push(col.r, col.g, col.b, col.r, col.g, col.b);
          }
        } else {
          for (let p = start + 1; p < end; p++) {
            const a = p - 1, b = p;
            const ax = coords[a * 3] - cx, ay = coords[a * 3 + 2] - cz, az = -(coords[a * 3 + 1] - cy);
            const bx = coords[b * 3] - cx, by = coords[b * 3 + 2] - cz, bz = -(coords[b * 3 + 1] - cy);
            linePos.push(ax, ay, az, bx, by, bz);
            lineCol.push(col.r, col.g, col.b, col.r, col.g, col.b);
          }
        }
      }
    }

    finalizeLayerGeometry(linePos, lineCol, pointBuckets, collarPos, collarCol, collarRadius);
  }

  function buildLayerGeometry(L, v, theme, collarRadius, cx, cy, cz) {
    if (L.flat) { buildFlatLayerGeometry(L, theme, collarRadius, cx, cy, cz); return; }
    const { pts, groups } = L;
    const linePos = [];   // x,y,z — по 2 вершины на каждый отрезок
    const lineCol = [];   // r,g,b на каждую вершину
    const pointBuckets = new Map(); // размер точки → { pos, col }
    const collarPos = []; // позиции устьев скважин
    const collarCol = []; // цвета устьев скважин

    for (const g of groups) {
      if (isStreamHidden(g, L)) continue;

      const st = styleFor(g, theme);
      const col = new THREE.Color(st.color || '#888888');

      const isDrillGroup = g.idx.some(i => pts[i] && pts[i].drill);
      let drawIdx;
      if (st.kind === 'points' && isDrillGroup) {
        drawIdx = g.idx.filter(i => pts[i] && pts[i].drill);
      } else if (st.kind === 'line' && liteNow() && g.liteIdx) {
        // lite-режим: упрощённая полилиния только для отображения (исходные точки не трогаем).
        drawIdx = g.liteIdx;
      } else {
        drawIdx = g.idx;
      }
      if (!drawIdx.length) continue;

      if (st.kind === 'points') {
        const size = Math.max(3, (st.size || 3) * 2);
        let bucket = pointBuckets.get(size);
        if (!bucket) { bucket = { pos: [], col: [] }; pointBuckets.set(size, bucket); }
        for (const i of drawIdx) {
          const p = pts[i];
          if (!p) continue;
          const q = v(p);
          // Устье скважины рисуем инстансом сферы, остальные точки — общим Points.
          if (p.drill) { collarPos.push(q); collarCol.push(col); continue; }
          bucket.pos.push(q.x, q.y, q.z);
          bucket.col.push(col.r, col.g, col.b);
        }
      } else {
        // Полилиния: каждый отрезок между соседними точками — 2 вершины.
        for (let k = 0; k + 1 < drawIdx.length; k++) {
          const a = pts[drawIdx[k]], b = pts[drawIdx[k + 1]];
          if (!a || !b) continue;
          const qa = v(a), qb = v(b);
          linePos.push(qa.x, qa.y, qa.z, qb.x, qb.y, qb.z);
          lineCol.push(col.r, col.g, col.b, col.r, col.g, col.b);
        }
      }

      // Стволы скважин (проект/факт) — в тот же LineSegments слоя.
      for (const i of g.idx) {
        const p = pts[i];
        if (!p || !p.drill || !p.drill.end) continue;
        const qa = v(p), qb = v(p.drill.end);
        linePos.push(qa.x, qa.y, qa.z, qb.x, qb.y, qb.z);
        lineCol.push(col.r, col.g, col.b, col.r, col.g, col.b);
      }
    }

    finalizeLayerGeometry(linePos, lineCol, pointBuckets, collarPos, collarCol, collarRadius);
  }

  const pivot = createPivot({
    canvas, camera, controls, content,
    getPlaneY: () => 0,
  });

  let panning = false, lastX = 0, lastY = 0;
  canvas.addEventListener('pointerdown', e => {
    if (e.button === 1) {
      panning = true; lastX = e.clientX; lastY = e.clientY; e.preventDefault();
      // Панорамирование средней кнопкой — тоже «жест»: снижаем DPR на время движения.
      beginInteraction();
    }
  });
  canvas.addEventListener('pointermove', e => {
    if (!panning) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
    const scale = camera.position.distanceTo(controls.target) * 0.0015;
    const offset = right.multiplyScalar(-dx * scale).add(up.multiplyScalar(dy * scale));
    camera.position.add(offset);
    controls.target.add(offset);
    controls.update();
  });
  const endPan = e => {
    if (!panning) return;
    // pointerleave приходит с button = -1 — завершаем жест и в этом случае.
    if (e.type !== 'pointerleave' && e.button !== 1) return;
    panning = false;
    endInteraction();
  };
  canvas.addEventListener('pointerup', endPan);
  canvas.addEventListener('pointerleave', endPan);
  canvas.addEventListener('contextmenu', e => e.preventDefault());

  let measureActive = false;
  let measureP1 = null;
  let measureP2 = null;
  let md = { x: 0, y: 0, t: 0, moved: 0, active: false, id: null };

  canvas.addEventListener('pointerdown', e => {
    if (!measureActive || e.button !== 0) return;
    md.x = e.clientX; md.y = e.clientY;
    md.t = Date.now(); md.moved = 0;
    md.active = true; md.id = e.pointerId;
  });

  canvas.addEventListener('pointermove', e => {
    if (!md.active || e.pointerId !== md.id) return;
    md.moved += Math.abs(e.clientX - md.x) + Math.abs(e.clientY - md.y);
    md.x = e.clientX; md.y = e.clientY;
  });

  canvas.addEventListener('pointerup', e => {
    if (!md.active || e.pointerId !== md.id) return;
    const dt = Date.now() - md.t;
    const isTap = md.moved < TAP_MAX_MOVE_PX && dt < TAP_MAX_MS;
    md.active = false; md.id = null;
    if (isTap) handleMeasureTap(e.clientX, e.clientY);
  });

  canvas.addEventListener('pointercancel', () => {
    md.active = false; md.id = null;
  });

  function clearMeasureVisual() {
    for (const o of [...measureGroup.children]) {
      measureGroup.remove(o);
      o.geometry && o.geometry.dispose();
      // LineMaterial берётся из кэша lineMaterials — его освобождает setTheme().
      if (o.material && !o.material.isLineMaterial) o.material.dispose && o.material.dispose();
    }
  }

  function rebuildMeasureVisual() {
    clearMeasureVisual();
    if (!measureActive || !measureP1) { requestRender(); return; }

    const mGeom = new THREE.BufferGeometry().setFromPoints([measureP1]);
    const mMat = new THREE.PointsMaterial({
      color: MS_COLOR, size: 10, sizeAttenuation: false,
      map: circleTex, transparent: true, alphaTest: 0.5,
      depthTest: false,
    });
    measureGroup.add(new THREE.Points(mGeom, mMat));

    // Первая точка уже добавлена — просим кадр, чтобы она сразу появилась.
    if (!measureP2) { requestRender(); return; }

    const line = createFatLine([measureP1, measureP2], MS_COLOR, 2);
    measureGroup.add(line);

    const mGeom2 = new THREE.BufferGeometry().setFromPoints([measureP2]);
    measureGroup.add(new THREE.Points(mGeom2, mMat));
    requestRender();
  }

  // Переиспользуемая матрица вид-проекции: не аллоцируем на каждый тап.
  const _vpMatrix = new THREE.Matrix4();

  /**
   * Мгновенный поиск ближайшей к тапу вершины в 3D.
   * Матрица вид-проекции считается один раз, координаты читаются напрямую
   * из плоских массивов геометрии и проецируются через её 16 элементов —
   * без Vector3.clone().project() и без аллокаций в цикле.
   */
  function pickMeasurePoint(clientX, clientY) {
    // Во время вращения/панорамирования не тратим время на перебор точек.
    if (interacting) return null;
    const rect = canvas.getBoundingClientRect();
    let bestD = PICK_RADIUS_PX;
    let bestDSq = PICK_RADIUS_PX * PICK_RADIUS_PX;
    let bestX = 0, bestY = 0, bestZ = 0;
    let found = false;

    // Один раз вычисляем viewProjectionMatrix и достаём её 16 чисел.
    camera.updateMatrixWorld();
    const vp = _vpMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const e = vp.elements;
    const e0 = e[0], e1 = e[1], e2 = e[2], e3 = e[3];
    const e4 = e[4], e5 = e[5], e6 = e[6], e7 = e[7];
    const e8 = e[8], e9 = e[9], e10 = e[10], e11 = e[11];
    const e12 = e[12], e13 = e[13], e14 = e[14], e15 = e[15];

    // Проверка одной вершины (x, y, z) — только скалярные операции.
    function testPoint(x, y, z) {
      const w = e3 * x + e7 * y + e11 * z + e15;
      if (w <= 0) return; // за камерой
      const invW = 1 / w;
      const ndcZ = (e2 * x + e6 * y + e10 * z + e14) * invW;
      if (ndcZ < -1 || ndcZ > 1) return;
      const sx = ((e0 * x + e4 * y + e8 * z + e12) * invW * 0.5 + 0.5) * rect.width + rect.left;
      const dx = sx - clientX;
      if (dx > bestD || dx < -bestD) return; // отсекаем до расчёта sy
      const sy = (-(e1 * x + e5 * y + e9 * z + e13) * invW * 0.5 + 0.5) * rect.height + rect.top;
      const dy = sy - clientY;
      if (dy > bestD || dy < -bestD) return;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDSq) {
        bestDSq = dSq;
        bestD = Math.sqrt(dSq);
        bestX = x; bestY = y; bestZ = z;
        found = true;
      }
    }

    content.traverse(o => {
      if (o.isPoints && o.geometry && o.geometry.attributes.position) {
        const arr = o.geometry.attributes.position.array;
        for (let i = 0; i < arr.length; i += 3) {
          testPoint(arr[i], arr[i + 1], arr[i + 2]);
        }
      } else if (o.isLineSegments && o.geometry && o.geometry.attributes.position) {
        // Склеенные линии слоя: вершины идут парами (начало/конец отрезка).
        // Конец предыдущего отрезка совпадает с началом следующего — дубликаты пропускаем.
        const arr = o.geometry.attributes.position.array;
        let prevX = NaN, prevY = NaN, prevZ = NaN;
        for (let i = 0; i < arr.length; i += 3) {
          const x = arr[i], y = arr[i + 1], z = arr[i + 2];
          if (x === prevX && y === prevY && z === prevZ) continue;
          prevX = x; prevY = y; prevZ = z;
          testPoint(x, y, z);
        }
      } else if (o.isLine2 && o.geometry) {
        const start = o.geometry.getAttribute('instanceStart');
        const end = o.geometry.getAttribute('instanceEnd');
        if (start && end) {
          for (let i = 0; i < start.count; i++) {
            testPoint(start.getX(i), start.getY(i), start.getZ(i));
            testPoint(end.getX(i), end.getY(i), end.getZ(i));
          }
        }
      }
    });

    // Единственная аллокация Vector3 — только если точка нашлась.
    return found ? new THREE.Vector3(bestX, bestY, bestZ) : null;
  }

  function handleMeasureTap(clientX, clientY) {
    if (interacting) return false;
    const p = pickMeasurePoint(clientX, clientY);
    if (!p) {
      onInfo && onInfo('Рядом нет точки — тапните по точке данных');
      return true;
    }
    if (!measureP1) {
      measureP1 = p; measureP2 = null;
      onInfo && onInfo('Тапните вторую точку');
      } else if (!measureP2) {
      measureP2 = p;
      const dx = measureP2.x - measureP1.x;
      const dy = measureP2.y - measureP1.y;
      const dz = measureP2.z - measureP1.z;
      // В 3D системе Three.js: X = восток, Y = вверх (это Z съёмки), Z = -север.
      // Плановая проекция — по X и Z (восток и север), без учёта высоты.
      const planar = Math.hypot(dx, dz);
      const spatial = Math.hypot(dx, dy, dz);
      onInfo && onInfo(`В плане: ${planar.toFixed(3)} м · Наклонное: ${spatial.toFixed(3)} м`);
    } else {
      measureP1 = p; measureP2 = null;
      onInfo && onInfo('Тапните вторую точку');
    }
    rebuildMeasureVisual();
    return true;
  }

  function updateResolutions() {
    for (const m of lineMaterials.values()) {
      m.resolution.set(innerWidth, innerHeight);
    }
  }

  function resize() {
    renderer.setSize(innerWidth, innerHeight, false);
    canvas.style.width = innerWidth + 'px';
    canvas.style.height = innerHeight + 'px';
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    updateResolutions();
    requestRender();
  }
  addEventListener('resize', resize);

  function clear() {
    for (const o of [...content.children]) {
      content.remove(o);
      // InstancedMesh держит instanceMatrix/instanceColor вне geometry — освобождаем отдельно.
      if (o.isInstancedMesh && o.dispose) o.dispose();
      o.geometry && o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach(m => m.dispose && m.dispose());
        else o.material.dispose && o.material.dispose();
      }
    }
    dtmMats.clear();
    dtmMeshes.length = 0;
  }

  /**
   * Мгновенно обновляет цвет и прозрачность поверхности конкретного .dtm
   * без пересборки геометрии и сброса камеры.
   */
  function setDtmLayerStyle(L) {
    if (!L) return;
    const mat = dtmMats.get(L.id);
    if (!mat) return;
    mat.color.set(dtmColorOf(L, themeNow()));
    mat.opacity = dtmOpacityOf(L);
    mat.needsUpdate = true;
    requestRender();
  }

  function build(layers, { preserveCamera = false } = {}) {
    // Запоминаем текущее положение камеры и цель вращения — на случай,
    // если пересборка вызвана переключением видимости, а не «показать всё».
    const prevTarget = controls.target.clone();
    const prevPos = camera.position.clone();
    const prevUp = camera.up.clone();

    clear();
    pivot.reset();
    clearMeasureVisual();
    camera.up.set(0, 1, 0);
    scene.background = new THREE.Color(themeNow() === 'dark' ? 0x0f172a : 0xf4f6f8);

    // Центр и габарит считаем по ВСЕМ точкам (включая скрытые слои и скрытые стринги),
    // чтобы при переключении видимости мир не смещался. Один проход без flatMap —
    // не создаём огромный временный массив объектов.
    const allLayers = layers.filter(L => L.kind === 'str' || L.kind === 'txt' || L.kind === 'dtm');
    let sx = 0, sy = 0, sz = 0, totalCount = 0;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;

    const acc = (x, y, z) => {
      sx += x; sy += y; sz += z; totalCount++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    };

    for (const L of allLayers) {
      if (L.kind === 'dtm') {
        const verts = L.verts;
        if (!verts) continue;
        for (let i = 0; i < verts.length; i += 3) acc(verts[i], verts[i + 1], verts[i + 2]);
      } else if (L.flat) {
        // Плоский .str: центр и габариты по coords (как для .dtm).
        const coords = L.coords;
        for (let i = 0; i < coords.length; i += 3) acc(coords[i], coords[i + 1], coords[i + 2]);
      } else if (L.pts) {
        for (const p of L.pts) acc(p.x, p.y, p.z);
      }
    }
    if (!totalCount) { requestRender(); return; }

    const cx = sx / totalCount, cy = sy / totalCount, cz = sz / totalCount;
    const v = p => new THREE.Vector3(p.x - cx, p.z - cz, -(p.y - cy));

    // Габарит сцены — нужен для радиуса сфер-устьев скважин (InstancedMesh).
    const extent = Math.max(maxX - minX, maxY - minY, maxZ - minZ) || 100;
    const collarRadius = Math.max(extent * 0.0018, 0.05);

    const theme = themeNow();

    // Строим ТОЛЬКО видимые слои (скрытые не попадают в сцену).
    for (const L of allLayers) {
      if (!L.visible) continue;
      if (L.kind === 'dtm') { buildDtmMesh(L, cx, cy, cz, theme); continue; }
      // В lite-режиме лениво готовим упрощённую геометрию линий.
      if (liteNow()) ensureLiteGeometry(L);
      buildLayerGeometry(L, v, theme, collarRadius, cx, cy, cz);
    }

    if (preserveCamera) {
      // Восстанавливаем камеру как было — пользователь не должен замечать пересборку.
      controls.target.copy(prevTarget);
      camera.position.copy(prevPos);
      camera.up.copy(prevUp);
      controls.update();
    } else {
      // Первая загрузка / явный «показать всё» / включение 3D — ставим обзор по всей сцене.
      const box = new THREE.Box3().setFromObject(content);
      const size = box.getSize(new THREE.Vector3()).length() || 100;
      controls.target.set(0, 0, 0);
      camera.position.set(size * 0.6, size * 0.6, size * 0.6);
      camera.near = size / 1000; camera.far = size * 100;
      camera.updateProjectionMatrix();
      controls.update();
    }
    updateResolutions();
    requestRender();
  }

  function setView(kind) {
    const target = controls.target.clone();
    const dist = camera.position.distanceTo(target) || 100;
    camera.up.set(0, 1, 0);

    if (kind === 'top') {
      camera.up.set(0, 0, -1);
      camera.position.set(target.x, target.y + dist, target.z);
    } else if (kind === 'east') {
      camera.position.set(target.x + dist, target.y, target.z);
    }
    camera.lookAt(target);
    controls.update();
    requestRender();
  }

  function setMeasureMode(v) {
    measureActive = !!v;
    measureP1 = null; measureP2 = null;
    md.active = false; md.id = null;
    if (measureActive) onInfo && onInfo('Режим измерения: тапните точку');
    rebuildMeasureVisual();
    requestRender();
    return measureActive;
  }

  return {
    build, resize, setView, setMeasureMode, setDtmLayerStyle,
    isMeasureActive: () => measureActive,
    startPivot: pivot.start,
    cancelPivot: pivot.cancel,
    isPivotPicking: pivot.isPicking,
    resetPivot: pivot.reset,
    setTheme() {
      scene.background = new THREE.Color(themeNow() === 'dark' ? 0x0f172a : 0xf4f6f8);
      for (const m of lineMaterials.values()) m.dispose();
      lineMaterials.clear();
      requestRender();
    },
    setEnabled(v) {
      active = v;
      canvas.style.display = v ? 'block' : 'none';
      if (v) {
        resize();
        requestRender();
        requestAnimationFrame(() => { if (active) resize(); });
      } else {
        pivot.cancel();
        // Если 3D выключили посреди жеста — возвращаем штатный DPR.
        // Видимость .dtm — по lite-режиму (в lite они всегда скрыты).
        interacting = false;
        dampingRunning = false;
        setDtmMeshesVisible(!liteNow());
        renderer.setPixelRatio(basePixelRatio());
      }
    },
    // Переключение lite-режима на лету: пересчитываем DPR и видимость .dtm.
    setLiteMode() {
      if (!interacting) renderer.setPixelRatio(basePixelRatio());
      // В lite-режиме поверхности .dtm полностью скрыты; при выключении —
      // возвращаем видимость согласно галочкам слоёв (в сцене только видимые слои).
      setDtmMeshesVisible(!liteNow());
      requestRender();
    },
  };
}