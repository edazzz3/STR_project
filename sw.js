// Оффлайн-кеширование: app shell — поштучно (один 404 не ломает весь install).
// Библиотеки three.js и pdf.js лежат локально в vendor/ и тоже кэшируются.
const CACHE = 'str-viewer-v37';
const SHELL = [
  './', './index.html', './manifest.json', './css/style.css',
  './js/app.js', './js/state.js',
  './js/ui/layers.js', './js/ui/fields.js', './js/ui/streams.js', './js/ui/georef.js',
  './js/ui/pdfPages.js', './js/ui/importFiles.js', './js/ui/survey.js',
  './js/ui/section.js',
  './js/surveyStore.js',
  './js/strWriter.js',
  './js/sessionStore.js',
  './js/parsers/strParser.js', './js/parsers/txtParser.js', './js/parsers/pdfOverlay.js',
  './js/parsers/dtmParser.js', './js/parsers/parseWorker.js',
  './js/renderers/render2d.js', './js/renderers/render3d.js', './js/renderers/pivot.js',
  './js/renderers/input.js',
  './js/render2dWebgl.js', './js/ui/planExport.js',
  './js/perfDiag.js',
  // Локальные библиотеки (vendor/)
  './vendor/pdf/pdf.min.js', './vendor/pdf/pdf.worker.min.js',
  './vendor/three/three.module.js',
  './vendor/three/addons/controls/OrbitControls.js',
  './vendor/three/addons/lines/Line2.js',
  './vendor/three/addons/lines/LineSegments2.js',
  './vendor/three/addons/lines/LineMaterial.js',
  './vendor/three/addons/lines/LineGeometry.js',
  './vendor/three/addons/lines/LineSegmentsGeometry.js',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.all(SHELL.map(url => c.add(url).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(hit => {
      const net = fetch(e.request).then(res => {
        if (res && (res.ok || res.type === 'opaque')) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      }).catch(() => hit || new Response('Offline', { status: 503, statusText: 'Offline' }));
      return hit || net;
    })
  );
});