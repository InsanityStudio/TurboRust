/**
 * TurboRust Runtime Diagnostics & Freeze Telemetry Hub
 *
 * Lightweight zero-overhead instrumentation that records script exceptions,
 * compile errors, slow ticks / freezes (> 150ms), WASM JIT telemetry, and live
 * Scratch VM thread state so users can immediately inspect why a project may be
 * lagging or stuck from the header "Logs" button.
 */

const MAX_LOGS = 300;
const SLOW_TICK_THRESHOLD_MS = 150;
const FREEZE_THRESHOLD_MS = 500;

const logs = [];
let nextLogId = 1;
let errorCount = 0;
let freezeCount = 0;
let unreadErrors = 0;
let lastStepMs = 0;
let maxStepMs = 0;
let recentFrames = [];
let currentFps = 0;
let lastSlowLogTime = 0;

const jitCompiledProcs = new Set();
const jitRejectedProcs = new Map();
const procTimings = new Map();
let jitErrorCount = 0;
let lazyHydratedCount = 0;
let lazyTotalCount = 0;

const listeners = new Set();
let globalHooksInstalled = false;

const notifyListeners = () => {
    for (const cb of listeners) {
        try {
            cb();
        } catch (_) {
            // Ignore listener errors
        }
    }
};

export const subscribeDiagnostics = (cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
};

export const recordDiag = (level, source, message, detail = '') => {
    const entry = {
        id: nextLogId++,
        ts: new Date().toLocaleTimeString(),
        level,
        source,
        message: String(message || ''),
        detail: detail ? String(detail) : ''
    };
    logs.push(entry);
    if (logs.length > MAX_LOGS) {
        logs.shift();
    }
    if (level === 'error') {
        errorCount++;
        unreadErrors++;
    } else if (level === 'freeze') {
        freezeCount++;
        unreadErrors++;
    }
    notifyListeners();
};

export const recordJitCompiled = (procName) => {
    if (procName) {
        jitCompiledProcs.add(procName);
        jitRejectedProcs.delete(procName);
    }
};

export const recordJitRejected = (procName, reason) => {
    if (procName && reason && jitRejectedProcs.size < 40 && !jitCompiledProcs.has(procName)) {
        jitRejectedProcs.set(procName, String(reason));
    }
};

export const recordProcTiming = (procName, isWasm, ms, reason = '') => {
    if (!procName || !(ms > 0)) return;
    const mode = isWasm ? 'WASM' : (reason ? `JS:${reason}` : 'JS');
    const key = `${mode}:${procName}`;
    let entry = procTimings.get(key);
    if (!entry) {
        if (procTimings.size >= 120) return;
        entry = {name: procName, mode, totalMs: 0, maxMs: 0, calls: 0};
        procTimings.set(key, entry);
    }
    entry.totalMs += ms;
    if (ms > entry.maxMs) entry.maxMs = ms;
    entry.calls++;
};

export const recordJitError = (procName, err) => {
    jitErrorCount++;
    const msg = err && err.message ? err.message : String(err);
    const stack = err && err.stack ? err.stack : '';
    recordDiag('error', 'WASM-JIT', `Procedure "${procName || 'anonymous'}" fell back to JS: ${msg}`, stack);
};

export const recordLazySkinCreated = () => {
    lazyTotalCount++;
};

export const recordLazySkinHydrated = () => {
    lazyHydratedCount++;
};

export const resetProjectDiagCounters = () => {
    jitCompiledProcs.clear();
    jitRejectedProcs.clear();
    procTimings.clear();
    jitErrorCount = 0;
    lazyTotalCount = 0;
    lazyHydratedCount = 0;
    maxStepMs = 0;
    notifyListeners();
};

export const clearDiagLogs = () => {
    logs.length = 0;
    errorCount = 0;
    freezeCount = 0;
    unreadErrors = 0;
    maxStepMs = 0;
    notifyListeners();
};

export const markDiagRead = () => {
    if (unreadErrors > 0) {
        unreadErrors = 0;
        notifyListeners();
    }
};

