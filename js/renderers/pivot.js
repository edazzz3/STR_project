// Выбор точки вращения в 3D: тап по точке данных или проекция луча на горизонтальную плоскость.
import * as THREE from 'three';

const PICK_RADIUS_PX = 30;

export function createPivot({ canvas, camera, controls, content, getPlaneY }) {
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let picking = false;
  let callback = null;

  function screenToNDC(cx, cy) {
    const r = canvas.getBoundingClientRect();
    ndc.x = ((cx - r.left) / r.width) * 2 - 1;
    ndc.y = -((cy - r.top) / r.height) * 2 + 1;
  }

  // Переиспользуемая матрица view-projection: не аллоцируем на каждый тап.
  const _vpMatrix = new THREE.Matrix4();

  /**
   * Ищет ближайшую точку данных по ЭКРАННОМУ расстоянию (в пикселях).
   * Реализовано без аллокаций: матрица считается один раз, координаты читаются
   * напрямую из плоского массива position, Vector3 создаётся только при попадании.
   */
  function findNearestDataPoint(cx, cy) {
    const rect = canvas.getBoundingClientRect();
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

    content.traverse(o => {
      if (!o.isPoints || !o.geometry || !o.geometry.attributes.position) return;
      const arr = o.geometry.attributes.position.array;
      for (let i = 0; i < arr.length; i += 3) {
        const x = arr[i], y = arr[i + 1], z = arr[i + 2];
        const w = e3 * x + e7 * y + e11 * z + e15;
        if (w <= 0) continue; // за камерой
        const invW = 1 / w;
        const ndcZ = (e2 * x + e6 * y + e10 * z + e14) * invW;
        if (ndcZ < -1 || ndcZ > 1) continue;
        const sx = ((e0 * x + e4 * y + e8 * z + e12) * invW * 0.5 + 0.5) * rect.width + rect.left;
        const dx = sx - cx;
        if (dx > PICK_RADIUS_PX || dx < -PICK_RADIUS_PX) continue; // отсекаем до расчёта sy
        const sy = (-(e1 * x + e5 * y + e9 * z + e13) * invW * 0.5 + 0.5) * rect.height + rect.top;
        const dy = sy - cy;
        if (dy > PICK_RADIUS_PX || dy < -PICK_RADIUS_PX) continue;
        const dSq = dx * dx + dy * dy;
        if (dSq < bestDSq) {
          bestDSq = dSq;
          bestX = x; bestY = y; bestZ = z;
          found = true;
        }
      }
    });

    // Единственная аллокация Vector3 — только если точка нашлась.
    return found ? new THREE.Vector3(bestX, bestY, bestZ) : null;
  }

  function pickAt(cx, cy) {
    let pivot = findNearestDataPoint(cx, cy);

    if (!pivot) {
      // Не попали в точку — проекция луча на плоскость Y = getPlaneY()
      screenToNDC(cx, cy);
      raycaster.setFromCamera(ndc, camera);
      const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -getPlaneY());
      const hit = new THREE.Vector3();
      if (raycaster.ray.intersectPlane(plane, hit)) pivot = hit;
    }

    if (!pivot) {
      callback && callback(false, 'Точка вращения не выбрана');
      finish();
      return;
    }

    // Сдвигаем и target, и камеру на одну и ту же дельту — дистанция сохраняется,
    // скорость вращения не «прыгает».
    const delta = new THREE.Vector3().subVectors(pivot, controls.target);
    controls.target.copy(pivot);
    camera.position.add(delta);
    controls.update();
    callback && callback(true, '');
    finish();
  }

  function start(cb) {
    picking = true;
    callback = cb;
    controls.enabled = false;
    canvas.style.cursor = 'crosshair';
  }

  function finish() {
    picking = false;
    controls.enabled = true;
    canvas.style.cursor = '';
  }

  function cancel() {
    if (!picking) return;
    finish();
    callback = null;
  }

  function reset() {
    controls.target.set(0, 0, 0);
    controls.update();
  }

  canvas.addEventListener('pointerdown', e => {
    if (!picking || e.button !== 0) return;
    e.preventDefault();
    pickAt(e.clientX, e.clientY);
  });

  return {
    start, cancel, reset,
    isPicking: () => picking,
  };
}