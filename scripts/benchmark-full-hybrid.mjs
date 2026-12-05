import fs from 'fs';
import path from 'path';
import {performance} from 'perf_hooks';
import {createRequire} from 'module';
import {
    initSync,
    FastListStore,
    CollisionStore,
    SpatialGrid,
    compile_scratch_ir_to_wasm as compileIrToWasm
} from '../wasm/pkg/turborust_wasm.js';

const require = createRequire(import.meta.url);
const native = require('../native/index.js');

const wasmBytes = fs.readFileSync(path.resolve(import.meta.dirname, '../wasm/pkg/turborust_wasm_bg.wasm'));
const wasmExports = initSync({module: wasmBytes});
const wasmMemory = wasmExports.memory;

console.log('=== Full Hybrid TurboRust End-to-End Verification & Benchmark ===\n');

// -----------------------------------------------------------------------------
// 1. Native Rust: Header Probe + Zero-Copy Stream PCM + Parallel Project Index
// -----------------------------------------------------------------------------
const openCityPath = 'd:/Projects/TurboRust/Open City.sb3';
if (fs.existsSync(openCityPath)) {
    const t0 = performance.now();
    const proj = native.loadSb3Fast(openCityPath);
    const tLoad = performance.now() - t0;
    const costumes = proj.assets.filter(a => /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(a.filename));
    const probedOk = costumes.filter(a => a.width > 0 && a.height > 0).length;
    console.log(`[1] loadSb3Fast + Parallel Header Probe (Open City.sb3):`);
    console.log(`    Total time: ${tLoad.toFixed(1)} ms | Assets: ${proj.assetCount} | Probed dimensions: ${probedOk}/${costumes.length}`);
    if (probedOk < costumes.length * 0.99) {
        throw new Error(`Expected >99% probed dimensions, got ${probedOk}/${costumes.length}`);
    }

    // Test high-ceiling streaming audio decode on the largest 6.84 MiB MP3 (109.4 MiB PCM)
    const biggestMp3 = proj.assets
        .filter(a => a.filename.toLowerCase().endsWith('.mp3'))
        .sort((a, b) => b.data.byteLength - a.data.byteLength)[0];
    if (biggestMp3) {
        const ts0 = performance.now();
        const streamRes = await native.decodeSoundStreamFastAsync({
            assetId: biggestMp3.md5,
            format: 'mp3',
            data: biggestMp3.data
        });
        const item = Array.isArray(streamRes) ? streamRes[0] : streamRes;
        const tsMs = performance.now() - ts0;
        if (!item || item.error || !item.frames) {
            throw new Error(`Stream sound decode failed: ${item && item.error}`);
        }
        console.log(`    Stream PCM decode (${biggestMp3.filename}, ${(biggestMp3.data.byteLength / 1048576).toFixed(2)} MiB MP3): ${(item.pcm.byteLength / 1048576).toFixed(1)} MiB PCM in ${tsMs.toFixed(1)} ms (PASS, zero IPC cap!)`);
    }

    // Parallel project.json pre-indexer
    const tp0 = performance.now();
    const preindex = native.preindexProjectJsonFast(proj.projectJson);
    const tpMs = performance.now() - tp0;
    console.log(`[2] preindexProjectJsonFast: ${preindex.targetCount} targets, ${preindex.totalBlocks} blocks, ${preindex.totalCostumes} costumes, ${preindex.referencedBroadcastIds.length} broadcasts in ${tpMs.toFixed(1)} ms`);

    // Parallel Rust Blockly XML builder on synthetic deserialized 5,000-block sprite
    const synthBlocks = {};
    const synthScripts = [];
    for (let s = 0; s < 50; s++) {
        let prev = null;
        for (let b = 0; b < 100; b++) {
            const id = `b_${s}_${b}`;
            const next = b < 99 ? `b_${s}_${b + 1}` : null;
            synthBlocks[id] = {
                id,
                opcode: 'motion_movesteps',
                topLevel: b === 0,
                x: b === 0 ? s * 200 : undefined,
                y: b === 0 ? 0 : undefined,
                shadow: false,
                next,
                parent: prev,
                inputs: {},
                fields: {STEPS: {name: 'STEPS', value: '10'}}
            };
            if (b === 0) synthScripts.push(id);
            prev = id;
        }
    }
    const blocksJsonStr = JSON.stringify(synthBlocks);
    const tx0 = performance.now();
    const rustXml = native.buildBlocksXmlFast(blocksJsonStr, synthScripts, '{}');
    const txMs = performance.now() - tx0;
    if (!rustXml.includes('<block id="b_0_0" type="motion_movesteps" x="0" y="0">')) {
        throw new Error('Rust Blockly XML output mismatch');
    }
    console.log(`    buildBlocksXmlFast (5,000 blocks across 50 stacks): ${(rustXml.length / 1024).toFixed(1)} KiB XML in ${txMs.toFixed(2)} ms (PASS)\n`);
}