const describeThread = (thread) => {
    if (!thread) return null;
    const target = thread.target;
    const targetName = target && typeof target.getName === 'function' ? target.getName() : 'Unknown';
    let topOpcode = 'unknown';
    let procCode = '';
    try {
        const blocks = target && target.blocks;
        const topBlock = blocks && thread.topBlock ? blocks.getBlock(thread.topBlock) : null;
        if (topBlock) {
            topOpcode = topBlock.opcode || 'unknown';
            if (topBlock.mutation && topBlock.mutation.proccode) {
                procCode = topBlock.mutation.proccode;
            }
        }
    } catch (_) {
        // ignore
    }
    const statusMap = ['RUNNING', 'PROMISE_WAIT', 'YIELD', 'YIELD_TICK', 'DONE'];
    return {
        targetName,
        topBlock: thread.topBlock || '',
        topOpcode,
        procCode,
        status: statusMap[thread.status] || String(thread.status),
        isCompiled: Boolean(thread.isCompiled),
        isWarp: Boolean(thread.stackFrames && thread.stackFrames.some(f => f && f.warpMode)),
        stackDepth: thread.stack ? thread.stack.length : 0
    };
};

export const installGlobalDiagnostics = () => {
    if (globalHooksInstalled || typeof window === 'undefined') {
        return;
    }
    globalHooksInstalled = true;

    window.__TR_RECORD_LONG_STUCK__ = (label) => {
        recordDiag(
            'freeze',
            'LongStuck',
            `Warp loop exceeded 5s safety guard in "${label || 'unknown'}"`,
            'Broken automatically to keep TurboRust responsive'
        );
    };

    window.addEventListener('error', (event) => {
        const err = event && event.error;
        recordDiag(
            'error',
            'Window',
            (event && event.message) || (err && err.message) || 'Uncaught error',
            err && err.stack ? err.stack : `${event.filename || ''}:${event.lineno || 0}`
        );
    });

    window.addEventListener('unhandledrejection', (event) => {
        const reason = event && event.reason;
        const msg = reason && reason.message ? reason.message : String(reason || 'Unhandled promise rejection');
        const stack = reason && reason.stack ? reason.stack : '';
        recordDiag('error', 'Promise', msg, stack);
    });

    const origError = console.error;
    console.error = function (...args) {
        try {
            const text = args.map(a => (a instanceof Error ? a.message : (typeof a === 'object' ? JSON.stringify(a) : String(a)))).join(' ');
            const stack = args.find(a => a instanceof Error && a.stack);
            recordDiag('error', 'Console', text.slice(0, 400), stack ? stack.stack : '');
        } catch (_) {
            // ignore
        }
        return origError.apply(this, args);
    };

    const origWarn = console.warn;
    console.warn = function (...args) {
        try {
            const text = args.map(a => (typeof a === 'string' ? a : String(a))).join(' ');
            if (/turborust|compile|wasm|protocol|failed|fallback|stuck|error/i.test(text)) {
                recordDiag('warn', 'TurboRust', text.slice(0, 400));
            }
        } catch (_) {
            // ignore
        }
        return origWarn.apply(this, args);
    };
};

