// Модал вертикального разреза по скважине.
// Плоскость проходит через устье вдоль проектного азимута D9:
//   s = 0 — устье, s > 0 — вдоль азимута, z — отметка по вертикали.
// Треугольники выбранных .dtm пересекаются с плоскостью, проектный/фактический
// стволы строятся по той же векторной математике, что и computeDrill в strParser.js.

const DEG = Math.PI / 180;

// Радиусы дуг углов (px): откос — самый большой, проектная скважина — средний,
// фактическая — меньше. Зазор между проектной и фактической дугами ≥28 px:
// подпись фактического угла по центру дуги не должна задевать проектную дугу.
const SLOPE_RADIUS = 92;
const PROJ_WELL_RADIUS = 66;
const FACT_WELL_RADIUS = 38;

/** Число из поля .str / таблицы промера. Пустые и «завал»/«не отбур» → null. */
function num(v) {
  if (v == null || v === '') return null;
  const n = +String(v).replace(',', '.');
  return Number.isFinite(n) ? n : null;
}

// ── Геометрия плоскости разреза ──────────────────────────────────────────────

/** Горизонтальное направление вдоль азимута: 0°=север, 90°=восток. */
function planeDir(az) {
  const a = az * DEG;
  return { dx: Math.sin(a), dy: Math.cos(a) };
}

/** Координата s точки вдоль плоскости. */
function toS(p, ox, oy, dx, dy) {
  return (p.x - ox) * dx + (p.y - oy) * dy;
}

/** Знаковое расстояние точки до вертикальной плоскости (горизонтальная нормаль). */
function planeDist(p, ox, oy, dx, dy) {
  return (p.x - ox) * (-dy) + (p.y - oy) * dx;
}

/**
 * Пересечение треугольника с вертикальной плоскостью.
 * Возвращает отрезок {s1,z1,s2,z2} или null.
 */
function triangleSection(tri, pts, ox, oy, dx, dy) {
  const V = tri.v.map(i => pts[i]);
  if (V.length < 3 || V.some(v => !v)) return null;

  const d = V.map(p => planeDist(p, ox, oy, dx, dy));
  const hits = [];
  const push = p => {
    if (!hits.some(h =>
      Math.abs(h.x - p.x) < 1e-6 &&
      Math.abs(h.y - p.y) < 1e-6 &&
      Math.abs(h.z - p.z) < 1e-6)) {
      hits.push(p);
    }
  };

  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const di = d[i], dj = d[j];
    // Вершина лежит на плоскости.
    if (Math.abs(di) < 1e-9) push(V[i]);
    // Ребро пересекает плоскость.
    if ((di > 0 && dj < 0) || (di < 0 && dj > 0)) {
      const t = di / (di - dj);
      push({
        x: V[i].x + (V[j].x - V[i].x) * t,
        y: V[i].y + (V[j].y - V[i].y) * t,
        z: V[i].z + (V[j].z - V[i].z) * t,
      });
    }
  }

  if (hits.length < 2) return null;
  const seg = hits.map(p => ({ s: toS(p, ox, oy, dx, dy), z: p.z }));
  seg.sort((a, b) => a.s - b.s);
  return { s1: seg[0].s, z1: seg[0].z, s2: seg[seg.length - 1].s, z2: seg[seg.length - 1].z };
}

/** Обрезка отрезка по диапазону s. */
function clipSeg(seg, sMin, sMax) {
  let { s1, z1, s2, z2 } = seg;
  if (s1 > s2) { [s1, s2] = [s2, s1]; [z1, z2] = [z2, z1]; }
  if (s2 < sMin || s1 > sMax) return null;
  if (s1 < sMin) {
    const t = (sMin - s1) / (s2 - s1);
    z1 = z1 + (z2 - z1) * t;
    s1 = sMin;
  }
  if (s2 > sMax) {
    const t = (sMax - s1) / (s2 - s1);
    z2 = z1 + (z2 - z1) * t;
    s2 = sMax;
  }
  return { s1, z1, s2, z2 };
}

/** Пересечение прямой (s1,z1)-(s2,z2) с горизонталью z = zFloor. */
function lineAtZ(s1, z1, s2, z2, zFloor) {
  if (Math.abs(z2 - z1) < 1e-9) return null;
  const t = (zFloor - z1) / (z2 - z1);
  return { s: s1 + (s2 - s1) * t, t };
}

/**
 * Точка пересечения оси скважины с горизонтом zFloor.
 * Если скважина не доходит до горизонта — луч математически продолжается вниз.
 */
function wellFloorVertex(well, z0, zFloor) {
  if (!well || zFloor == null) return null;
  const hit = lineAtZ(0, z0, well.s, well.z, zFloor);
  if (!hit || hit.t <= 0) return null;
  return { s: hit.s, z: zFloor, target: { s: 0, z: z0 }, angle: well.angle };
}