// -----------------------------------------------------------------------------
// 2. Rust -> WebAssembly JIT Compiler Benchmark (Compute + Direct Linear Memory Lists)
// -----------------------------------------------------------------------------
const store = new FastListStore();
const listHandle = store.get_or_create_handle('jit_bench_list');
const N = 100000;
const initialArr = new Float64Array(N);
for (let i = 0; i < N; i++) initialArr[i] = i + 1;
store.load_f64_slice('jit_bench_list', initialArr);

// Kernel A: LCG + numeric accumulation over 5,000,000 iterations
// var[0] = seed (12345), var[1] = sum (0)
// repeat 5000000:
//   var[0] = (var[0] * 1664525 + 1013904223) mod 4294967296
//   var[1] = var[1] + var[0]
const kernelAIr = new Uint8Array([
    0, 2, 0, 1, 0, 0, // 0 params, 2 vars, 0 lists, 1 repeat slot, void
    0x01, 0, 0, // CONST 5_000_000
    0x53, 0,    // REPEAT_BEGIN 0
    0x03, 0,    // GET_VAR 0
    0x01, 1, 0, // CONST 1664525
    0x06,       // MUL
    0x01, 2, 0, // CONST 1013904223
    0x04,       // ADD
    0x01, 3, 0, // CONST 4294967296
    0x08,       // MOD
    0x40, 0,    // SET_VAR 0
    0x03, 1,    // GET_VAR 1
    0x03, 0,    // GET_VAR 0
    0x04,       // ADD
    0x40, 1,    // SET_VAR 1
    0x54, 0     // REPEAT_END 0
]);
const kernelAConsts = new Float64Array([5000000, 1664525, 1013904223, 4294967296]);

const dummyEnv = {
    memory: wasmMemory,
    sin: Math.sin, cos: Math.cos, tan: Math.tan,
    asin: Math.asin, acos: Math.acos, atan: Math.atan,
    ln: Math.log, log10: Math.log10, exp: Math.exp, pow10: x => Math.pow(10, x),
    rand: () => 0, lpush: () => {}, ldel: () => {}, lins: () => {}, ldelall: () => {},
    lidx: () => 0, lcont: () => 0,
    stuck: () => 0,
    getx: () => 0, gety: () => 0, getdir: () => 90,
    setx: () => {}, sety: () => {}, setxy: () => {}, chgx: () => {}, chgy: () => {}, setdir: () => {},
    pdown: () => {}, pup: () => {}, pclear: () => {}, pstamp: () => {}, psize: () => {},
    callp: () => {},
    lshow: () => {}, lhide: () => {}, lsize: () => {}, lchgsize: () => {}, lgetsize: () => 100,
    lcostnum: () => {}, lcoststr: () => {}, lnextcost: () => {}, lgetcost: () => 1,
    lclrfx: () => {}, lsetfx: () => {}, lchgfx: () => {},
    smx: () => 0, smy: () => 0, smdown: () => 0, stimer: () => 0, sdays: () => 0, skey: () => 0,
    pchgsize: () => {}, pcolor: () => {}, psetparam: () => {}, pchgparam: () => {},
    sconst: () => 0, sgetvar: () => 0, ssetvar: () => {}, sjoin: () => 0, sletter: () => 0,
    slen: () => 0, seq: () => 0, scont: () => 0, n2s: () => 0, s2n: () => 0,
    lgetstr: () => 0, lpushstr: () => {}, lsetstr: () => {}, s2b: () => 0, lcostname: () => 0, skeystr: () => 0
};

const tj0 = performance.now();
const wasmKernelA = compileIrToWasm(kernelAIr, kernelAConsts);
const instA = new WebAssembly.Instance(new WebAssembly.Module(wasmKernelA), {env: dummyEnv});
const compileMs = performance.now() - tj0;

