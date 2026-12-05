import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';

import {initSync, FastListStore, CollisionStore} from '../wasm/pkg/turborust_wasm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, '../wasm/pkg/turborust_wasm_bg.wasm');

const wasmBytes = fs.readFileSync(wasmPath);
const wasmExports = initSync({module: wasmBytes});
const wasmMemory = wasmExports.memory;

console.log(`[turborust-wasm] Loaded ${path.basename(wasmPath)} (${(wasmBytes.length / 1024).toFixed(1)} KB)`);

// ---------------------------------------------------------------------------
// 1. Functional correctness tests
// ---------------------------------------------------------------------------
function runCorrectnessTests () {
    const store = new FastListStore();

    assert.equal(store.has_list('missing'), false);
    assert.equal(store.length('missing'), 0);
    assert.equal(store.get_item('missing', 0), undefined);
    assert.equal(store.index_of('missing', 1), -1);
    assert.equal(store.contains('missing', 1), false);

    // String-ID CRUD
    const initial = new Float64Array([10, 20.5, -30.25, 0, 42]);
    store.set_list('physics_x', initial);
    assert.equal(store.has_list('physics_x'), true);
    assert.equal(store.length('physics_x'), 5);
    assert.equal(store.get_item('physics_x', 0), 10);
    assert.equal(store.get_item('physics_x', 2), -30.25);
    assert.equal(store.get_item('physics_x', 5), undefined);

    // Replace
    assert.equal(store.replace_item('physics_x', 1, 99.75), true);
    assert.equal(store.replace_item('physics_x', 99, 1), false);
    assert.equal(store.get_item('physics_x', 1), 99.75);

    // Push
    assert.equal(store.push_item('physics_x', 123.5), 6);
    assert.equal(store.get_item('physics_x', 5), 123.5);

    // Insert (head, middle, tail, OOB)
    assert.equal(store.insert_item('physics_x', 0, -1), true);
    assert.equal(store.insert_item('physics_x', 3, 777), true);
    assert.equal(store.insert_item('physics_x', 8, 888), true);
    assert.equal(store.insert_item('physics_x', 100, 999), false);
    assert.equal(store.length('physics_x'), 9);
    assert.equal(store.get_item('physics_x', 0), -1);
    assert.equal(store.get_item('physics_x', 3), 777);
    assert.equal(store.get_item('physics_x', 8), 888);

    // Delete (head, middle, tail, OOB)
    assert.equal(store.delete_item('physics_x', 0), true);
    assert.equal(store.delete_item('physics_x', 2), true);
    assert.equal(store.delete_item('physics_x', 6), true);
    assert.equal(store.delete_item('physics_x', 50), false);
    assert.equal(store.length('physics_x'), 6);

    // Search (-0 === 0, present, absent)
    assert.equal(store.index_of('physics_x', 42), 4);
    assert.equal(store.index_of('physics_x', -0), 3);
    assert.equal(store.contains('physics_x', 99.75), true);
    assert.equal(store.contains('physics_x', -9999), false);

    // Bulk load & export round-trip
    const bulk = new Float64Array(4096);
    for (let i = 0; i < bulk.length; i++) {
        bulk[i] = Math.sin(i) * 1000;
    }
    store.load_f64_slice('ray_dists', bulk);
    const exported = store.export_f64_slice('ray_dists');
    assert.equal(exported.length, bulk.length);
    for (let i = 0; i < bulk.length; i++) {
        assert.equal(exported[i], bulk[i]);
    }

    // Handle-based fast path parity
    const h = store.get_or_create_handle('ray_dists');
    assert.equal(store.length_by_handle(h), 4096);
    assert.equal(store.get_item_by_handle(h, 1234), bulk[1234]);
    assert.equal(Number.isNaN(store.get_item_by_handle(h, 99999)), true);
    assert.equal(store.replace_item_by_handle(h, 1234, 314159.265), true);
    assert.equal(store.index_of_by_handle(h, 314159.265), 1234);
    assert.equal(store.contains_by_handle(h, 314159.265), true);

    // Clear & remove
    store.clear_list('physics_x');
    assert.equal(store.length('physics_x'), 0);
    assert.equal(store.remove_list('physics_x'), true);
    assert.equal(store.has_list('physics_x'), false);
    assert.equal(store.list_count(), 1);

    store.free();
    console.log('✓ All FastListStore correctness & edge-case tests passed');
}

