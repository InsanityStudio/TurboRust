/**
 * High-throughput pipelined parallel costume decoder backed by `turborust-core`.
 *
 * Key optimizations:
 * 1. Main-process asset buffer cache (`decodeCachedCostumesFast`): avoids copying
 *    tens of megabytes of raw costume bytes back from renderer -> main over IPC.
 * 2. Request deduplication by MD5/assetId: shared costumes across sprites decode once.
 * 3. Parallel 64-item batches with up to 4 batches in flight: saturates Rust `rayon`
 *    worker threads without starving on IPC round-trips.
 * 4. Throttled `requestAnimationFrame` paint yield (~50ms): eliminates the 15.6ms
 *    Windows `setTimeout(0)` per-batch sleep tax while keeping the live
 *    "Loading assets (X/Y) ..." progress bar smooth.
 */

const BITMAP_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
const BATCH_SIZE = 24;
const MAX_BATCH_INPUT_BYTES = 1.5 * 1024 * 1024;
const MAX_IN_FLIGHT_BATCHES = 2;
const PAINT_YIELD_INTERVAL_MS = 50;

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

/** Keys currently resident in the Electron main process `loadedAssetBuffers` map (`key -> byteLength`). */
const mainCachedKeys = new Map();

/** Active zero-copy `turborust-asset://` protocol session ID for the current loaded project. */
let currentSessionId = null;

/** Header-probed dimensions from `turborust-core::load_sb3_fast` (`key -> {width, height}`). */
const probedDimensions = new Map();

/** Active costume assetIds (visible on frame 0) that should decode eagerly even in lazy mode. */
const activeCostumeKeys = new Set();

/** Threshold above which off-screen bitmap costumes stream lazily on demand. */
const LAZY_COSTUME_THRESHOLD = 48;
let lazyCostumeModeActive = false;

/**
 * In-flight / short-lived dedupe map for the current project load (`key -> Promise<decoded|null>`).
 * Prevents decoding the exact same costume MD5 multiple times across sprites.
 */
const inflightByKey = new Map();

/**
 * Short-lived handoff map from `loadVector_` -> `SVGSkin.setSVG`.
 * @type {Map<string, {width: number, height: number, rgba: Uint8ClampedArray, scale: number, hasViewBox: boolean, viewBoxX: number, viewBoxY: number, viewBoxWidth: number, viewBoxHeight: number}>}
 */
const oneShotSvgCache = new Map();

/** @type {Array<{id: string, cacheKey: string|null, format: string, data: Uint8Array|null, scale?: number, resolve: (val: any) => void}>} */
const pendingQueue = [];
let flushScheduled = false;
let inFlightBatches = 0;
let nextRequestId = 1;
let lastPaintYieldTime = 0;

const isFastCostumeDecodeAvailable = () => {
  try {
    return (
      typeof EditorPreload !== 'undefined' &&
      typeof EditorPreload.decodeCostumesFast === 'function' &&
      typeof EditorPreload.isNativeCoreAvailable === 'function' &&
      EditorPreload.isNativeCoreAvailable()
    );
  } catch (e) {
    return false;
  }
};

const hasCachedDecodeIpc = () => {
  try {
    return (
      typeof EditorPreload !== 'undefined' &&
      typeof EditorPreload.decodeCachedCostumesFast === 'function'
    );
  } catch (e) {
    return false;
  }
};

/**
 * Edge-case SVG features (or `<text>` that may reference Scratch's bundled web fonts)
 * use the browser SVG renderer so visual output stays 100% faithful.
 * @param {string} svgText
 * @returns {boolean}
 */
const svgNeedsBrowserFallback = (svgText) => {
  const lower = svgText.toLowerCase();
  return (
    lower.includes('<foreignobject') ||
    lower.includes('<text') ||
    lower.includes('<script') ||
    lower.includes('<animate') ||
    lower.includes('@font-face')
  );
};

/**
 * Record asset keys that the main process cached during `load-sb3-fast` so we can
 * request Rust decoding by key without re-sending raw file bytes over IPC, plus
 * record the `turborust-asset://` session ID and header-probed dimensions.
 * @param {Array<{filename: string, md5?: string, data?: Uint8Array, byteLength?: number, width?: number, height?: number}>} assets
 * @param {{sessionId?: string|null, activeKeys?: Set<string>|null}} [opts]
 */