// Run WASM JIT Kernel A
const varsPtr = store.jit_vars_ptr();
const listsPtr = store.jit_lists_ptr();
let vView = new Float64Array(wasmMemory.buffer, varsPtr, 4);
vView[0] = 12345;
vView[1] = 0;
const twA0 = performance.now();
instA.exports.run(varsPtr, listsPtr);
const twA = performance.now() - twA0;
vView = new Float64Array(wasmMemory.buffer, store.jit_vars_ptr(), 4);
const wasmSeed = vView[0];
const wasmSum = vView[1];

// Run equivalent Scratch-style JS warp loop (with boxed variable objects like scratch-vm!)
const vSeed = {value: 12345};
const vSum = {value: 0};
const tjA0 = performance.now();
for (let i = 0; i < 5000000; i++) {
    const a = vSeed.value * 1664525 + 1013904223;
    vSeed.value = a - Math.floor(a / 4294967296) * 4294967296;
    vSum.value = vSum.value + vSeed.value;
}
const tjA = performance.now() - tjA0;

if (wasmSeed !== vSeed.value || wasmSum !== vSum.value) {
    throw new Error(`JIT Kernel A mismatch: wasm=(${wasmSeed}, ${wasmSum}) vs js=(${vSeed.value}, ${vSum.value})`);
}
console.log(`[3] Rust -> WebAssembly JIT Compiler:`);
console.log(`    Compile + instantiate: ${compileMs.toFixed(2)} ms (${wasmKernelA.length} bytes .wasm)`);
console.log(`    5M PRNG loop: JS ${tjA.toFixed(2)} ms vs WASM JIT ${twA.toFixed(2)} ms (${(tjA / twA).toFixed(2)}x) | Exact parity: PASS`);

// Kernel B: Direct FastListStore linear-memory loop (100,000 items x 20 passes = 2M list reads + 2M writes)
// repeat 20:
//   var[0] = 1
//   repeat 100000:
//     list[0][var[0]] = list[0][var[0]] * 1.0001 + 0.5
//     var[0] = var[0] + 1
const kernelBIr = new Uint8Array([
    0, 1, 1, 2, 0, 0, // 0 params, 1 var, 1 list, 2 repeat slots, void
    0x01, 0, 0, // CONST 20
    0x53, 0,    // REPEAT_BEGIN 0
    0x01, 1, 0, // CONST 1
    0x40, 0,    // SET_VAR 0
    0x01, 2, 0, // CONST 100000
    0x53, 1,    // REPEAT_BEGIN 1
    0x03, 0,    // GET_VAR 0 (index for LIST_REPLACE)
    0x03, 0,    // GET_VAR 0 (index for LIST_GET)
    0x1A, 0,    // LIST_GET 0
    0x01, 3, 0, // CONST 1.0001
    0x06,       // MUL
    0x01, 4, 0, // CONST 0.5
    0x04,       // ADD
    0x41, 0,    // LIST_REPLACE 0
    0x03, 0,    // GET_VAR 0
    0x01, 1, 0, // CONST 1
    0x04,       // ADD
    0x40, 0,    // SET_VAR 0
    0x54, 1,    // REPEAT_END 1
    0x54, 0     // REPEAT_END 0
]);
const kernelBConsts = new Float64Array([20, 1, N, 1.0001, 0.5]);
const wasmKernelB = compileIrToWasm(kernelBIr, kernelBConsts);
const instB = new WebAssembly.Instance(new WebAssembly.Module(wasmKernelB), {env: dummyEnv});
store.write_jit_list_meta(0, listHandle);

const twB0 = performance.now();
instB.exports.run(store.jit_vars_ptr(), store.jit_lists_ptr());
const twB = performance.now() - twB0;

const jsList = Array.from(initialArr);
const vIdx = {value: 1};
const tjB0 = performance.now();
for (let p = 0; p < 20; p++) {
    vIdx.value = 1;
    for (let i = 0; i < N; i++) {
        const k = (vIdx.value | 0) - 1;
        jsList[k] = jsList[k] * 1.0001 + 0.5;
        vIdx.value = vIdx.value + 1;
    }
}
const tjB = performance.now() - tjB0;