export const attachVmDiagnostics = (vm) => {
    installGlobalDiagnostics();
    if (!vm || !vm.runtime || vm.__turborustDiagAttached) {
        return;
    }
    vm.__turborustDiagAttached = true;

    vm.runtime.on('PROJECT_LOADED', () => {
        resetProjectDiagCounters();
        recordDiag('info', 'Loader', `Project loaded (${vm.runtime.targets.length} targets)`);
        try {
            const jitMod = require('./turborust-wasm-jit.js');
            if (jitMod && typeof jitMod.scheduleIdlePrecompile === 'function') {
                jitMod.scheduleIdlePrecompile(vm);
            }
        } catch (_) {
            // Non-fatal if WASM JIT module unavailable
        }
    });

    vm.runtime.on('COMPILE_ERROR', (target, err) => {
        const tName = target && typeof target.getName === 'function' ? target.getName() : 'Unknown';
        const msg = err && err.message ? err.message : String(err);
        recordDiag('error', 'Compiler', `Compile error in "${tName}": ${msg}`, err && err.stack ? err.stack : '');
    });

    // Wrap sequencer.stepThread so ANY runtime script exception is captured with sprite & block context
    const seq = vm.runtime.sequencer;
    if (seq && typeof seq.stepThread === 'function') {
        const origStepThread = seq.stepThread.bind(seq);
        seq.stepThread = function (thread) {
            try {
                return origStepThread(thread);
            } catch (err) {
                const info = describeThread(thread);
                const msg = err && err.message ? err.message : String(err);
                recordDiag(
                    'error',
                    'VM-Thread',
                    `Crash in "${info ? info.targetName : '?'}" (${info ? (info.procCode || info.topOpcode) : '?'}): ${msg}`,
                    err && err.stack ? err.stack : ''
                );
                throw err;
            }
        };
    }

    // Track per-tick breakdown (sequencer vs WebGL renderer) for Watchdog & Frame Profiler diagnostics
    let stepThreadsMs = 0;
    let drawMs = 0;
    if (seq && typeof seq.stepThreads === 'function') {
        const origStepThreads = seq.stepThreads.bind(seq);
        seq.stepThreads = function (...args) {
            const t0 = performance.now();
            const out = origStepThreads(...args);
            stepThreadsMs += performance.now() - t0;
            return out;
        };
    }

    // Wrap runtime._step to measure tick time, FPS, and detect freezes/stalls
    if (typeof vm.runtime._step === 'function') {
        const origStep = vm.runtime._step.bind(vm.runtime);
        let drawWrappedRenderer = null;
        vm.runtime._step = function (...args) {
            if (vm.runtime.renderer && vm.runtime.renderer !== drawWrappedRenderer && typeof vm.runtime.renderer.draw === 'function') {
                drawWrappedRenderer = vm.runtime.renderer;
                const origDraw = drawWrappedRenderer.draw.bind(drawWrappedRenderer);
                drawWrappedRenderer.draw = function (...dArgs) {
                    const d0 = performance.now();
                    const dOut = origDraw(...dArgs);
                    drawMs += performance.now() - d0;
                    return dOut;
                };
            }
            stepThreadsMs = 0;
            drawMs = 0;
            const t0 = performance.now();
            const res = origStep(...args);
            const dt = performance.now() - t0;
            lastStepMs = dt;
            if (typeof window !== 'undefined') {
                if (!window.__TR_FRAME_PROFILER__) window.__TR_FRAME_PROFILER__ = {};
                window.__TR_FRAME_PROFILER__.lastVmMs = stepThreadsMs;
                window.__TR_FRAME_PROFILER__.lastRenderMs = drawMs;
            }
            if (dt > maxStepMs) maxStepMs = dt;

            const now = performance.now();
            recentFrames.push(now);
            while (recentFrames.length > 0 && now - recentFrames[0] > 1000) {
                recentFrames.shift();
            }
            currentFps = recentFrames.length;

            if (dt >= SLOW_TICK_THRESHOLD_MS && (now - lastSlowLogTime) > 1000) {
                lastSlowLogTime = now;
                const active = (vm.runtime.threads || []).slice(0, 8).map(describeThread).filter(Boolean);
                const summary = active.map(t => `${t.targetName}:${t.procCode || t.topOpcode}${t.isWarp ? '[warp]' : ''}`).join(', ');
                const otherMs = Math.max(0, dt - stepThreadsMs - drawMs);
                const breakdown = `VM=${stepThreadsMs.toFixed(1)}ms, Render=${drawMs.toFixed(1)}ms, Other=${otherMs.toFixed(1)}ms`;
                recordDiag(
                    dt >= FREEZE_THRESHOLD_MS ? 'freeze' : 'warn',
                    'Watchdog',
                    `${dt >= FREEZE_THRESHOLD_MS ? 'Freeze' : 'Slow tick'} detected: ${dt.toFixed(1)} ms [${breakdown}] (${vm.runtime.threads.length} active threads)`,
                    summary ? `Active threads: ${summary}` : ''
                );
            }
            return res;
        };
    }
};

export const getDiagnosticsSnapshot = (vm) => {
    const runtime = vm && vm.runtime;
    const threads = runtime && Array.isArray(runtime.threads)
        ? runtime.threads.map(describeThread).filter(Boolean)
        : [];
    const targets = runtime && Array.isArray(runtime.targets) ? runtime.targets : [];
    const cloneCount = targets.filter(t => t && !t.isOriginal).length;
    const drawableCount = runtime && runtime.renderer && runtime.renderer._drawList
        ? runtime.renderer._drawList.length
        : 0;
    const heapMB = typeof performance !== 'undefined' && performance.memory
        ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1)
        : null;
    const wasmReady = typeof window !== 'undefined' &&
        window.__TURBORUST_WASM_LISTS__ &&
        window.__TURBORUST_WASM_LISTS__.isWasmReady();
    const nativeReady = typeof EditorPreload !== 'undefined' &&
        typeof EditorPreload.isNativeCoreAvailable === 'function' &&
        EditorPreload.isNativeCoreAvailable();

    return {
        logs: logs.slice().reverse(),
        errorCount,
        freezeCount,
        unreadErrors,
        fps: currentFps,
        lastStepMs: +lastStepMs.toFixed(1),
        maxStepMs: +maxStepMs.toFixed(1),
        activeThreads: threads,
        cloneCount,
        drawableCount,
        heapMB,
        wasmReady: Boolean(wasmReady),
        nativeReady: Boolean(nativeReady),
        jitCompiledCount: jitCompiledProcs.size,
        jitCompiledList: Array.from(jitCompiledProcs),
        jitErrorCount,
        lazyHydratedCount,
        lazyTotalCount
    };
};