// ---------------------------------------------------------------------------
// 2. Performance benchmarks (100,000+ elements)
// ---------------------------------------------------------------------------
function scratchJsListFind (arr, item) {
    const itemNumber = +item;
    const itemString = ('' + item).toLowerCase();
    if (itemNumber !== itemNumber) {
        for (let i = 0; i < arr.length; i++) {
            if (arr[i] === item || ('' + arr[i]).toLowerCase() === itemString) return i;
        }
        return -1;
    }
    for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        const n = +v;
        if (n !== n) {
            if (('' + v).toLowerCase() === itemString) return i;
        } else if (n === itemNumber) {
            return i;
        }
    }
    return -1;
}

function fmt (ms) {
    return `${ms.toFixed(2)} ms`;
}

function speedup (jsMs, wasmMs) {
    const ratio = jsMs / Math.max(wasmMs, 0.001);
    return `${ratio.toFixed(2)}x`;
}

function runBenchmarks () {
    const N = 200_000;
    const INSERT_N = 100_000;
    const INSERT_OPS = 2_000;
    const REPLACE_OPS = 200_000;
    const SEARCH_OPS = 500;

    const store = new FastListStore();
    const handle = store.get_or_create_handle('bench_list');

    // Prepare source Float64Array & JS Array
    const srcTyped = new Float64Array(N);
    const jsArr = new Array(N);
    for (let i = 0; i < N; i++) {
        const v = i * 1.5 + 0.25;
        srcTyped[i] = v;
        jsArr[i] = v;
    }

    // --- Benchmark A: Bulk load + export (200,000 elements) ---
    let t0 = performance.now();
    const jsCopy = jsArr.slice();
    const jsBulkMs = performance.now() - t0;

    t0 = performance.now();
    store.load_f64_slice_by_handle(handle, srcTyped);
    const wasmLoadMs = performance.now() - t0;

    t0 = performance.now();
    const exported = store.export_f64_slice_by_handle(handle);
    const wasmExportMs = performance.now() - t0;
    assert.equal(exported.length, N);
    assert.equal(jsCopy.length, N);

    // --- Benchmark B: Replace (200,000 updates) ---
    t0 = performance.now();
    for (let i = 0; i < REPLACE_OPS; i++) {
        jsArr[i] = i * 2.5;
    }
    const jsReplaceMs = performance.now() - t0;

    t0 = performance.now();
    for (let i = 0; i < REPLACE_OPS; i++) {
        store.replace_item_by_handle(handle, i, i * 2.5);
    }
    const wasmReplaceMs = performance.now() - t0;

    // --- Benchmark C: indexOf / contains (500 scans over 200,000 elements) ---
    // Mix hits near end (worst-case scan) and misses
    const queries = new Float64Array(SEARCH_OPS);
    for (let i = 0; i < SEARCH_OPS; i++) {
        queries[i] = (i % 2 === 0) ? (N - 1 - (i % 50)) * 2.5 : -999999.5;
    }

    let jsScratchSum = 0;
    t0 = performance.now();
    for (let i = 0; i < SEARCH_OPS; i++) {
        jsScratchSum += scratchJsListFind(jsArr, queries[i]);
    }
    const jsScratchFindMs = performance.now() - t0;

    let jsNativeSum = 0;
    t0 = performance.now();
    for (let i = 0; i < SEARCH_OPS; i++) {
        jsNativeSum += jsArr.indexOf(queries[i]);
    }
    const jsNativeIndexOfMs = performance.now() - t0;

    let wasmSum = 0;
    t0 = performance.now();
    for (let i = 0; i < SEARCH_OPS; i++) {
        wasmSum += store.index_of_by_handle(handle, queries[i]);
    }
    const wasmIndexOfMs = performance.now() - t0;

    assert.equal(wasmSum, jsScratchSum);
    assert.equal(wasmSum, jsNativeSum);

    // --- Benchmark D: Mid-list insert (2,000 inserts into 100,000-element list) ---
    const jsInsertArr = new Array(INSERT_N);
    const wasmInsertSeed = new Float64Array(INSERT_N);
    for (let i = 0; i < INSERT_N; i++) {
        jsInsertArr[i] = i;
        wasmInsertSeed[i] = i;
    }
    const insertHandle = store.get_or_create_handle('bench_insert');
    store.load_f64_slice_by_handle(insertHandle, wasmInsertSeed);

    t0 = performance.now();
    for (let i = 0; i < INSERT_OPS; i++) {
        jsInsertArr.splice((INSERT_N >> 1) + i, 0, i * 0.5);
    }
    const jsInsertMs = performance.now() - t0;

    t0 = performance.now();
    for (let i = 0; i < INSERT_OPS; i++) {
        store.insert_item_by_handle(insertHandle, (INSERT_N >> 1) + i, i * 0.5);
    }
    const wasmInsertMs = performance.now() - t0;

    assert.equal(store.length_by_handle(insertHandle), jsInsertArr.length);
    assert.equal(store.get_item_by_handle(insertHandle, INSERT_N >> 1), jsInsertArr[INSERT_N >> 1]);

    // --- Benchmark E: Push 200,000 elements from empty ---
    const jsPushArr = [];
    t0 = performance.now();
    for (let i = 0; i < N; i++) {
        jsPushArr.push(i * 0.75);
    }
    const jsPushMs = performance.now() - t0;

    const pushHandle = store.get_or_create_handle('bench_push');
    store.reserve('bench_push', N);
    t0 = performance.now();
    for (let i = 0; i < N; i++) {
        store.push_item_by_handle(pushHandle, i * 0.75);
    }
    const wasmPushMs = performance.now() - t0;
    assert.equal(store.length_by_handle(pushHandle), jsPushArr.length);

    // --- Benchmark F: Direct Zero-Copy Linear-Memory View (Quicksort/Terrain hot loop) ---
    const directStore = new FastListStore();
    const dh = directStore.get_or_create_handle('direct_hot');
    directStore.ensure_capacity_by_handle(dh, N);
    let view = new Float64Array(
        wasmMemory.buffer,
        directStore.get_data_ptr_by_handle(dh),
        directStore.get_capacity_by_handle(dh)
    );
    const jsHot = new Array(N);
    for (let i = 0; i < N; i++) {
        view[i] = i * 1.25;
        jsHot[i] = i * 1.25;
    }

    // Inlined swap/replace loop (2M ops)
    const SWAPS = 1_000_000;
    t0 = performance.now();
    let jsCheck = 0;
    for (let i = 0; i < SWAPS; i++) {
        const a = i % N;
        const b = (N - 1) - a;
        const tmp = jsHot[a];
        jsHot[a] = jsHot[b] + 0.5;
        jsHot[b] = tmp;
        jsCheck += jsHot[a];
    }
    const jsSwapMs = performance.now() - t0;

    t0 = performance.now();
    let wasmCheck = 0;
    for (let i = 0; i < SWAPS; i++) {
        const a = i % N;
        const b = (N - 1) - a;
        const tmp = view[a];
        view[a] = view[b] + 0.5;
        view[b] = tmp;
        wasmCheck += view[a];
    }
    const directSwapMs = performance.now() - t0;
    assert.equal(wasmCheck, jsCheck);

    // Adaptive O(1) Rust hash search after 2nd search (500 scans x 200,000 elements)
    const adaptiveQueries = new Float64Array(SEARCH_OPS);
    for (let i = 0; i < SEARCH_OPS; i++) {
        adaptiveQueries[i] = (i % 2 === 0) ? view[N - 1 - (i % 50)] : -999999.5;
    }
    let adaptiveSum = 0;
    t0 = performance.now();
    for (let i = 0; i < SEARCH_OPS; i++) {
        adaptiveSum += directStore.index_of_synced_by_handle(dh, N, i === 0, adaptiveQueries[i]);
    }
    const adaptiveSearchMs = performance.now() - t0;
    assert.ok(adaptiveSum > 0);
    directStore.free();

    store.free();

    console.log('\n=== TurboRust Wasm List Benchmark (100,000 - 200,000 elements) ===');
    console.log(`Bulk load  (${N.toLocaleString()} f64):   Wasm ${fmt(wasmLoadMs)} | Wasm export ${fmt(wasmExportMs)} | JS Array.slice ${fmt(jsBulkMs)}`);
    console.log(`Push       (${N.toLocaleString()} ops):   Wasm ${fmt(wasmPushMs)} | JS Array.push ${fmt(jsPushMs)}`);
    console.log(`Replace    (${REPLACE_OPS.toLocaleString()} ops):   Wasm ${fmt(wasmReplaceMs)} | JS arr[i]=v ${fmt(jsReplaceMs)}`);
    console.log(`Direct swap(${SWAPS.toLocaleString()} swaps): Zero-Copy Wasm View ${fmt(directSwapMs)} | JS Array ${fmt(jsSwapMs)} (${speedup(jsSwapMs, directSwapMs)} faster)`);
    console.log(`Insert mid (${INSERT_OPS.toLocaleString()} into ${INSERT_N.toLocaleString()}): Wasm ${fmt(wasmInsertMs)} | JS splice ${fmt(jsInsertMs)} (${speedup(jsInsertMs, wasmInsertMs)} faster)`);
    console.log(`indexOf    (${SEARCH_OPS} scans x ${N.toLocaleString()}): Wasm SIMD ${fmt(wasmIndexOfMs)} | Adaptive O(1) Wasm ${fmt(adaptiveSearchMs)} (${speedup(jsScratchFindMs, adaptiveSearchMs)} faster vs Scratch!) | JS indexOf ${fmt(jsNativeIndexOfMs)} | Scratch listFind ${fmt(jsScratchFindMs)}`);
}

