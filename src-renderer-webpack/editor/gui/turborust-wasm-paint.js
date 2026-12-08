import * as wasmMod from '../../../wasm/pkg/turborust_wasm.js';
import {isWasmReady, initWasmLists} from './turborust-wasm-lists.js';

const stats = {
    svgPreprocessed: 0,
    viewBoxExtracted: 0,
    svgHashed: 0,
    floodFills: 0,
    boundsChecks: 0,
    brushStamps: 0,
    dirtyDiffs: 0,
    polylinesSimplified: 0,
    wasmHits: 0,
    jsFallbacks: 0
};

/**
 * Kick off shared WASM initialization if it has not started yet.
 */
export const initWasmPaint = () => {
    try {
        initWasmLists();
    } catch (_) {
        // Ignore; JS fallbacks remain active.
    }
};

const hasWasmFn = name => isWasmReady() && typeof wasmMod[name] === 'function';

/**
 * Single-pass SVG namespace cleanup (`svg:` stripping + root `xmlns` injection).
 * @param {string} svg
 * @returns {string}
 */
export const preprocessSvgFast = svg => {
    if (typeof svg !== 'string' || svg.length === 0) return svg;
    stats.svgPreprocessed++;
    if (hasWasmFn('paint_preprocess_svg')) {
        try {
            stats.wasmHits++;
            return wasmMod.paint_preprocess_svg(svg);
        } catch (_) {
            // Fall through to JS fallback
        }
    }
    stats.jsFallbacks++;
    let out = svg;
    if (out.indexOf('svg:') !== -1) {
        out = out.split(/<\s*svg:/).join('<');
        out = out.split(/<\/\s*svg:/).join('</');
    }
    const svgAttrs = out.match(/<svg [^>]*>/);
    if (svgAttrs && svgAttrs[0].indexOf('xmlns=') === -1) {
        out = out.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
    }
    return out;
};

/**
 * Extract root `<svg viewBox="...">` numbers without DOMParser or full-doc regexes.
 * @param {string} svg
 * @returns {number[] | null}
 */
export const extractSvgViewBoxFast = svg => {
    if (typeof svg !== 'string' || svg.length === 0) return null;
    stats.viewBoxExtracted++;
    if (hasWasmFn('paint_extract_svg_viewbox')) {
        try {
            const vb = wasmMod.paint_extract_svg_viewbox(svg);
            stats.wasmHits++;
            if (vb && vb.length >= 4) {
                return Array.from(vb);
            }
            return null;
        } catch (_) {
            // Fall through to JS fallback
        }
    }
    stats.jsFallbacks++;
    const svgOpenTagMatch = svg.match(/<svg\b[^>]*>/i);
    if (!svgOpenTagMatch) return null;
    const vbMatch = svgOpenTagMatch[0].match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
    if (!vbMatch) return null;
    const parsed = vbMatch[1].trim().split(/[\s,]+/).map(parseFloat);
    return parsed.length >= 4 && !isNaN(parsed[0]) && !isNaN(parsed[1]) ? parsed : null;
};

/**
 * Fast 64-bit hash key (`<hex>:<len>`) for SVG sanitization & costume caches.
 * @param {string} text
 * @returns {string}
 */