export const getFrameProfilerSnapshot = () => {
    const p = (typeof window !== 'undefined' && window.__TR_FRAME_PROFILER__) || {};
    const c = (typeof window !== 'undefined' && window.__TR_CODE_EDITOR_STATS__) || {};
    const uiFps = p.uiFps || 0;
    const avgFrameMs = +(p.avgFrameMs || 0).toFixed(1);
    const p95FrameMs = +(p.p95FrameMs || 0).toFixed(1);
    const worstFrameMs = +(p.worstFrameMs || 0).toFixed(1);
    const longTaskCount = p.longTaskCount || 0;
    const lastLongTaskMs = +(p.lastLongTaskMs || 0).toFixed(1);
    const recentLongTasks = Array.isArray(p.recentLongTasks) ? p.recentLongTasks.slice(-5) : [];
    const mouseEventsPerSec = p.mouseEventsPerSec || 0;
    const maxMouseGapMs = +(p.maxMouseGapMs || 0).toFixed(1);
    const domMutationsPerSec = p.domMutationsPerSec || 0;
    const lastVmMs = +(p.lastVmMs || 0).toFixed(1);
    const lastRenderMs = +(p.lastRenderMs || 0).toFixed(1);
    const lastTileDrawMs = +(c.lastTileDrawMs || 0).toFixed(2);
    const lastDragFrameMs = +(c.lastDragFrameMs || 0).toFixed(2);
    const bakedStacks = c.bakedStacks || 0;
    const liveSvgStacks = c.liveSvgStacks || 0;
    const lazyStacks = c.lazyStacks || 0;
    const bakingInFlight = c.bakingInFlight || 0;
    const svgDomNodes = c.svgDomNodes || 0;
    const mainSvgTotalNodes = c.mainSvgTotalNodes || 0;
    const flyoutDomNodes = c.flyoutDomNodes || 0;
    const docTotalNodes = c.docTotalNodes || 0;
    const tileCanvasSize = c.tileCanvasSize || 'none';
    const scale = c.scale || 1;
    const unbakedDetails = Array.isArray(c.unbakedDetails) ? c.unbakedDetails : [];
    const totalScripts = c.totalScripts || 0;

    let bottleneck = `Healthy (${uiFps || currentFps} FPS)`;
    if (flyoutDomNodes > 2000) {
        bottleneck = `Flyout Palette SVG DOM (${flyoutDomNodes} nodes) — SVG hit-test/recalc`;
    } else if (svgDomNodes > 1200 && liveSvgStacks > 0) {
        bottleneck = `Live SVG DOM (${svgDomNodes} nodes in ${liveSvgStacks} unbaked stacks) — SVG hit-test/raster`;
    } else if (lastVmMs >= 16) {
        bottleneck = `VM Script Execution (${lastVmMs} ms/tick)`;
    } else if (lastRenderMs >= 12) {
        bottleneck = `Stage WebGL Render (${lastRenderMs} ms/frame)`;
    } else if (lastDragFrameMs >= 12 || lastTileDrawMs >= 12) {
        bottleneck = `Code Editor Canvas Tile Draw (${Math.max(lastDragFrameMs, lastTileDrawMs)} ms)`;
    } else if (bakingInFlight > 0 && worstFrameMs > 35) {
        bottleneck = `Tile Baking in progress (${bakingInFlight} active)`;
    } else if (uiFps > 0 && uiFps < 30 && worstFrameMs > 35) {
        bottleneck = `Browser Paint / Compositor / Input Hit-Test (avg ${avgFrameMs} ms, p95 ${p95FrameMs} ms, max ${worstFrameMs} ms)`;
    }

    return {
        uiFps,
        avgFrameMs,
        p95FrameMs,
        worstFrameMs,
        longTaskCount,
        lastLongTaskMs,
        recentLongTasks,
        mouseEventsPerSec,
        maxMouseGapMs,
        domMutationsPerSec,
        lastVmMs,
        lastRenderMs,
        lastTileDrawMs,
        lastDragFrameMs,
        bakedStacks,
        liveSvgStacks,
        lazyStacks,
        bakingInFlight,
        svgDomNodes,
        mainSvgTotalNodes,
        flyoutDomNodes,
        docTotalNodes,
        tileCanvasSize,
        scale,
        unbakedDetails,
        totalScripts,
        bottleneck
    };
};