/** Все отрезки сечения слоя .dtm в пределах [sMin, sMax]. */
function collectSegments(layer, ox, oy, dx, dy, sMin, sMax) {
  if (!layer || !layer.pts || !layer.triangles) return [];
  const out = [];
  for (const tri of layer.triangles) {
    const seg = triangleSection(tri, layer.pts, ox, oy, dx, dy);
    if (!seg) continue;
    const c = clipSeg(seg, sMin, sMax);
    if (c) out.push(c);
  }
  return out;
}

// ── Модал ────────────────────────────────────────────────────────────────────

export function createSectionModal({ state }) {
  const modal = document.getElementById('sectionModal');
  const canvas = document.getElementById('sectionCanvas');
  const wrap = canvas.parentElement;
  const selWell = document.getElementById('sectionWell');
  const selFact = document.getElementById('sectionFactDtm');
  const selProj = document.getElementById('sectionProjDtm');
  const inpHalf = document.getElementById('sectionHalfWidth');
  const btnPrev = document.getElementById('sectionPrev');
  const btnNext = document.getElementById('sectionNext');
  const btnFit = document.getElementById('sectionFit');
  const btnExport = document.getElementById('sectionExportPng');
  const btnClose = document.getElementById('sectionClose');
  const backdrop = modal.querySelector('.modal-backdrop');

  const g2d = canvas.getContext('2d');

  let ctx = null;                 // { layer, stringId, wells, data }
  let cam = { s: 0, z: 0, scale: 1 };
  let scene = null;
  let dpr = 1;
  let fitted = false;

  // ── Данные ──
  function findDtm(id) {
    if (!id) return null;
    return state.layers.find(L => L.id === id && L.kind === 'dtm') || null;
  }

  function currentWell() {
    if (!ctx || !ctx.wells.length) return null;
    return ctx.wells[Math.max(0, selWell.selectedIndex)] || null;
  }

  function surveyValues() {
    if (!ctx) return {};
    return (ctx.data && ctx.data[ctx.stringId]) || {};
  }

  /** Ближайший к скважине наклонный сегмент → угол откоса; горизонтальный → горизонт. */
  function analyzeProjectSurface(segs) {
    let slope = null, horizon = null;
    for (const s of segs) {
      const ds = Math.abs(s.s2 - s.s1);
      const dz = Math.abs(s.z2 - s.z1);
      const dist = Math.abs((s.s1 + s.s2) / 2);
      if (ds > 0.5 && dz > 0.5) {
        const angle = Math.atan2(dz, ds) / DEG;
        if (!slope || dist < slope.dist) slope = { seg: s, angle, dist };
      } else if (ds > 0.5 && dz <= 0.5) {
        if (!horizon || dist < horizon.dist) horizon = { seg: s, z: (s.z1 + s.z2) / 2, dist };
      }
    }
    return { slope, horizon };
  }

  function buildScene() {
    const w = currentWell();
    if (!w || !w.point) { scene = null; return; }

    const p = w.point;
    const az = num(p.d[8]);       // D9
    const dip = num(p.d[9]);      // D10
    const projDepth = num(p.d[3]); // D4
    const half = Math.max(1, num(inpHalf.value) || 20);
    const sMin = -half, sMax = half;

    const ox = p.x, oy = p.y, z0 = p.z;
    const dir = az != null ? planeDir(az) : { dx: 0, dy: 1 };

    const factLayer = findDtm(selFact.value);
    const projLayer = findDtm(selProj.value);

    const factSegs = collectSegments(factLayer, ox, oy, dir.dx, dir.dy, sMin, sMax);
    const projSegs = collectSegments(projLayer, ox, oy, dir.dx, dir.dy, sMin, sMax);

    // Проектная скважина: от устья по D10 и D4.
    const projWell = (dip != null && projDepth != null && projDepth > 0)
      ? {
          s: projDepth * Math.cos(dip * DEG),
          z: z0 + projDepth * Math.sin(dip * DEG),
          depth: projDepth,
          angle: Math.abs(dip),
        }
      : null;

    // Фактическая скважина: глубина/угол из таблицы промера.
    const vals = surveyValues()[w.key] || {};
    const factDepth = num(vals.depth);
    const factAngleRaw = num(vals.angle);
    let factWell = null;
    if (factDepth != null && factDepth > 0) {
      // Если факт. угол пуст — берём проектный D10. Угол — от горизонтали вниз.
      const angle = factAngleRaw != null ? Math.abs(factAngleRaw) : (dip != null ? Math.abs(dip) : null);
      if (angle != null) {
        const fdip = -angle * DEG; // вниз от горизонтали
        factWell = {
          s: factDepth * Math.cos(fdip),
          z: z0 + factDepth * Math.sin(fdip),
          depth: factDepth,
          angle,
        };
      }
    }

    const projDims = analyzeProjectSurface(projSegs);
    const zFloor = projDims.horizon ? projDims.horizon.z : null;

    // Вершина угла откоса — пересечение наклонного сегмента с горизонтом zFloor.
    let slopeVertex = null;
    if (zFloor != null && projDims.slope) {
      const sg = projDims.slope.seg;
      const hit = lineAtZ(sg.s1, sg.z1, sg.s2, sg.z2, zFloor);
      if (hit) {
        // Направление вдоль откоса вверх — к более высокой точке сегмента.
        const up = sg.z2 >= sg.z1 ? { s: sg.s2, z: sg.z2 } : { s: sg.s1, z: sg.z1 };
        slopeVertex = { s: hit.s, z: zFloor, target: up, angle: projDims.slope.angle };
      }
    }

    // Точки пересечения осей скважин с горизонтом (луч продолжается вниз).
    const projWellVertex = wellFloorVertex(projWell, z0, zFloor);
    const factWellVertex = wellFloorVertex(factWell, z0, zFloor);

    scene = {
      well: w, p, az, dip, z0, sMin, sMax,
      factSegs, projSegs, projWell, factWell,
      projDims, zFloor, slopeVertex, projWellVertex, factWellVertex,
      hasFact: !!factLayer,
      hasProj: !!projLayer,
    };
  }

  // ── Цвета ──
  function themeColors(exportMode) {
    if (exportMode) {
      return {
        bg: '#ffffff', fact: '#000000', proj: '#e11d48',
        actual: '#2563eb', text: '#000000', dim: '#475569', grid: '#e2e8f0',
        // Линейные размеры при экспорте — всегда чёрные.
        dimLine: '#000000',
      };
    }
    const dark = state.theme === 'dark';
    const css = getComputedStyle(document.documentElement);
    const text = css.getPropertyValue('--text').trim() || (dark ? '#f1f5f9' : '#0f172a');
    return {
      bg: dark ? '#0f172a' : '#ffffff',
      fact: dark ? text : '#000000',
      proj: '#e11d48',
      actual: '#2563eb',
      text,
      dim: css.getPropertyValue('--text-dim').trim() || '#64748b',
      grid: dark ? '#334155' : '#e2e8f0',
      // Линейные размеры: чёрный в светлой теме, контрастный --text в тёмной.
      dimLine: dark ? text : '#000000',
    };
  }

  // ── Отрисовка ──
  // Горизонтальная сетка с фиксированным шагом 8 м от отметки горизонта.
  // Вертикальные линии и подписи по оси s не рисуются.
  const GRID_STEP = 8;

  function drawGrid(g, W, H, camera, C, X, Y) {
    const zMin = camera.z - (H / 2) / camera.scale;
    const zMax = camera.z + (H / 2) / camera.scale;
    // Базовая отметка: целый горизонт (840 → ..., 824, 832, 840, 848, ...).
    const zBase = scene && scene.zFloor != null ? Math.round(scene.zFloor) : 0;

    g.strokeStyle = C.grid;
    g.lineWidth = 1;
    g.fillStyle = C.dim;
    g.font = '10px system-ui, sans-serif';
    g.textAlign = 'left';
    // Подпись рисуется НАД линией сетки, чтобы линия не перечёркивала текст.
    g.textBaseline = 'bottom';

    const kMin = Math.ceil((zMin - zBase) / GRID_STEP);
    const kMax = Math.floor((zMax - zBase) / GRID_STEP);
    for (let k = kMin; k <= kMax; k++) {
      const z = zBase + k * GRID_STEP;
      const y = Y(z);
      g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
      g.fillText(`гор. ${z.toFixed(0)}`, 7, y - 4);
    }
  }

  // Залитая острая стрелка по ГОСТ: узкий вытянутый клин.
  // Длина ~9.5 px, полуширина у основания ~2.1 px (угол при вершине ~24°).
  const ARROW_LEN = 9.5;
  const ARROW_HALF = 2.1;

  /**
   * Залитая стрелка-клин по ГОСТ.
   * (x, y) — остриё, ang — направление острия (рад), color — цвет заливки.
   */
  function drawArrow(g, x, y, ang, color) {
    const bx = x - Math.cos(ang) * ARROW_LEN;
    const by = y - Math.sin(ang) * ARROW_LEN;
    const nx = -Math.sin(ang) * ARROW_HALF;
    const ny = Math.cos(ang) * ARROW_HALF;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(bx + nx, by + ny);
    g.lineTo(bx - nx, by - ny);
    g.closePath();
    g.fillStyle = color;
    g.fill();
  }

  /**
   * Стрелки на концах линейного размера (p1 → p2).
   * Если размерная линия достаточно длинная — стрелки внутри, остриём к
   * выносным линиям. Если короче MIN_ARROW_LEN — стрелки снаружи, остриём внутрь,
   * с короткими выносными хвостиками размерной линии.
   */
  const MIN_ARROW_LEN = 22;
  function drawDimArrows(g, x1, y1, x2, y2, color) {
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) return;
    const ux = dx / len, uy = dy / len;
    const ang = Math.atan2(uy, ux);

    g.strokeStyle = color;
    g.lineWidth = 1.2;

    if (len >= MIN_ARROW_LEN) {
      // Длинная линия: стрелки внутри, остриё в концах, направлено наружу.
      drawArrow(g, x1, y1, ang + Math.PI, color);
      drawArrow(g, x2, y2, ang, color);
    } else {
      // Короткая линия: стрелки снаружи, остриё в концах, направлено внутрь.
      drawArrow(g, x1, y1, ang, color);
      drawArrow(g, x2, y2, ang + Math.PI, color);
      // Короткие выносные хвостики размерной линии наружу от оснований стрелок.
      const tail = ARROW_LEN + 4;
      g.beginPath();
      g.moveTo(x1 - ux * ARROW_LEN, y1 - uy * ARROW_LEN);
      g.lineTo(x1 - ux * tail, y1 - uy * tail);
      g.moveTo(x2 + ux * ARROW_LEN, y2 + uy * ARROW_LEN);
      g.lineTo(x2 + ux * tail, y2 + uy * tail);
      g.stroke();
    }
  }

  /** Фолбэк: угол наклона скважины от горизонтали у устья. */
  function drawWellAngle(g, cx, cy, well, color, radius, bg) {
    if (!well) return;
    const ang = well.angle * DEG;
    g.strokeStyle = color;
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(cx, cy, radius, 0, ang, false);
    g.stroke();

    // Залитые стрелки на концах дуги, остриё по касательной.
    drawArrow(g, cx + Math.cos(0) * radius, cy + Math.sin(0) * radius,
      Math.atan2(-Math.cos(0), Math.sin(0)), color);
    drawArrow(g, cx + Math.cos(ang) * radius, cy + Math.sin(ang) * radius,
      Math.atan2(Math.cos(ang), -Math.sin(ang)), color);

    // Подпись строго посередине дуги, снаружи, повёрнутая по касательной.
    const mid = ang / 2;
    const lr = radius + 7;
    const lx = cx + Math.cos(mid) * lr;
    const ly = cy + Math.sin(mid) * lr;
    const label = `${well.angle.toFixed(0)}°`;
    g.save();
    g.translate(lx, ly);
    let rot = mid + Math.PI / 2;
    while (rot > Math.PI) rot -= Math.PI * 2;
    while (rot <= -Math.PI) rot += Math.PI * 2;
    // Не вверх ногами: если угол вне (-90°, +90°], добавляем 180°.
    if (rot > Math.PI / 2 || rot <= -Math.PI / 2) rot += Math.PI;
    g.rotate(rot);
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    // Компактная подложка цветом фона под реальными границами текста.
    const m = g.measureText(label);
    const tw = m.width;
    const asc = m.actualBoundingBoxAscent || 6;
    const desc = m.actualBoundingBoxDescent || 6;
    if (bg) {
      g.fillStyle = bg;
      g.fillRect(-tw / 2 - 2, -asc - 1, tw + 4, asc + desc + 2);
    }
    g.fillStyle = color;
    g.fillText(label, 0, 0);
    g.restore();
  }

  /**
   * Дуга угла от левого луча горизонтали (z = zFloor) вверх до целевой линии.
   * v = { s, z, target:{s,z}, angle } — вершина на горизонте и направление луча.
   * opts.bg — цвет подложки под текстом (чтобы линии не перечёркивали цифры).
   */
  function drawAngleArc(g, X, Y, v, radius, color, label, opts = {}) {
    const vx = X(v.s), vy = Y(v.z);
    const tx = X(v.target.s), ty = Y(v.target.z);
    let a = Math.atan2(ty - vy, tx - vx);
    // Нормализуем в [PI, 2PI]: дуга всегда идёт от левого луча вверх.
    if (a < Math.PI) a += Math.PI * 2;

    const s0 = Math.PI, s1 = a;
    g.strokeStyle = color;
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(vx, vy, radius, s0, s1, false);
    g.stroke();

    // Залитые стрелки на концах дуги, остриё строго по касательной к дуге.
    drawArrow(g, vx + Math.cos(s0) * radius, vy + Math.sin(s0) * radius,
      Math.atan2(-Math.cos(s0), Math.sin(s0)), color);
    drawArrow(g, vx + Math.cos(s1) * radius, vy + Math.sin(s1) * radius,
      Math.atan2(Math.cos(s1), -Math.sin(s1)), color);

    // Подпись строго посередине дуги, снаружи, повёрнутая по касательной.
    const mid = (s0 + s1) / 2;
    const lr = radius + 7;
    const lx = vx + Math.cos(mid) * lr;
    const ly = vy + Math.sin(mid) * lr;
    g.save();
    g.translate(lx, ly);
    // Поворот по касательной к дуге в точке подписи.
    let rot = mid + Math.PI / 2;
    while (rot > Math.PI) rot -= Math.PI * 2;
    while (rot <= -Math.PI) rot += Math.PI * 2;
    // Не вверх ногами: если угол вне (-90°, +90°], добавляем 180°.
    if (rot > Math.PI / 2 || rot <= -Math.PI / 2) rot += Math.PI;
    g.rotate(rot);
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    // Компактная подложка цветом фона под реальными границами текста.
    const m = g.measureText(label);
    const tw = m.width;
    const asc = m.actualBoundingBoxAscent || 6;
    const desc = m.actualBoundingBoxDescent || 6;
    if (opts.bg) {
      g.fillStyle = opts.bg;
      g.fillRect(-tw / 2 - 2, -asc - 1, tw + 4, asc + desc + 2);
    }
    g.fillStyle = color;
    g.fillText(label, 0, 0);
    g.restore();
  }

  /** Продолжение линии горизонта z = zFloor влево до края canvas. */
  function drawHorizonLine(g, X, Y, sc, C) {
    if (sc.zFloor == null) return;
    const h = sc.projDims && sc.projDims.horizon;
    const y = Y(sc.zFloor);
    const xEnd = h ? X(h.seg.s2) : X(sc.sMax);
    g.strokeStyle = C.proj;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(0, y);
    g.lineTo(xEnd, y);
    g.stroke();
  }

  /** Углы: от горизонта zFloor, иначе фолбэк от горизонтали у устья. */
  function drawAngles(g, X, Y, sc, C) {
    if (sc.zFloor == null) {
      // Проектная .dtm не выбрана — углы от горизонтали у устья.
      drawWellAngle(g, X(0), Y(sc.z0), sc.projWell, C.proj, 34, C.bg);
      if (sc.factWell) {
        const differs = sc.projWell && Math.abs(sc.factWell.angle - sc.projWell.angle) > 0.5;
        if (differs || !sc.projWell) {
          // Зазор 26 px между проектным и фактическим радиусами — как в основном режиме.
          drawWellAngle(g, X(0), Y(sc.z0), sc.factWell, C.actual, sc.projWell ? 60 : 34, C.bg);
        }
      }
      return;
    }

    if (sc.slopeVertex) {
      drawAngleArc(g, X, Y, sc.slopeVertex, SLOPE_RADIUS, C.proj,
        `${sc.slopeVertex.angle.toFixed(0)}°`, { bg: C.bg });
    }
    if (sc.projWellVertex) {
      drawAngleArc(g, X, Y, sc.projWellVertex, PROJ_WELL_RADIUS, C.proj,
        `${sc.projWellVertex.angle.toFixed(0)}°`, { bg: C.bg });
    }
    if (sc.factWellVertex) {
      const differs = sc.projWell && Math.abs(sc.factWell.angle - sc.projWell.angle) > 0.5;
      if (differs || !sc.projWell) {
        drawAngleArc(g, X, Y, sc.factWellVertex, FACT_WELL_RADIUS, C.actual,
          `${sc.factWellVertex.angle.toFixed(0)}°`, { bg: C.bg });
      }
    }
  }

  /**
   * Вертикальный размер между забоями проектной и фактической скважин.
   * Горизонтальные выносные линии от обоих забоев идут вправо до общей
   * вертикальной размерной линии; подпись |z_факт − z_проект| без знака минус.
   */
  function drawBottomVertical(g, X, Y, sc, C) {
    if (!sc.projWell || !sc.factWell) return;
    const dz = Math.abs(sc.factWell.z - sc.projWell.z);
    if (dz < 0.05) return;

    const y1 = Y(sc.projWell.z), y2 = Y(sc.factWell.z);
    // Размерная линия — правее обоих забоев.
    const xDim = Math.max(X(sc.projWell.s), X(sc.factWell.s)) + 24;
    const OVER = 4; // выход выносной линии за размерную, px

    g.strokeStyle = C.dimLine;
    // Тонкие горизонтальные выносные линии от забоев до размерной линии.
    g.lineWidth = 0.8;
    g.beginPath();
    g.moveTo(X(sc.projWell.s), y1); g.lineTo(xDim + OVER, y1);
    g.moveTo(X(sc.factWell.s), y2); g.lineTo(xDim + OVER, y2);
    g.stroke();

    // Вертикальная размерная линия со стрелками на концах.
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(xDim, y1); g.lineTo(xDim, y2); g.stroke();
    drawDimArrows(g, xDim, y1, xDim, y2, C.dimLine);

    // Подпись справа от размерной линии, без знака минус.
    g.fillStyle = C.dimLine;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillText(`${dz.toFixed(1)} м`, xDim + 6, (y1 + y2) / 2);
  }

  /**
   * Горизонтальное отклонение забоя: расстояние между забоями проектной и
   * фактической скважин. Размерная линия — ниже самого нижнего забоя и ниже
   * горизонта zFloor, чтобы не пересекаться с вертикальным перебуром.
   */
  function drawBottomOffset(g, X, Y, sc, C) {
    if (!sc.projWell || !sc.factWell) return;
    const ds = Math.abs(sc.factWell.s - sc.projWell.s);
    if (ds < 0.05) return;

    // Отметка размерной линии: ниже обоих забоев и ниже подошвы уступа.
    let zLow = Math.min(sc.projWell.z, sc.factWell.z);
    if (sc.zFloor != null) zLow = Math.min(zLow, sc.zFloor);
    const yDim = Y(zLow) + 26; // 26 px ниже самой низкой точки
    const x1 = X(sc.projWell.s), x2 = X(sc.factWell.s);
    const OVER = 4;

    // Тонкие вертикальные выносные линии вниз от забоев.
    g.strokeStyle = C.dimLine;
    g.lineWidth = 0.8;
    g.beginPath();
    g.moveTo(x1, Y(sc.projWell.z)); g.lineTo(x1, yDim + OVER);
    g.moveTo(x2, Y(sc.factWell.z)); g.lineTo(x2, yDim + OVER);
    g.stroke();

    // Горизонтальная размерная линия со стрелками на концах.
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(x1, yDim); g.lineTo(x2, yDim); g.stroke();
    drawDimArrows(g, x1, yDim, x2, yDim, C.dimLine);

    // Подпись по центру, без знака минус.
    g.fillStyle = C.dimLine;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'top';
    g.fillText(`${ds.toFixed(1)} м`, (x1 + x2) / 2, yDim + 6);
  }

  function renderScene(g, W, H, camera, exportMode) {
    const C = themeColors(exportMode);
    g.save();
    g.fillStyle = C.bg;
    g.fillRect(0, 0, W, H);

    const X = s => (s - camera.s) * camera.scale + W / 2;
    const Y = z => H / 2 - (z - camera.z) * camera.scale;

    if (!scene) {
      g.fillStyle = C.dim;
      g.font = '14px system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('Нет данных для разреза', W / 2, H / 2);
      g.restore();
      return;
    }

    drawGrid(g, W, H, camera, C, X, Y);

    // Поверхности: факт — чёрная/контрастная, проект — красная.
    g.lineWidth = 1.5;
    g.strokeStyle = C.fact;
    for (const s of scene.factSegs) {
      g.beginPath(); g.moveTo(X(s.s1), Y(s.z1)); g.lineTo(X(s.s2), Y(s.z2)); g.stroke();
    }
    g.strokeStyle = C.proj;
    for (const s of scene.projSegs) {
      g.beginPath(); g.moveTo(X(s.s1), Y(s.z1)); g.lineTo(X(s.s2), Y(s.z2)); g.stroke();
    }

    // Стволы скважин.
    const collarX = X(0), collarY = Y(scene.z0);
    if (scene.projWell) {
      g.strokeStyle = C.proj;
      g.lineWidth = 2.5;
      g.beginPath(); g.moveTo(collarX, collarY); g.lineTo(X(scene.projWell.s), Y(scene.projWell.z)); g.stroke();
    }
    if (scene.factWell) {
      g.strokeStyle = C.actual;
      g.lineWidth = 2.5;
      g.beginPath(); g.moveTo(collarX, collarY); g.lineTo(X(scene.factWell.s), Y(scene.factWell.z)); g.stroke();
    }
    // Короткая фактическая скважина не доходит до горизонта: продолжаем её ось
    // тонким пунктиром до пересечения с zFloor, чтобы стрелка дуги угла
    // упиралась в ось, а не в пустоту.
    if (scene.factWell && scene.factWellVertex && scene.zFloor != null &&
        scene.factWell.z > scene.zFloor) {
      g.save();
      g.strokeStyle = C.actual;
      g.lineWidth = 1;
      g.setLineDash([4, 4]);
      g.beginPath();
      g.moveTo(X(scene.factWell.s), Y(scene.factWell.z));
      g.lineTo(X(scene.factWellVertex.s), Y(scene.zFloor));
      g.stroke();
      g.setLineDash([]);
      g.restore();
    }

    // Устье: кружок + номер скважины + глубины (проект — красным, факт — синим).
    g.fillStyle = C.text;
    g.beginPath(); g.arc(collarX, collarY, 4, 0, Math.PI * 2); g.fill();

    g.font = '12px system-ui, sans-serif';
    g.textAlign = 'left';
    g.textBaseline = 'bottom';
    // Верхняя строка — только номер скважины.
    const numLabel = scene.well.num != null && scene.well.num !== '' ? String(scene.well.num) : '';
    if (numLabel) g.fillText(numLabel, collarX + 8, collarY - 6);

    // Нижняя строка — только числовые глубины: проект красным, факт синим через «/».
    g.textBaseline = 'top';
    const dy = collarY + 6;
    let dx = collarX + 8;
    if (scene.projWell) {
      const t = `${scene.projWell.depth.toFixed(1)} м`;
      g.fillStyle = C.proj;
      g.fillText(t, dx, dy);
      dx += g.measureText(t).width;
    }
    if (scene.factWell) {
      const sep = scene.projWell ? ' / ' : '';
      g.fillStyle = C.dim;
      g.fillText(sep, dx, dy);
      dx += g.measureText(sep).width;
      g.fillStyle = C.actual;
      g.fillText(`${scene.factWell.depth.toFixed(1)} м`, dx, dy);
    }

    // Авторазмеры по проектной поверхности: горизонт и углы.
    if (scene.hasProj && scene.projDims) {
      drawHorizonLine(g, X, Y, scene, C);
    }
    // Линейные размеры между забоями (проект vs факт): вертикаль и горизонталь.
    drawBottomVertical(g, X, Y, scene, C);
    drawBottomOffset(g, X, Y, scene, C);
    // Углы: от горизонта zFloor, иначе фолбэк от горизонтали у устья.
    drawAngles(g, X, Y, scene, C);

    g.restore();
  }

  // ── Камера ──
  /**
   * Границы для fit(): по вертикали — скважина и подошва уступа,
   * по горизонтали — область вокруг скважины и её углов (±12 м).
   * Высота верхнего откоса .dtm намеренно не учитывается, иначе скважина мелкая.
   */
  function computeBounds() {
    if (!scene) return null;

    // Горизонталь: центрируем вокруг устья (s = 0), запас ±12 м,
    // при необходимости расширяем под забои скважин.
    const sPad = 12;
    let sMin = -sPad, sMax = sPad;
    const addS = s => { sMin = Math.min(sMin, s - 2); sMax = Math.max(sMax, s + 2); };
    if (scene.projWell) addS(scene.projWell.s);
    if (scene.factWell) addS(scene.factWell.s);
    // Запас справа под вертикальную размерную линию между забоями.
    if (scene.projWell && scene.factWell) {
      sMax = Math.max(sMax, Math.max(scene.projWell.s, scene.factWell.s) + 4);
    }

    // Вертикаль: от min(забой, подошва) − запас до устья + 2.5 м.
    let zBottom = scene.z0;
    if (scene.projWell) zBottom = Math.min(zBottom, scene.projWell.z);
    if (scene.factWell) zBottom = Math.min(zBottom, scene.factWell.z);
    if (scene.zFloor != null) zBottom = Math.min(zBottom, scene.zFloor);
    // Под горизонтальный размер отклонения забоя нужно больше места снизу.
    const hasOffsetDim = scene.projWell && scene.factWell &&
      Math.abs(scene.factWell.s - scene.projWell.s) >= 0.05;
    const zMin = zBottom - (hasOffsetDim ? 3.5 : 1.5);
    const zMax = scene.z0 + 2.5;

    return { sMin, sMax, zMin, zMax };
  }

  function fitView() {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    const b = computeBounds();
    if (!b || W < 10 || H < 10) return;
    const pad = 90;
    const rangeS = Math.max(1, b.sMax - b.sMin);
    const rangeZ = Math.max(1, b.zMax - b.zMin);
    // Масштаб осей строго 1:1 — углы не искажаются.
    cam.scale = Math.min((W - pad * 2) / rangeS, (H - pad * 2) / rangeZ);
    cam.s = (b.sMin + b.sMax) / 2;
    cam.z = (b.zMin + b.zMax) / 2;
    fitted = true;
  }

  function draw() {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    g2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderScene(g2d, W, H, cam, false);
  }

  function resize() {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    draw();
  }

  function rebuild(refit) {
    buildScene();
    if (refit || !fitted) fitView();
    draw();
  }

  // ── Заполнение селектов ──
  function populateWells() {
    selWell.innerHTML = '';
    if (!ctx || !ctx.wells.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = '— нет скважин —';
      selWell.appendChild(o);
      selWell.disabled = true;
      return;
    }
    selWell.disabled = false;
    ctx.wells.forEach((w, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = w.num != null && w.num !== '' ? `Скв. ${w.num}` : `Скв. #${i + 1}`;
      selWell.appendChild(o);
    });
    selWell.selectedIndex = 0;
  }

  function populateDtms() {
    const dtms = state.layers.filter(L => L.kind === 'dtm' && L.resolved !== false);
    for (const sel of [selFact, selProj]) {
      const prev = sel.value;
      sel.innerHTML = '';
      const none = document.createElement('option');
      none.value = '';
      none.textContent = 'Не выбрано';
      sel.appendChild(none);
      for (const L of dtms) {
        const o = document.createElement('option');
        o.value = L.id;
        o.textContent = L.name;
        sel.appendChild(o);
      }
      if (prev && dtms.some(L => L.id === prev)) sel.value = prev;
    }
    // Автовыбор: факт — первая поверхность, проект — вторая (если есть).
    if (!selFact.value && dtms[0]) selFact.value = dtms[0].id;
    if (!selProj.value && dtms[1]) selProj.value = dtms[1].id;
  }

  // ── Интерактивность ──
  const pointers = new Map();
  let lastPinch = null;

  function pinchInfo() {
    const arr = [...pointers.values()];
    const a = arr[0], b = arr[1];
    const rect = canvas.getBoundingClientRect();
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      cx: (a.x + b.x) / 2 - rect.left,
      cy: (a.y + b.y) / 2 - rect.top,
    };
  }

  function zoomAt(sx, sy, factor) {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    const sWorld = (sx - W / 2) / cam.scale + cam.s;
    const zWorld = (H / 2 - sy) / cam.scale + cam.z;
    cam.scale = Math.max(0.05, Math.min(200, cam.scale * factor));
    cam.s = sWorld - (sx - W / 2) / cam.scale;
    cam.z = zWorld - (H / 2 - sy) / cam.scale;
    draw();
  }

  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) lastPinch = pinchInfo();
  });

  canvas.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 1) {
      cam.s -= (e.clientX - prev.x) / cam.scale;
      cam.z += (e.clientY - prev.y) / cam.scale;
      draw();
    } else if (pointers.size === 2) {
      const info = pinchInfo();
      if (lastPinch && info.dist > 0) zoomAt(info.cx, info.cy, info.dist / lastPinch.dist);
      lastPinch = info;
    }
  });

  function endPointer(e) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) lastPinch = null;
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  canvas.addEventListener('dblclick', () => { fitView(); draw(); });

  // ── Экспорт PNG ──
  btnExport.addEventListener('click', () => {
    if (!scene) return;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    const factor = 2;
    const out = document.createElement('canvas');
    out.width = Math.round(W * factor);
    out.height = Math.round(H * factor);
    const g = out.getContext('2d');
    renderScene(g, out.width, out.height, { s: cam.s, z: cam.z, scale: cam.scale * factor }, true);

    const name = scene.well.num != null && scene.well.num !== '' ? scene.well.num : 'well';
    const a = document.createElement('a');
    a.href = out.toDataURL('image/png');
    a.download = `section_${name}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  });

  // ── События UI ──
  selWell.addEventListener('change', () => rebuild(true));
  selFact.addEventListener('change', () => rebuild(true));
  selProj.addEventListener('change', () => rebuild(true));
  inpHalf.addEventListener('change', () => rebuild(true));

  function stepWell(delta) {
    if (!ctx || !ctx.wells.length) return;
    const n = ctx.wells.length;
    selWell.selectedIndex = (selWell.selectedIndex + delta + n) % n;
    rebuild(true);
  }
  btnPrev.addEventListener('click', () => stepWell(-1));
  btnNext.addEventListener('click', () => stepWell(1));
  btnFit.addEventListener('click', () => { fitView(); draw(); });

  function close() { modal.hidden = true; }
  btnClose.addEventListener('click', close);
  backdrop.addEventListener('click', close);

  if ('ResizeObserver' in window) {
    const ro = new ResizeObserver(() => { if (!modal.hidden) resize(); });
    ro.observe(wrap);
  }

  // ── Открытие ──
  function open(context) {
    ctx = context;
    fitted = false;
    populateDtms();
    populateWells();
    modal.hidden = false;
    requestAnimationFrame(() => { resize(); rebuild(true); });
  }

  return { open, close };
}
