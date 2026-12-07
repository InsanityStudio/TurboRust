import {CollisionStore, SpatialGrid, compute_transforms_batch as wasmComputeTransformsBatch} from '../../../wasm/pkg/turborust_wasm.js';
import {initWasmLists, isWasmReady, syncAllViewsAfterJit} from './turborust-wasm-lists.js';

/** @type {CollisionStore | null} */
let collisionStore = null;
/** @type {SpatialGrid | null} */
let spatialGrid = null;
let lastGridBuildTime = 0;
let lastGridCandidateRef = null;
let lastGridCandidateLen = -1;

/**
 * Tracks the last RGBA Uint8ClampedArray reference uploaded per skinId so we
 * only re-pack a skin's alpha/color mask when its Silhouette actually changes.
 * @type {Map<number, Uint8ClampedArray>}
 */
const syncedColorDataBySkin = new Map();
const syncedFullColorBySkin = new Map();

const ensureCollisionStore = () => {
    if (collisionStore) return collisionStore;
    if (!isWasmReady()) {
        initWasmLists();
        return null;
    }
    try {
        collisionStore = new CollisionStore();
        syncAllViewsAfterJit();
        return collisionStore;
    } catch (_) {
        return null;
    }
};

const ensureSpatialGrid = () => {
    if (spatialGrid) return spatialGrid;
    if (!isWasmReady()) {
        initWasmLists();
        return null;
    }
    try {
        spatialGrid = new SpatialGrid();
        syncAllViewsAfterJit();
        return spatialGrid;
    } catch (_) {
        return null;
    }
};

const syncSkinMask = (store, skin, includeColor) => {
    if (!skin || !skin._silhouette) return false;
    const sil = skin._silhouette;
    if (sil._lazyData) {
        sil.unlazy();
    }
    const colorData = sil._colorData;
    const width = sil._width;
    const height = sil._height;
    if (!colorData || width <= 0 || height <= 0) {
        return false;
    }
    const skinId = skin._id;
    if (includeColor) {
        if (syncedFullColorBySkin.get(skinId) === colorData && store.has_color_mask(skinId)) {
            return true;
        }
        const u8 = new Uint8Array(colorData.buffer, colorData.byteOffset, colorData.byteLength);
        const ok = store.register_color_mask(skinId, width, height, u8);
        syncAllViewsAfterJit();
        if (ok) {
            syncedColorDataBySkin.set(skinId, colorData);
            syncedFullColorBySkin.set(skinId, colorData);
        }
        return ok;
    }
    if (syncedColorDataBySkin.get(skinId) === colorData && store.has_mask(skinId)) {
        return true;
    }
    const u8 = new Uint8Array(colorData.buffer, colorData.byteOffset, colorData.byteLength);
    const ok = store.register_mask(skinId, width, height, u8);
    syncAllViewsAfterJit();
    if (ok) {
        syncedColorDataBySkin.set(skinId, colorData);
    }
    return ok;
};

const canUseFastAffine = (drawable) => {
    if (!drawable || !drawable.skin || drawable.enabledEffects !== 0) {
        return false;
    }
    const m = drawable._inverseMatrix;
    if (!m || m[3] !== 0 || m[7] !== 0 || m[15] !== 1) {
        return false;
    }
    return Boolean(drawable.skin._silhouette);
};

let gridIdsBuf = new Int32Array(256);
let gridAabbsBuf = new Float32Array(256 * 4);
let txParamsBuf = new Float32Array(256 * 9);
let txMatsBuf = new Float32Array(256 * 16);
let txAabbsBuf = new Float32Array(256 * 4);
/** @type {Array<any>} */
const txDirtyDrawables = [];

const ensureGridScratch = (count) => {
    if (count > gridIdsBuf.length) {
        const cap = Math.max(count, gridIdsBuf.length * 2);
        gridIdsBuf = new Int32Array(cap);
        gridAabbsBuf = new Float32Array(cap * 4);
    }
};

const ensureTxScratch = (count) => {
    if (count > txDirtyDrawables.length && count * 9 > txParamsBuf.length) {
        const cap = Math.max(count, (txParamsBuf.length / 9) * 2);
        txParamsBuf = new Float32Array(cap * 9);
        txMatsBuf = new Float32Array(cap * 16);
        txAabbsBuf = new Float32Array(cap * 4);
    }
};

/**
 * Batch-compute 4x4 WebGL model matrices in Rust WASM (`compute_transforms_batch`)
 * for dirty drawables before rendering a clone-heavy frame.
 *
 * @param {Array<number>} drawableIDs
 * @param {Array<*>} allDrawables
 */