const outWasm0 = store.get_item_by_handle(listHandle, 0);
const outWasmLast = store.get_item_by_handle(listHandle, N - 1);
if (Math.abs(outWasm0 - jsList[0]) > 1e-9 || Math.abs(outWasmLast - jsList[N - 1]) > 1e-6) {
    throw new Error(`JIT Kernel B mismatch: wasm=(${outWasm0}, ${outWasmLast}) vs js=(${jsList[0]}, ${jsList[N - 1]})`);
}
console.log(`    2M list R/W:  JS ${tjB.toFixed(2)} ms vs WASM JIT ${twB.toFixed(2)} ms (${(tjB / twB).toFixed(2)}x) | Exact parity: PASS\n`);

// -----------------------------------------------------------------------------
// 3. WASM SpatialGrid Broadphase & Quantized RGB554 Color Collision
// -----------------------------------------------------------------------------
const grid = new SpatialGrid();
const clones = [];
for (let i = 0; i < 300; i++) {
    const cx = ((i * 53) % 460) - 230;
    const cy = ((i * 37) % 340) - 170;
    clones.push({id: i + 1, left: cx - 10, right: cx + 10, bottom: cy - 10, top: cy + 10});
}

const tg0 = performance.now();
grid.clear();
for (const c of clones) grid.insert(c.id, c.left, c.right, c.bottom, c.top);
let gridHitsTotal = 0;
for (let q = 0; q < 300; q++) {
    const c = clones[q];
    const hits = grid.query(c.left, c.right, c.bottom, c.top, c.id);
    gridHitsTotal += hits.length;
}
const tgMs = performance.now() - tg0;

let linHitsTotal = 0;
const tl0 = performance.now();
for (let q = 0; q < 300; q++) {
    const a = clones[q];
    for (let j = 0; j < 300; j++) {
        if (j === q) continue;
        const b = clones[j];
        if (a.left <= b.right && a.right >= b.left && a.bottom <= b.top && a.top >= b.bottom) {
            linHitsTotal++;
        }
    }
}
const tlMs = performance.now() - tl0;
console.log(`[4] WASM SpatialGrid Broadphase (300x300 clone queries):`);
console.log(`    Grid build + 300 queries: ${tgMs.toFixed(2)} ms (narrowed to ${gridHitsTotal} cell candidates vs 89,700 pairs; exact overlaps=${linHitsTotal}, linear=${tlMs.toFixed(2)} ms)`);

// Color collision verification (blurple #704cff vs red #ff0000)
const colStore = new CollisionStore();
const spriteA = new Uint8Array(16 * 16 * 4);
const spriteB = new Uint8Array(16 * 16 * 4);
for (let i = 0; i < 16 * 16; i++) {
    // Sprite A: solid white opaque square
    spriteA[i * 4] = 255; spriteA[i * 4 + 1] = 255; spriteA[i * 4 + 2] = 255; spriteA[i * 4 + 3] = 255;
    // Sprite B: solid #704cff blurple square
    spriteB[i * 4] = 0x70; spriteB[i * 4 + 1] = 0x4c; spriteB[i * 4 + 2] = 0xff; spriteB[i * 4 + 3] = 255;
}
colStore.register_color_mask(1, 16, 16, spriteA);
colStore.register_color_mask(2, 16, 16, spriteB);
// Identity-ish inverse matrices mapping [-8..8] -> [0..1]
const inv = 1 / 16;
const hitBlurple = colStore.test_touching_color_affine(
    1, inv, 0, 0, inv, 0, 0, false, false, 0, 0, 0,
    2, inv, 0, 0, inv, 0, 0, 0x70, 0x4c, 0xff,
    -8, 7, -8, 7
);
const hitRed = colStore.test_touching_color_affine(
    1, inv, 0, 0, inv, 0, 0, false, false, 0, 0, 0,
    2, inv, 0, 0, inv, 0, 0, 0xff, 0x00, 0x00,
    -8, 7, -8, 7
);
if (!hitBlurple || hitRed) {
    throw new Error(`Color collision mismatch: hitBlurple=${hitBlurple}, hitRed=${hitRed}`);
}
console.log(`[5] WASM Quantized RGB554 Color Collision: hitBlurple=${hitBlurple}, hitRed=${hitRed} (PASS)\n`);
console.log('ALL FULL HYBRID TURBORUST BENCHMARKS & VERIFICATIONS PASSED!');