export const formatDiagnosticsReport = (vm) => {
    const snap = getDiagnosticsSnapshot(vm);
    const prof = getFrameProfilerSnapshot();
    const lines = [
        '=== TurboRust Diagnostics Report ===',
        `Time: ${new Date().toISOString()}`,
        `Native Core: ${snap.nativeReady} | WASM Ready: ${snap.wasmReady}`,
        `FPS: ${snap.fps} | UI FPS: ${prof.uiFps} | Last Tick: ${snap.lastStepMs} ms | Max Tick: ${snap.maxStepMs} ms`,
        `Threads: ${snap.activeThreads.length} | Clones: ${snap.cloneCount} | Drawables: ${snap.drawableCount} | Heap: ${snap.heapMB ?? 'N/A'} MB`,
        `WASM JIT Procs: ${snap.jitCompiledCount} (${snap.jitErrorCount} fallbacks) | Lazy Skins: ${snap.lazyHydratedCount}/${snap.lazyTotalCount}`,
        '',
        '--- Frame Profiler (Deep) ---',
        `Top Bottleneck: ${prof.bottleneck}`,
        `UI Frame: avg ${prof.avgFrameMs} ms | p95 ${prof.p95FrameMs} ms | worst ${prof.worstFrameMs} ms | Long Tasks (>50ms): ${prof.longTaskCount} (last ${prof.lastLongTaskMs} ms)`,
        `Input / DOM: Mouse=${prof.mouseEventsPerSec}/s (max mouse->rAF gap ${prof.maxMouseGapMs} ms) | DOM Mutations=${prof.domMutationsPerSec}/s`,
        `Breakdown: VM=${prof.lastVmMs} ms | Stage WebGL=${prof.lastRenderMs} ms | Code Tile Draw=${prof.lastTileDrawMs} ms | Drag Frame=${prof.lastDragFrameMs} ms | TileCanvas=${prof.tileCanvasSize} @ ${prof.scale}x`,
        `Code Editor: Total=${prof.totalScripts} | Baked GPU=${prof.bakedStacks} | Live SVG=${prof.liveSvgStacks} | Lazy=${prof.lazyStacks} | Baking=${prof.bakingInFlight}`,
        `DOM Nodes: Document=${prof.docTotalNodes} | MainBlocklySVG=${prof.mainSvgTotalNodes} | MainBlockCanvas=${prof.svgDomNodes} | Flyout=${prof.flyoutDomNodes}`,
        ...(prof.unbakedDetails.length > 0
            ? ['Unbaked Live Stacks:', ...prof.unbakedDetails.map(u => `  slot=${u.slot} type=${u.type} blocks=${u.blocks} size=${u.w}x${u.h} svgNodes=${u.nodes} reason=${u.reason}`)]
            : ['Unbaked Live Stacks: none']),
        ...(prof.recentLongTasks.length > 0
            ? ['Recent Long Tasks (>50ms):', ...prof.recentLongTasks.map(lt => `  ${lt.ts} ${lt.ms}ms (${lt.attr})`)]
            : []),
        ...(procTimings.size > 0
            ? [
                '',
                '--- Top Slowest Procedures (WASM vs JS, >=0.5ms calls) ---',
                ...Array.from(procTimings.values())
                    .sort((a, b) => b.totalMs - a.totalMs)
                    .slice(0, 10)
                    .map(p => `  [${p.mode}] ${p.name}: total=${Math.round(p.totalMs)}ms, max=${Math.round(p.maxMs * 10) / 10}ms, calls=${p.calls}`)
            ]
            : []),
        ...(jitRejectedProcs.size > 0
            ? [
                '',
                `--- WASM JIT Rejections (${jitRejectedProcs.size} skipped) ---`,
                ...Array.from(jitRejectedProcs.entries()).slice(0, 20).map(([p, r]) => `  ${p}: ${r}`)
            ]
            : []),
        '',
        '--- Active Threads ---',
        ...snap.activeThreads.slice(0, 20).map(
            t => `  [${t.status}] ${t.targetName} -> ${t.procCode || t.topOpcode} (compiled=${t.isCompiled}, warp=${t.isWarp}, depth=${t.stackDepth})`
        ),
        '',
        '--- Recent Log Entries ---',
        ...snap.logs.slice(0, 80).map(
            l => `[${l.ts}] [${l.level.toUpperCase()}] [${l.source}] ${l.message}${l.detail ? `\n    ${l.detail}` : ''}`
        )
    ];
    return lines.join('\n');
};