const registerMainCachedAssets = (assets, opts = {}) => {
  mainCachedKeys.clear();
  probedDimensions.clear();
  activeCostumeKeys.clear();
  inflightByKey.clear();
  oneShotSvgCache.clear();
  currentSessionId = opts && opts.sessionId ? opts.sessionId : null;
  if (opts && opts.activeKeys) {
    for (const k of opts.activeKeys) {
      activeCostumeKeys.add(k);
    }
  }
  lastPaintYieldTime = typeof performance !== 'undefined' ? performance.now() : 0;

  let bitmapCount = 0;
  if (Array.isArray(assets)) {
    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      const len = asset
        ? (asset.data ? asset.data.byteLength : (asset.byteLength || 0))
        : 0;
      const w = asset && asset.width > 0 ? asset.width : 0;
      const h = asset && asset.height > 0 ? asset.height : 0;
      const dims = (w > 0 && h > 0) ? {width: w, height: h} : null;

      if (asset && asset.md5) {
        mainCachedKeys.set(asset.md5, len);
        if (dims) probedDimensions.set(asset.md5, dims);
      }
      if (asset && asset.filename) {
        const baseName = asset.filename.split('/').pop();
        mainCachedKeys.set(baseName, len);
        if (dims) probedDimensions.set(baseName, dims);
        const dotIdx = baseName.lastIndexOf('.');
        if (dotIdx > 0) {
          const nameId = baseName.slice(0, dotIdx);
          const ext = baseName.slice(dotIdx + 1).toLowerCase();
          if (BITMAP_FORMATS.has(ext)) {
            bitmapCount++;
          }
          mainCachedKeys.set(nameId, len);
          if (dims) probedDimensions.set(nameId, dims);
        }
      }
    }
  }
  lazyCostumeModeActive = Boolean(currentSessionId && bitmapCount >= LAZY_COSTUME_THRESHOLD);
};

const isMainCachedAsset = (key) => Boolean(key && mainCachedKeys.has(key));
const getAssetSessionId = () => currentSessionId;
const getProbedDimensions = (key) => (key ? probedDimensions.get(key) || null : null);
const isLazyCostumeMode = () => lazyCostumeModeActive;
const isActiveCostumeKey = (key) => Boolean(key && activeCostumeKeys.has(key));

/**
 * Decode a single bitmap or SVG directly via the zero-copy `turborust-asset://rgba/...` stream.
 * Bypasses Electron Mojo IPC structured-clone copying completely.
 */
const decodeCostumeViaProtocol = async (cacheKey, format, scale = 1) => {
  if (!currentSessionId || !cacheKey || typeof fetch !== 'function') {
    return null;
  }
  try {
    const url = `turborust-asset://rgba/${encodeURIComponent(currentSessionId)}/${encodeURIComponent(cacheKey)}?fmt=${encodeURIComponent(format || 'png')}&scale=${encodeURIComponent(String(scale || 1))}`;
    const res = await fetch(url);
    if (!res.ok) {
      return null;
    }
    const width = Number(res.headers.get('x-tr-width')) || 0;
    const height = Number(res.headers.get('x-tr-height')) || 0;
    if (!width || !height) {
      return null;
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength !== width * height * 4) {
      return null;
    }
    let hasViewBox = false;
    let viewBoxX = 0;
    let viewBoxY = 0;
    let viewBoxWidth = 0;
    let viewBoxHeight = 0;
    const vb = res.headers.get('x-tr-viewbox');
    if (vb) {
      const parts = vb.split(',').map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite)) {
        hasViewBox = true;
        [viewBoxX, viewBoxY, viewBoxWidth, viewBoxHeight] = parts;
      }
    }
    return {
      width,
      height,
      rgba: new Uint8ClampedArray(buf),
      scale: scale || 1,
      hasViewBox,
      viewBoxX,
      viewBoxY,
      viewBoxWidth,
      viewBoxHeight
    };
  } catch (_) {
    return null;
  }
};

/**
 * Decode any sound (including 100+ MiB multi-minute MP3s!) via Rust `symphonia` over the
 * zero-copy `turborust-asset://pcm/...` binary stream — zero Mojo IPC message-size ceiling.
 */