export const batchUpdateDirtyTransformsWasm = (drawableIDs, allDrawables) => {
    if (!drawableIDs || drawableIDs.length < 16 || !isWasmReady() || typeof wasmComputeTransformsBatch !== 'function') {
        return;
    }
    txDirtyDrawables.length = 0;
    const len = drawableIDs.length;
    ensureTxScratch(len);
    let count = 0;
    for (let i = 0; i < len; i++) {
        const d = allDrawables[drawableIDs[i]];
        if (
            !d ||
            !d._transformDirty ||
            !d._visible ||
            !d.skin ||
            !d._matrix ||
            !d._uniforms ||
            d._uniforms.u_modelMatrix !== d._matrix ||
            !d._position ||
            !d._scale ||
            typeof d._direction !== 'number'
        ) {
            continue;
        }
        const size = d.skin.size;
        const rotCenter = d.skin.rotationCenter;
        if (!size || !rotCenter || size[0] <= 0 || size[1] <= 0) {
            continue;
        }
        const p = count * 9;
        txParamsBuf[p] = d._position[0];
        txParamsBuf[p + 1] = d._position[1];
        txParamsBuf[p + 2] = d._direction;
        txParamsBuf[p + 3] = d._scale[0];
        txParamsBuf[p + 4] = d._scale[1];
        txParamsBuf[p + 5] = rotCenter[0];
        txParamsBuf[p + 6] = rotCenter[1];
        txParamsBuf[p + 7] = size[0];
        txParamsBuf[p + 8] = size[1];
        txDirtyDrawables.push(d);
        count++;
    }
    if (count < 8) {
        txDirtyDrawables.length = 0;
        return;
    }
    wasmComputeTransformsBatch(
        count,
        txParamsBuf.subarray(0, count * 9),
        txMatsBuf.subarray(0, count * 16),
        txAabbsBuf.subarray(0, count * 4)
    );
    for (let i = 0; i < count; i++) {
        const d = txDirtyDrawables[i];
        const m = d._matrix;
        const mo = i * 16;
        for (let k = 0; k < 16; k++) {
            m[k] = txMatsBuf[mo + k];
        }
        d._transformDirty = false;
    }
    txDirtyDrawables.length = 0;
};

/**
 * Use the WASM uniform 2D SpatialGrid to narrow candidate drawable IDs in O(1)
 * cell lookups for clone-heavy scenes (>= 24 candidates).
 *
 * @param {number} drawableID
 * @param {Array<number>} candidateIDs
 * @param {Array<*>} allDrawables
 * @param {*} bounds Rectangle `{left, right, bottom, top}`
 * @param {boolean} allowPrivateSkinAccess
 * @param {Function} TextBubbleSkin
 * @returns {Int32Array|null}
 */
export const queryWasmSpatialCandidates = (
    drawableID,
    candidateIDs,
    allDrawables,
    bounds,
    allowPrivateSkinAccess,
    TextBubbleSkin
) => {
    if (!candidateIDs || candidateIDs.length < 24 || !bounds) {
        return null;
    }
    const grid = ensureSpatialGrid();
    if (!grid) {
        return null;
    }
    // Reuse the built SpatialGrid within the same render tick (< 2ms) when candidate list hasn't changed,
    // avoiding O(N^2) grid rebuilds in 300-clone scenes.
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const needsRebuild = (
        candidateIDs !== lastGridCandidateRef ||
        candidateIDs.length !== lastGridCandidateLen ||
        (now - lastGridBuildTime) > 2.0
    );
    if (needsRebuild) {
        grid.clear();
        const useBatchInsert = typeof grid.insert_batch === 'function';
        if (useBatchInsert) {
            ensureGridScratch(candidateIDs.length);
            let n = 0;
            for (let i = candidateIDs.length - 1; i >= 0; i--) {
                const id = candidateIDs[i];
                const d = allDrawables[id];
                if (!d || !d.skin || !d._visible) continue;
                if (d.skin instanceof TextBubbleSkin) continue;
                if (!allowPrivateSkinAccess && d.skin.private) continue;
                d.updateCPURenderAttributes();
                const fb = d.getFastBounds();
                gridIdsBuf[n] = id;
                const ao = n * 4;
                gridAabbsBuf[ao] = fb.left;
                gridAabbsBuf[ao + 1] = fb.right;
                gridAabbsBuf[ao + 2] = fb.bottom;
                gridAabbsBuf[ao + 3] = fb.top;
                n++;
            }
            if (n > 0) {
                grid.insert_batch(
                    gridIdsBuf.subarray(0, n),
                    gridAabbsBuf.subarray(0, n * 4)
                );
            }
        } else {
            for (let i = candidateIDs.length - 1; i >= 0; i--) {
                const id = candidateIDs[i];
                const d = allDrawables[id];
                if (!d || !d.skin || !d._visible) continue;
                if (d.skin instanceof TextBubbleSkin) continue;
                if (!allowPrivateSkinAccess && d.skin.private) continue;
                d.updateCPURenderAttributes();
                const fb = d.getFastBounds();
                // Always snapToInt BEFORE inserting so 1px edge touches are never missed!
                fb.snapToInt();
                grid.insert(id, fb.left, fb.right, fb.bottom, fb.top);
            }
        }
        lastGridCandidateRef = candidateIDs;
        lastGridCandidateLen = candidateIDs.length;
        lastGridBuildTime = now;
        syncAllViewsAfterJit();
    }
    const res = grid.query(bounds.left, bounds.right, bounds.bottom, bounds.top, drawableID);
    syncAllViewsAfterJit();
    return res;
};