function runCollisionTests () {
    const cs = new CollisionStore();
    const W = 128;
    const H = 128;
    const rgbaA = new Uint8Array(W * H * 4);
    const rgbaB = new Uint8Array(W * H * 4);
    // Draw opaque 32x32 square in center of A and B
    for (let y = 48; y < 80; y++) {
        for (let x = 48; x < 80; x++) {
            rgbaA[(y * W + x) * 4 + 3] = 255;
            rgbaB[(y * W + x) * 4 + 3] = 255;
        }
    }
    assert.equal(cs.register_mask(1, W, H, rgbaA), true);
    assert.equal(cs.register_mask(2, W, H, rgbaB), true);

    // Overlapping at origin (scale 1:1, 128x128 centered at (0,0) -> inverse m0=1/128, m5=1/128)
    const inv = 1 / 128;
    assert.equal(
        cs.test_touching_affine(1, inv, 0, 0, inv, 0, 0, false, 2, inv, 0, 0, inv, 0, 0, false, -64, 64, -64, 64),
        true
    );
    // Shifted far apart (no opaque pixel overlap)
    assert.equal(
        cs.test_touching_affine(1, inv, 0, 0, inv, 0, 0, false, 2, inv, 0, 0, inv, 0.4, 0, false, -64, 64, -64, 64),
        false
    );

    // Speed test: 1,000 non-overlapping worst-case 128x128 checks
    const t0 = performance.now();
    let hits = 0;
    for (let i = 0; i < 1000; i++) {
        if (cs.test_touching_affine(1, inv, 0, 0, inv, 0, 0, true, 2, inv, 0, 0, inv, 0.4, 0, true, -64, 64, -64, 64)) {
            hits++;
        }
    }
    const elapsed = performance.now() - t0;
    assert.equal(hits, 0);
    cs.remove_mask(1);
    cs.remove_mask(2);
    cs.free();
    console.log(`✓ CollisionStore 1-bit alpha mask test passed (1,000 x 128x128 checks in ${elapsed.toFixed(2)} ms)`);
}

runCorrectnessTests();
runCollisionTests();
runBenchmarks();