const decodeSoundViaProtocol = async (cacheKey, format) => {
  if (!currentSessionId || !cacheKey || typeof fetch !== 'function') {
    return null;
  }
  try {
    const url = `turborust-asset://pcm/${encodeURIComponent(currentSessionId)}/${encodeURIComponent(cacheKey)}?fmt=${encodeURIComponent(format || 'mp3')}`;
    const res = await fetch(url);
    if (!res.ok) {
      return null;
    }
    const sampleRate = Number(res.headers.get('x-tr-samplerate')) || 0;
    const channels = Number(res.headers.get('x-tr-channels')) || 0;
    const frames = Number(res.headers.get('x-tr-frames')) || 0;
    if (!sampleRate || !channels || !frames) {
      return null;
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength < channels * frames * 4) {
      return null;
    }
    return {
      sampleRate,
      channels,
      frames,
      pcm: new Uint8Array(buf)
    };
  } catch (_) {
    return null;
  }
};

const clearCostumeCaches = () => {
  // Keep `currentSessionId` alive so lazy BitmapSkins can hydrate on-demand via `turborust-asset://`
  // until the next project replaces the session. Clear only transient load-time maps.
  mainCachedKeys.clear();
  probedDimensions.clear();
  activeCostumeKeys.clear();
  lazyCostumeModeActive = false;
  inflightByKey.clear();
  oneShotSvgCache.clear();
  if (typeof EditorPreload !== 'undefined' && typeof EditorPreload.clearCachedAssets === 'function') {
    EditorPreload.clearCachedAssets().catch(() => {});
  }
};

const maybeYieldToPaint = () => {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (now - lastPaintYieldTime < PAINT_YIELD_INTERVAL_MS) {
    return Promise.resolve();
  }
  lastPaintYieldTime = now;
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
};

const pumpQueue = () => {
  flushScheduled = false;
  while (inFlightBatches < MAX_IN_FLIGHT_BATCHES && pendingQueue.length > 0) {
    const batch = [];
    let batchBytes = 0;
    while (pendingQueue.length > 0 && batch.length < BATCH_SIZE) {
      const next = pendingQueue[0];
      const nextBytes = next.approxBytes || 0;
      if (batch.length > 0 && batchBytes + nextBytes > MAX_BATCH_INPUT_BYTES) {
        break;
      }
      batch.push(pendingQueue.shift());
      batchBytes += nextBytes;
    }
    inFlightBatches++;
    runBatch(batch);
  }
};

const schedulePump = () => {
  if (!flushScheduled) {
    flushScheduled = true;
    Promise.resolve().then(pumpQueue);
  }
};

const runBatch = async (batch) => {
  try {
    const useCachedIpc = hasCachedDecodeIpc();
    let results;

    if (useCachedIpc) {
      const payload = batch.map((req) => (
        req.cacheKey && mainCachedKeys.has(req.cacheKey)
          ? {
            assetId: req.id,
            cacheKey: req.cacheKey,
            format: req.format,
            scale: req.scale
          }
          : {
            assetId: req.id,
            cacheKey: null,
            format: req.format,
            data: req.data,
            scale: req.scale
          }
      ));
      results = await EditorPreload.decodeCachedCostumesFast(payload);
    } else {
      const payload = batch.map((req) => ({
        assetId: req.id,
        format: req.format,
        data: req.data,
        scale: req.scale
      }));
      results = await EditorPreload.decodeCostumesFast(payload);
    }

    if (!Array.isArray(results)) {
      for (let i = 0; i < batch.length; i++) {
        batch[i].resolve(null);
      }
      return;
    }

    const byId = new Map();
    for (let i = 0; i < results.length; i++) {
      const res = results[i];
      if (res && res.assetId) {
        byId.set(res.assetId, res);
      }
    }

    for (let i = 0; i < batch.length; i++) {
      const req = batch[i];
      const res = byId.get(req.id);
      if (
        res &&
        !res.error &&
        res.width > 0 &&
        res.height > 0 &&
        res.rgba &&
        res.rgba.byteLength === res.width * res.height * 4
      ) {
        req.resolve({
          width: res.width,
          height: res.height,
          rgba: new Uint8ClampedArray(res.rgba.buffer, res.rgba.byteOffset, res.rgba.byteLength),
          scale: req.scale || 1,
          hasViewBox: !!res.hasViewBox,
          viewBoxX: res.viewBoxX || 0,
          viewBoxY: res.viewBoxY || 0,
          viewBoxWidth: res.viewBoxWidth || 0,
          viewBoxHeight: res.viewBoxHeight || 0
        });
      } else {
        req.resolve(null);
      }
    }
  } catch (err) {
    for (let i = 0; i < batch.length; i++) {
      batch[i].resolve(null);
    }
  } finally {
    await maybeYieldToPaint();
    inFlightBatches--;
    if (pendingQueue.length > 0) {
      schedulePump();
    }
  }
};