export const hashSvgKeyFast = text => {
    if (typeof text !== 'string') return '0:0';
    stats.svgHashed++;
    if (hasWasmFn('paint_hash_str_hex')) {
        try {
            stats.wasmHits++;
            return wasmMod.paint_hash_str_hex(text);
        } catch (_) {
            // Fall through to JS fallback
        }
    }
    stats.jsFallbacks++;
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}:${text.length}`;
};

/**
 * Non-recursive scanline flood fill on an RGBA8 Uint8ClampedArray/Uint8Array in-place.
 * @param {Uint8ClampedArray | Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {number} startX
 * @param {number} startY
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number} a
 * @param {number} [tolerance=0]
 * @returns {boolean}
 */
export const floodFillRgbaFast = (rgba, width, height, startX, startY, r, g, b, a, tolerance = 0) => {
    stats.floodFills++;
    if (hasWasmFn('paint_flood_fill_rgba')) {
        try {
            stats.wasmHits++;
            const u8 = rgba instanceof Uint8Array
                ? rgba
                : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
            return Boolean(wasmMod.paint_flood_fill_rgba(
                u8, width >>> 0, height >>> 0, startX | 0, startY | 0,
                r & 255, g & 255, b & 255, a & 255, tolerance & 255
            ));
        } catch (_) {
            // Fall through to JS fallback
        }
    }
    stats.jsFallbacks++;
    const w = width | 0;
    const h = height | 0;
    const sx = startX | 0;
    const sy = startY | 0;
    if (w <= 0 || h <= 0 || sx < 0 || sy < 0 || sx >= w || sy >= h) return false;
    const seedOff = (sy * w + sx) * 4;
    const sr = rgba[seedOff];
    const sg = rgba[seedOff + 1];
    const sb = rgba[seedOff + 2];
    const sa = rgba[seedOff + 3];
    if (tolerance === 0 && sr === r && sg === g && sb === b && sa === a) return false;
    const visited = new Uint8Array(w * h);
    const stack = [sx, sy];
    let changed = false;
    const matches = idx => {
        const off = idx * 4;
        return Math.abs(rgba[off] - sr) <= tolerance &&
            Math.abs(rgba[off + 1] - sg) <= tolerance &&
            Math.abs(rgba[off + 2] - sb) <= tolerance &&
            Math.abs(rgba[off + 3] - sa) <= tolerance;
    };
    while (stack.length > 0) {
        const y = stack.pop();
        const x = stack.pop();
        const row = y * w;
        const idx = row + x;
        if (visited[idx] || !matches(idx)) continue;
        let left = x;
        while (left > 0 && !visited[row + left - 1] && matches(row + left - 1)) left--;
        let right = x;
        while (right + 1 < w && !visited[row + right + 1] && matches(row + right + 1)) right++;
        let spanUp = false;
        let spanDown = false;
        for (let cx = left; cx <= right; cx++) {
            const cIdx = row + cx;
            visited[cIdx] = 1;
            const off = cIdx * 4;
            if (rgba[off] !== r || rgba[off + 1] !== g || rgba[off + 2] !== b || rgba[off + 3] !== a) {
                rgba[off] = r;
                rgba[off + 1] = g;
                rgba[off + 2] = b;
                rgba[off + 3] = a;
                changed = true;
            }
            if (y > 0) {
                const uIdx = (y - 1) * w + cx;
                const uMatch = !visited[uIdx] && matches(uIdx);
                if (uMatch && !spanUp) {
                    stack.push(cx, y - 1);
                    spanUp = true;
                } else if (!uMatch) {
                    spanUp = false;
                }
            }
            if (y + 1 < h) {
                const dIdx = (y + 1) * w + cx;
                const dMatch = !visited[dIdx] && matches(dIdx);
                if (dMatch && !spanDown) {
                    stack.push(cx, y + 1);
                    spanDown = true;
                } else if (!dMatch) {
                    spanDown = false;
                }
            }
        }
    }
    return changed;
};

/**
 * Find tight non-transparent bounding box `[minX, minY, maxX, maxY]` (inclusive) or `null`.
 * @param {Uint8ClampedArray | Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {number} [alphaThreshold=0]
 * @returns {number[] | null}
 */
export const findTightBoundsRgbaFast = (rgba, width, height, alphaThreshold = 0) => {
    stats.boundsChecks++;
    if (hasWasmFn('paint_find_tight_bounds_rgba')) {
        try {
            stats.wasmHits++;
            const u8 = rgba instanceof Uint8Array
                ? rgba
                : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
            const res = wasmMod.paint_find_tight_bounds_rgba(
                u8, width >>> 0, height >>> 0, alphaThreshold & 255
            );
            return res && res.length === 4 ? [res[0], res[1], res[2], res[3]] : null;
        } catch (_) {
            // Fall through to JS fallback
        }
    }
    stats.jsFallbacks++;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
        const rowOff = y * width * 4;
        for (let x = 0; x < width; x++) {
            if (rgba[rowOff + x * 4 + 3] > alphaThreshold) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                maxY = y;
            }
        }
    }
    return maxX >= minX ? [minX, minY, maxX, maxY] : null;
};

/**
 * Stamp a circular brush or eraser along `(x0, y0) -> (x1, y1)` in-place.
 * Returns inclusive dirty rect `[minX, minY, maxX, maxY]` or `null`.
 */
export const stampBrushRgbaFast = (
    rgba, width, height, x0, y0, x1, y1, radius, r, g, b, a, erase = false
) => {
    stats.brushStamps++;
    if (hasWasmFn('paint_stamp_brush_rgba')) {
        try {
            stats.wasmHits++;
            const u8 = rgba instanceof Uint8Array
                ? rgba
                : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
            const res = wasmMod.paint_stamp_brush_rgba(
                u8, width >>> 0, height >>> 0, x0, y0, x1, y1, radius,
                r & 255, g & 255, b & 255, a & 255, Boolean(erase)
            );
            return res && res.length === 4 ? [res[0], res[1], res[2], res[3]] : null;
        } catch (_) {
            // Fall through
        }
    }
    stats.jsFallbacks++;
    return null;
};

/**
 * Diff two RGBA8 frames and return the inclusive dirty rect `[minX, minY, maxX, maxY]`,
 * or `null` if both frames are identical.
 * @param {Uint8ClampedArray | Uint8Array} prev
 * @param {Uint8ClampedArray | Uint8Array} curr
 * @param {number} width
 * @param {number} height
 * @returns {number[] | null}
 */
export const diffDirtyRectRgbaFast = (prev, curr, width, height) => {
    stats.dirtyDiffs++;
    if (hasWasmFn('paint_diff_dirty_rect_rgba')) {
        try {
            stats.wasmHits++;
            const p8 = prev instanceof Uint8Array
                ? prev
                : new Uint8Array(prev.buffer, prev.byteOffset, prev.byteLength);
            const c8 = curr instanceof Uint8Array
                ? curr
                : new Uint8Array(curr.buffer, curr.byteOffset, curr.byteLength);
            const res = wasmMod.paint_diff_dirty_rect_rgba(p8, c8, width >>> 0, height >>> 0);
            return res && res.length === 4 ? [res[0], res[1], res[2], res[3]] : null;
        } catch (_) {
            // Fall through to JS fallback
        }
    }
    stats.jsFallbacks++;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
        const rowOff = y * width * 4;
        for (let x = 0; x < width; x++) {
            const off = rowOff + x * 4;
            if (prev[off] !== curr[off] ||
                prev[off + 1] !== curr[off + 1] ||
                prev[off + 2] !== curr[off + 2] ||
                prev[off + 3] !== curr[off + 3]) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                maxY = y;
            }
        }
    }
    return maxX >= minX ? [minX, minY, maxX, maxY] : null;
};

/**
 * Simplify a flat `[x0, y0, x1, y1, ...]` polyline with iterative Ramer-Douglas-Peucker in Rust/WASM.
 * @param {Float64Array | number[]} points
 * @param {number} tolerance
 * @returns {Float64Array}
 */
export const simplifyPolylineFast = (points, tolerance) => {
    stats.polylinesSimplified++;
    const arr = points instanceof Float64Array ? points : Float64Array.from(points);
    if (hasWasmFn('paint_simplify_polyline')) {
        try {
            stats.wasmHits++;
            return wasmMod.paint_simplify_polyline(arr, tolerance);
        } catch (_) {
            // Fall through
        }
    }
    stats.jsFallbacks++;
    return arr;
};

/**
 * Create a fast AABB spatial index for vector costume hit-testing and marquee selection.
 */
export const createPaintSpatialIndex = () => {
    if (isWasmReady() && typeof wasmMod.PaintSpatialIndex === 'function') {
        try {
            const idx = new wasmMod.PaintSpatialIndex();
            stats.wasmHits++;
            return {
                isWasm: true,
                clear: () => idx.clear(),
                len: () => idx.len(),
                setItems: (ids, bounds) => idx.set_items(ids, bounds),
                upsert: (id, minX, minY, maxX, maxY) => idx.upsert(id, minX, minY, maxX, maxY),
                hitTestPoint: (x, y, tolerance = 0) => Array.from(idx.hit_test_point(x, y, tolerance)),
                queryRect: (minX, minY, maxX, maxY) => Array.from(idx.query_rect(minX, minY, maxX, maxY)),
                dispose: () => {
                    try {
                        idx.free();
                    } catch (_) {
                        // Ignore
                    }
                }
            };
        } catch (_) {
            // Fall through to JS fallback
        }
    }
    let ids = [];
    let bounds = [];
    return {
        isWasm: false,
        clear () {
            ids = [];
            bounds = [];
        },
        len () {
            return ids.length;
        },
        setItems (newIds, newBounds) {
            ids = Array.from(newIds);
            bounds = Array.from(newBounds);
        },
        upsert (id, minX, minY, maxX, maxY) {
            const pos = ids.indexOf(id);
            if (pos !== -1) {
                const off = pos * 4;
                bounds[off] = minX;
                bounds[off + 1] = minY;
                bounds[off + 2] = maxX;
                bounds[off + 3] = maxY;
            } else {
                ids.push(id);
                bounds.push(minX, minY, maxX, maxY);
            }
        },
        hitTestPoint (x, y, tolerance = 0) {
            const hits = [];
            for (let i = ids.length - 1; i >= 0; i--) {
                const off = i * 4;
                if (x >= bounds[off] - tolerance &&
                    x <= bounds[off + 2] + tolerance &&
                    y >= bounds[off + 1] - tolerance &&
                    y <= bounds[off + 3] + tolerance) {
                    hits.push(ids[i]);
                }
            }
            return hits;
        },
        queryRect (minX, minY, maxX, maxY) {
            const rx0 = Math.min(minX, maxX);
            const rx1 = Math.max(minX, maxX);
            const ry0 = Math.min(minY, maxY);
            const ry1 = Math.max(minY, maxY);
            const hits = [];
            for (let i = 0; i < ids.length; i++) {
                const off = i * 4;
                if (bounds[off + 2] >= rx0 &&
                    bounds[off] <= rx1 &&
                    bounds[off + 3] >= ry0 &&
                    bounds[off + 1] <= ry1) {
                    hits.push(ids[i]);
                }
            }
            return hits;
        },
        dispose () {
            ids = [];
            bounds = [];
        }
    };
};

/**
 * Install a safe, idempotent Rust/WASM pre-simplification fast-path on `paper.Path.prototype.simplify`
 * so long freehand vector brush strokes (many raw linear segments) are pre-decimated in WASM
 * before Paper.js runs its cubic Bezier curve fitter.
 * @param {any} paper
 */
export const installPaperOptimizations = paper => {
    if (!paper || !paper.Path || !paper.Path.prototype) return;
    const proto = paper.Path.prototype;
    if (proto.__turborustSimplifyPatched) return;
    const origSimplify = proto.simplify;
    if (typeof origSimplify !== 'function') return;

    proto.simplify = function turborustSimplify (tolerance) {
        const segs = this && this._segments;
        // Only pre-decimate long open polylines (> 64 raw linear points without Bezier handles).
        if (Array.isArray(segs) && segs.length > 64 && !this._closed && hasWasmFn('paint_simplify_polyline')) {
            let allLinear = true;
            for (let i = 0; i < segs.length; i++) {
                const s = segs[i];
                if ((s._handleIn && (s._handleIn._x !== 0 || s._handleIn._y !== 0)) ||
                    (s._handleOut && (s._handleOut._x !== 0 || s._handleOut._y !== 0))) {
                    allLinear = false;
                    break;
                }
            }
            if (allLinear) {
                const flat = new Float64Array(segs.length * 2);
                for (let i = 0; i < segs.length; i++) {
                    const pt = segs[i]._point;
                    flat[i * 2] = pt._x;
                    flat[i * 2 + 1] = pt._y;
                }
                // Use conservative tolerance (35% of Paper's requested tolerance) so Paper's
                // final Bezier fit stays visually identical while processing far fewer segments.
                const tol = (typeof tolerance === 'number' && tolerance > 0 ? tolerance : 2.5) * 0.35;
                const reduced = simplifyPolylineFast(flat, tol);
                if (reduced && reduced.length >= 4 && reduced.length < flat.length) {
                    const pts = new Array(reduced.length / 2);
                    for (let i = 0; i < pts.length; i++) {
                        pts[i] = [reduced[i * 2], reduced[i * 2 + 1]];
                    }
                    this.removeSegments();
                    this.addSegments(pts);
                }
            }
        }
        return origSimplify.apply(this, arguments);
    };
    proto.__turborustSimplifyPatched = true;
};

if (typeof window !== 'undefined') {
    window.__TURBORUST_PAINT__ = {
        getStats: () => ({...stats, wasmReady: isWasmReady()}),
        preprocessSvgFast,
        extractSvgViewBoxFast,
        hashSvgKeyFast,
        floodFillRgbaFast,
        findTightBoundsRgbaFast,
        stampBrushRgbaFast,
        diffDirtyRectRgbaFast,
        simplifyPolylineFast,
        createPaintSpatialIndex
    };
}