export const computeTransformsBatchWasm = (count, inParams, outMats, outAabbs) => {
    if (!isWasmReady() || typeof wasmComputeTransformsBatch !== 'function') {
        return false;
    }
    wasmComputeTransformsBatch(count, inParams, outMats, outAabbs);
    return true;
};

/**
 * Try pixel-exact Rust Wasm alpha-bitmask collision detection between `drawable`
 * and `candidates`. Returns `true`/`false` if handled by Wasm, or `null` to fall
 * back to scratch-render's vanilla JS collision loop.
 */
export const tryWasmTouchingDrawables = (drawable, candidates) => {
    const store = ensureCollisionStore();
    if (!store || !canUseFastAffine(drawable)) {
        return null;
    }
    for (let i = 0; i < candidates.length; i++) {
        if (!canUseFastAffine(candidates[i].drawable)) {
            return null;
        }
    }

    if (!syncSkinMask(store, drawable.skin, false)) {
        return null;
    }

    const ma = drawable._inverseMatrix;
    const useLinearA = !drawable.skin.useNearest(drawable._scale, drawable);
    const skinIdA = drawable.skin._id;

    for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        const cand = entry.drawable;
        const inter = entry.intersection;
        if (!inter || inter.left > inter.right || inter.bottom > inter.top) {
            continue;
        }
        if (!syncSkinMask(store, cand.skin, false)) {
            return null;
        }
        const mb = cand._inverseMatrix;
        const useLinearB = !cand.skin.useNearest(cand._scale, cand);
        const hit = store.test_touching_affine(
            skinIdA,
            ma[0], ma[1], ma[4], ma[5], ma[12], ma[13],
            useLinearA,
            cand.skin._id,
            mb[0], mb[1], mb[4], mb[5], mb[12], mb[13],
            useLinearB,
            Math.floor(inter.left),
            Math.ceil(inter.right),
            Math.floor(inter.bottom),
            Math.ceil(inter.top)
        );
        if (hit) {
            return true;
        }
    }

    return false;
};

/**
 * Try zero-readPixels Rust WASM quantized RGB554/RGB666 `touching color?` check
 * when all overlapping candidates have no graphic effects and aren't checking the
 * stage background color. Returns `true`/`false` if handled, or `null` to fall back.
 */
export const tryWasmTouchingColor = (drawable, candidates, color3b, mask3b) => {
    const store = ensureCollisionStore();
    if (!store || !candidates || candidates.length === 0 || !canUseFastAffine(drawable)) {
        return null;
    }
    // Only take the fast per-candidate path when candidates are opaque/non-occluding or single candidate
    // (multiple overlapping semi-transparent candidates need full alpha compositing -> JS/GPU fallback).
    if (candidates.length > 4) {
        return null;
    }
    for (let i = 0; i < candidates.length; i++) {
        if (!canUseFastAffine(candidates[i].drawable)) {
            return null;
        }
    }
    const useMask = Boolean(mask3b);
    if (!syncSkinMask(store, drawable.skin, useMask)) {
        return null;
    }

    const ma = drawable._inverseMatrix;
    const useLinearA = !drawable.skin.useNearest(drawable._scale, drawable);
    const skinIdA = drawable.skin._id;
    const mr = useMask ? mask3b[0] : 0;
    const mg = useMask ? mask3b[1] : 0;
    const mbc = useMask ? mask3b[2] : 0;
    const tr = color3b[0];
    const tg = color3b[1];
    const tb = color3b[2];

    for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        const cand = entry.drawable;
        const inter = entry.intersection;
        if (!inter || inter.left > inter.right || inter.bottom > inter.top) {
            continue;
        }
        if (!syncSkinMask(store, cand.skin, true)) {
            return null;
        }
        const mb = cand._inverseMatrix;
        const hit = store.test_touching_color_affine(
            skinIdA,
            ma[0], ma[1], ma[4], ma[5], ma[12], ma[13],
            useLinearA,
            useMask, mr, mg, mbc,
            cand.skin._id,
            mb[0], mb[1], mb[4], mb[5], mb[12], mb[13],
            tr, tg, tb,
            Math.floor(inter.left),
            Math.ceil(inter.right),
            Math.floor(inter.bottom),
            Math.ceil(inter.top)
        );
        if (hit) {
            return true;
        }
    }

    // Only short-circuit on a confirmed exact opaque hit (`true`).
    // Always return `null` on miss so anti-aliased or stage-background-blended edges fall back
    // to Scratch's exact composited color check (never causing false negatives in raycasters!).
    return null;
};

export const evictWasmSkinMask = (skinId) => {
    syncedColorDataBySkin.delete(skinId);
    syncedFullColorBySkin.delete(skinId);
    if (collisionStore) {
        collisionStore.remove_mask(skinId);
    }
};