const enqueueDecode = (cacheKey, format, dataProvider, scale) => {
  if (!isFastCostumeDecodeAvailable()) {
    return Promise.resolve(null);
  }

  const dedupeKey = cacheKey ? `${format}:${scale || 1}:${cacheKey}` : null;
  if (dedupeKey && inflightByKey.has(dedupeKey)) {
    return inflightByKey.get(dedupeKey);
  }

  const hasMainCache = !!(cacheKey && mainCachedKeys.has(cacheKey) && hasCachedDecodeIpc());
  const data = hasMainCache ? null : dataProvider();
  if (!hasMainCache && !data) {
    return Promise.resolve(null);
  }
  const approxBytes = hasMainCache
    ? (mainCachedKeys.get(cacheKey) || 0)
    : (data ? data.byteLength : 0);

  const promise = new Promise((resolve) => {
    pendingQueue.push({
      id: `c${nextRequestId++}`,
      cacheKey: hasMainCache ? cacheKey : null,
      format,
      data,
      approxBytes,
      scale,
      resolve
    });
    schedulePump();
  });

  if (dedupeKey) {
    inflightByKey.set(dedupeKey, promise);
    // Release settled RGBA8 buffers immediately so huge 3,500+ costume projects don't retain hundreds of MiB
    const cleanup = () => {
      if (inflightByKey.get(dedupeKey) === promise) {
        inflightByKey.delete(dedupeKey);
      }
    };
    promise.then(cleanup, cleanup);
  }
  return promise;
};

/**
 * Decode a bitmap costume via the pipelined Rust parallel batcher.
 * @param {object} asset scratch-storage Asset
 */
const decodeSingleBitmapFast = (asset) => {
  if (!asset || !asset.data || !isFastCostumeDecodeAvailable()) {
    return Promise.resolve(null);
  }
  const format = String(asset.dataFormat || '').toLowerCase();
  if (!BITMAP_FORMATS.has(format)) {
    return Promise.resolve(null);
  }
  const cacheKey = asset.assetId || null;
  return enqueueDecode(
    cacheKey,
    format,
    () => (asset.data instanceof Uint8Array ? asset.data : new Uint8Array(asset.data)),
    undefined
  );
};

/**
 * Rasterize an eligible SVG costume via the pipelined Rust (`resvg`) batcher and stash
 * the resulting RGBA8 buffer + viewBox metrics for immediate consumption by `SVGSkin.setSVG`.
 * @param {string} svgText
 * @param {string|null} assetId
 * @param {number} [scale=1]
 */
const predecodeSingleSvgFast = async (svgText, assetId = null, scale = 1) => {
  if (
    typeof svgText !== 'string' ||
    !isFastCostumeDecodeAvailable() ||
    svgNeedsBrowserFallback(svgText)
  ) {
    return false;
  }
  const decoded = await enqueueDecode(
    assetId,
    'svg',
    () => (textEncoder ? textEncoder.encode(svgText) : null),
    scale
  );
  if (!decoded) {
    return false;
  }
  if (oneShotSvgCache.size > 512) {
    const oldest = oneShotSvgCache.keys().next().value;
    if (oldest !== undefined) {
      oneShotSvgCache.delete(oldest);
    }
  }
  oneShotSvgCache.set(svgText, decoded);
  return true;
};

/**
 * Consume a pre-rasterized SVG buffer prepared by `predecodeSingleSvgFast`.
 * @param {string} svgText
 */
const consumeDecodedSvg = (svgText) => {
  if (typeof svgText !== 'string') {
    return null;
  }
  const entry = oneShotSvgCache.get(svgText) || null;
  if (entry) {
    oneShotSvgCache.delete(svgText);
  }
  return entry;
};

export {
  registerMainCachedAssets,
  isMainCachedAsset,
  getAssetSessionId,
  getProbedDimensions,
  isLazyCostumeMode,
  isActiveCostumeKey,
  decodeCostumeViaProtocol,
  decodeSoundViaProtocol,
  clearCostumeCaches,
  decodeSingleBitmapFast,
  predecodeSingleSvgFast,
  consumeDecodedSvg,
  svgNeedsBrowserFallback,
  isFastCostumeDecodeAvailable
};
