import PropTypes from 'prop-types';
import React from 'react';
import Button from 'scratch-gui/src/components/button/button.jsx';
import {
    attachVmDiagnostics,
    subscribeDiagnostics,
    getDiagnosticsSnapshot,
    getFrameProfilerSnapshot,
    formatDiagnosticsReport,
    clearDiagLogs,
    markDiagRead
} from './turborust-diagnostics.js';

const detectMenuFromTarget = (el) => {
    if (!el || typeof el.closest !== 'function') {
        return {name: 'TurboRust UI', key: 'ui'};
    }
    if (el.closest('[data-tr-logs-panel="true"]')) {
        return {name: 'Logs Panel', key: 'logs'};
    }
    if (el.closest('.blocklyFlyout, .blocklyToolboxDiv')) {
        return {name: 'Block Palette', key: 'palette'};
    }
    if (el.closest('.blocklySvg, .injectionDiv, .turborust-blockly-tile-cache')) {
        return {name: 'Code Editor', key: 'code'};
    }
    if (el.closest('[class*="stage_stage_"], [class*="stage-wrapper_stage-canvas-wrapper_"]')) {
        return {name: 'Stage', key: 'stage'};
    }
    if (el.closest('[class*="stage-header_"]')) {
        return {name: 'Stage Controls', key: 'stage-header'};
    }
    if (el.closest('[class*="paint-editor_"], [class*="paper-canvas_"]')) {
        return {name: 'Costume Editor', key: 'costume'};
    }
    if (el.closest('[class*="sound-editor_"]')) {
        return {name: 'Sound Editor', key: 'sound'};
    }
    if (el.closest('[class*="sprite-selector_"], [class*="stage-selector_"]')) {
        return {name: 'Sprite List', key: 'sprites'};
    }
    if (el.closest('[class*="backpack_"]')) {
        return {name: 'Backpack', key: 'backpack'};
    }
    if (el.closest('[class*="menu-bar_"]')) {
        return {name: 'Top Menu Bar', key: 'menubar'};
    }
    if (el.closest('[class*="gui_tabs_"], [class*="react-tabs_"]')) {
        return {name: 'Editor Tabs', key: 'tabs'};
    }
    return {name: 'TurboRust UI', key: 'ui'};
};

class TurboRustLogWidget extends React.Component {
    constructor (props) {
        super(props);
        this.state = {
            open: false,
            filter: 'all',
            copied: false,
            snap: getDiagnosticsSnapshot(props.vm)
        };
        this.unsub = null;
        this.pollTimer = null;
        this.hoverTooltipRef = React.createRef();
        this._hoverActive = false;
        this._hoverRaf = 0;
        this._mouseX = -9999;
        this._mouseY = -9999;
        this._hoverMenu = {name: 'TurboRust UI', key: 'ui'};
        this._uiFrameTimes = [];
        this._uiFrameDeltas = [];
        this._lastRafTime = 0;
        this._codeFrameTimes = [];
        this._lastTooltipUpdate = 0;
        this._lastTargetCheck = 0;
        this._longTaskObs = null;
        this._mutObs = null;
        this._mouseTimestamps = [];
        this._lastMouseEventTime = 0;
        this._maxMouseGapMs = 0;
        this._domMutCount = 0;
        this._domMutWindowStart = 0;
        this.handleToggle = this.handleToggle.bind(this);
        this.handleCopy = this.handleCopy.bind(this);
        this.handleClear = this.handleClear.bind(this);
        this.handleGlobalMouseMove = this.handleGlobalMouseMove.bind(this);
        this.tickHoverFps = this.tickHoverFps.bind(this);
    }

    startHoverFpsMonitor () {
        if (this._hoverActive || typeof window === 'undefined') return;
        this._hoverActive = true;
        this._uiFrameTimes.length = 0;
        this._uiFrameDeltas.length = 0;
        this._lastRafTime = 0;
        this._codeFrameTimes.length = 0;
        if (typeof PerformanceObserver === 'function' && !this._longTaskObs) {
            try {
                this._longTaskObs = new PerformanceObserver((list) => {
                    const entries = list.getEntries();
                    if (!window.__TR_FRAME_PROFILER__) window.__TR_FRAME_PROFILER__ = {};
                    const fp = window.__TR_FRAME_PROFILER__;
                    if (!Array.isArray(fp.recentLongTasks)) fp.recentLongTasks = [];
                    const ts = new Date().toTimeString().slice(0, 8);
                    for (let i = 0; i < entries.length; i++) {
                        const ent = entries[i];
                        fp.longTaskCount = (fp.longTaskCount || 0) + 1;
                        fp.lastLongTaskMs = ent.duration;
                        const a = ent.attribution && ent.attribution[0];
                        const attr = a ? `${a.name || 'script'}:${a.containerType || 'win'}` : (ent.name || 'self');
                        fp.recentLongTasks.push({ts, ms: +ent.duration.toFixed(1), attr});
                        if (fp.recentLongTasks.length > 10) fp.recentLongTasks.shift();
                    }
                });
                this._longTaskObs.observe({entryTypes: ['longtask']});
            } catch (_) {
                this._longTaskObs = null;
            }
        }
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body && !this._mutObs) {
            this._domMutCount = 0;
            this._domMutWindowStart = performance.now();
            this._mutObs = new MutationObserver((muts) => {
                this._domMutCount += muts.length;
            });
            try {
                this._mutObs.observe(document.body, {childList: true, subtree: true, attributes: false});
            } catch (_) {
                this._mutObs = null;
            }
        }
        window.__TR_RECORD_CODE_FRAME__ = () => {
            const now = performance.now();
            this._codeFrameTimes.push(now);
            while (this._codeFrameTimes.length > 0 && now - this._codeFrameTimes[0] > 1000) {
                this._codeFrameTimes.shift();
            }
        };
        window.addEventListener('mousemove', this.handleGlobalMouseMove, {passive: true});
        this._hoverRaf = requestAnimationFrame(this.tickHoverFps);
    }

    stopHoverFpsMonitor () {
        if (!this._hoverActive) return;
        this._hoverActive = false;
        if (typeof window !== 'undefined') {
            window.removeEventListener('mousemove', this.handleGlobalMouseMove);
            if (window.__TR_RECORD_CODE_FRAME__) {
                delete window.__TR_RECORD_CODE_FRAME__;
            }
        }
        if (this._hoverRaf) {
            cancelAnimationFrame(this._hoverRaf);
            this._hoverRaf = 0;
        }
        if (this._longTaskObs) {
            try { this._longTaskObs.disconnect(); } catch (_) {}
            this._longTaskObs = null;
        }
        if (this._mutObs) {
            try { this._mutObs.disconnect(); } catch (_) {}
            this._mutObs = null;
        }
        this._uiFrameTimes.length = 0;
        this._uiFrameDeltas.length = 0;
        this._codeFrameTimes.length = 0;
        this._mouseTimestamps.length = 0;
    }

    handleGlobalMouseMove (e) {
        this._mouseX = e.clientX;
        this._mouseY = e.clientY;
        const now = performance.now();
        this._lastMouseEventTime = now;
        this._mouseTimestamps.push(now);
        if (this._mouseTimestamps.length > 300) this._mouseTimestamps.shift();
        if (now - this._lastTargetCheck >= 150) {
            this._lastTargetCheck = now;
            this._hoverMenu = detectMenuFromTarget(e.target);
        }
    }

    tickHoverFps () {
        if (!this._hoverActive) return;
        const now = performance.now();
        if (this._lastRafTime > 0) {
            const dt = now - this._lastRafTime;
            this._uiFrameDeltas.push(dt);
            if (this._uiFrameDeltas.length > 60) this._uiFrameDeltas.shift();
        }
        this._lastRafTime = now;
        this._uiFrameTimes.push(now);
        while (this._uiFrameTimes.length > 0 && now - this._uiFrameTimes[0] > 1000) {
            this._uiFrameTimes.shift();
        }
        while (this._codeFrameTimes.length > 0 && now - this._codeFrameTimes[0] > 1000) {
            this._codeFrameTimes.shift();
        }

        const tip = this.hoverTooltipRef.current;
        if (tip && this._mouseX >= 0 && this._mouseY >= 0) {
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 720;
            const left = (this._mouseX + 180 > vw) ? Math.max(8, this._mouseX - 172) : (this._mouseX + 14);
            const top = (this._mouseY + 42 > vh) ? Math.max(8, this._mouseY - 34) : (this._mouseY + 14);
            tip.style.transform = `translate3d(${left}px, ${top}px, 0)`;
            if (tip.style.display === 'none') {
                tip.style.display = 'flex';
            }
        }

        if (this._lastMouseEventTime > 0) {
            const gap = now - this._lastMouseEventTime;
            if (gap < 500 && gap > this._maxMouseGapMs) {
                this._maxMouseGapMs = gap;
            }
        }
        while (this._mouseTimestamps.length > 0 && now - this._mouseTimestamps[0] > 1000) {
            this._mouseTimestamps.shift();
        }
        if ((now - this._lastTooltipUpdate) >= 120) {
            this._lastTooltipUpdate = now;
            const uiFps = this._uiFrameTimes.length;
            let sum = 0;
            let worst = 0;
            for (let i = 0; i < this._uiFrameDeltas.length; i++) {
                const d = this._uiFrameDeltas[i];
                sum += d;
                if (d > worst) worst = d;
            }
            const sorted = this._uiFrameDeltas.slice().sort((a, b) => a - b);
            const p95 = sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
            const mutElapsed = Math.max(200, now - (this._domMutWindowStart || now));
            const domMutsPerSec = Math.round((this._domMutCount * 1000) / mutElapsed);
            if (mutElapsed >= 1000) {
                this._domMutCount = 0;
                this._domMutWindowStart = now;
            }
            if (!window.__TR_FRAME_PROFILER__) window.__TR_FRAME_PROFILER__ = {};
            const fp = window.__TR_FRAME_PROFILER__;
            fp.uiFps = uiFps;
            fp.avgFrameMs = this._uiFrameDeltas.length > 0 ? sum / this._uiFrameDeltas.length : 0;
            fp.p95FrameMs = p95;
            fp.worstFrameMs = worst;
            fp.mouseEventsPerSec = this._mouseTimestamps.length;
            fp.maxMouseGapMs = this._maxMouseGapMs;
            fp.domMutationsPerSec = domMutsPerSec;
            this._maxMouseGapMs = 0;

            if (this._mouseX >= 0 && this._mouseY >= 0) {
                const menu = this._hoverMenu;
                let fps = uiFps;
                if (menu.key === 'stage') {
                    fps = getDiagnosticsSnapshot(this.props.vm).fps;
                } else if (menu.key === 'code' && this._codeFrameTimes.length >= 2) {
                    const lastCodeT = this._codeFrameTimes[this._codeFrameTimes.length - 1];
                    if (now - lastCodeT < 250) {
                        const firstCodeT = this._codeFrameTimes[0];
                        const span = Math.max(16, lastCodeT - firstCodeT);
                        const codeRate = Math.round(((this._codeFrameTimes.length - 1) * 1000) / span);
                        fps = Math.min(uiFps, codeRate);
                    }
                }
                const tip = this.hoverTooltipRef.current;
                if (tip) {
                    const nameEl = tip.firstChild;
                    const fpsEl = tip.lastChild;
                    if (nameEl) nameEl.textContent = menu.name;
                    if (fpsEl) {
                        fpsEl.textContent = `${fps} fps`;
                        fpsEl.style.color = fps >= 45 ? '#3ee68a' : (fps >= 20 ? '#ffb84d' : '#ff6b7a');
                    }
                }
            }
        }
        this._hoverRaf = requestAnimationFrame(this.tickHoverFps);
    }

    componentDidMount () {
        if (this.props.vm) {
            attachVmDiagnostics(this.props.vm);
        }
        this.unsub = subscribeDiagnostics(() => {
            if (!this._unmounted) {
                this.setState({snap: getDiagnosticsSnapshot(this.props.vm)});
            }
        });
        this.pollTimer = setInterval(() => {
            if (!this._unmounted && (this.state.open || this.props.vm)) {
                this.setState({snap: getDiagnosticsSnapshot(this.props.vm)});
            }
        }, 750);
    }

    componentDidUpdate (prevProps) {
        if (this.props.vm && this.props.vm !== prevProps.vm) {
            attachVmDiagnostics(this.props.vm);
        }
    }

    componentWillUnmount () {
        this._unmounted = true;
        this.stopHoverFpsMonitor();
        if (this.unsub) this.unsub();
        if (this.pollTimer) clearInterval(this.pollTimer);
    }

    handleToggle () {
        const nextOpen = !this.state.open;
        if (nextOpen) {
            markDiagRead();
            this.startHoverFpsMonitor();
        } else {
            this.stopHoverFpsMonitor();
        }
        this.setState({
            open: nextOpen,
            copied: false,
            snap: getDiagnosticsSnapshot(this.props.vm)
        });
    }

    handleCopy () {
        const report = formatDiagnosticsReport(this.props.vm);
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(report).then(() => {
                this.setState({copied: true});
                setTimeout(() => {
                    if (!this._unmounted) this.setState({copied: false});
                }, 1800);
            }).catch(() => {});
        }
    }

    handleClear () {
        clearDiagLogs();
        this.setState({snap: getDiagnosticsSnapshot(this.props.vm)});
    }

    render () {
        const {open, filter, copied, snap} = this.state;
        const {buttonClassName, wrapperClassName} = this.props;
        const hasError = snap.errorCount > 0;
        const hasFreeze = snap.freezeCount > 0 || snap.lastStepMs >= 150;
        const dotColor = hasError ? '#ff5566' : (hasFreeze ? '#ffb84d' : '#704cff');
        const badgeCount = snap.unreadErrors;

        const filteredLogs = snap.logs.filter(item => {
            if (filter === 'all') return true;
            if (filter === 'errors') return item.level === 'error';
            if (filter === 'freezes') return item.level === 'freeze' || item.level === 'warn';
            if (filter === 'wasm') return /wasm|rust|compiler/i.test(item.source);
            return true;
        });

        const levelColor = (lvl) => {
            if (lvl === 'error') return '#ff6b7a';
            if (lvl === 'freeze') return '#ffb84d';
            if (lvl === 'warn') return '#ffd479';
            return '#9aa4b2';
        };

        return (
            <React.Fragment>
                <span className={wrapperClassName}>
                    <Button
                        className={buttonClassName}
                        onClick={this.handleToggle}
                        title="TurboRust Diagnostics & Freeze Inspector"
                    >
                        {badgeCount > 0 ? `Logs (${badgeCount})` : 'Logs'}
                    </Button>
                </span>

                {open && (
                    <div
                        ref={this.hoverTooltipRef}
                        style={{
                            position: 'fixed',
                            top: 0,
                            left: 0,
                            zIndex: 100001,
                            pointerEvents: 'none',
                            display: 'none',
                            alignItems: 'center',
                            gap: '7px',
                            padding: '4px 9px',
                            borderRadius: '6px',
                            background: 'rgba(22, 22, 30, 0.92)',
                            border: '1px solid #704cff',
                            boxShadow: '0 4px 14px rgba(0, 0, 0, 0.45)',
                            color: '#e6e8f0',
                            fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, monospace',
                            fontSize: '11px',
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                            willChange: 'transform'
                        }}
                    >
                        <span>TurboRust UI</span>
                        <span style={{color: '#3ee68a', fontFamily: 'Consolas, monospace'}}>-- fps</span>
                    </div>
                )}

                {open && (
                    <div
                        data-tr-logs-panel="true"
                        style={{
                            position: 'fixed',
                            top: '48px',
                            right: '14px',
                            width: '720px',
                            maxWidth: 'calc(100vw - 28px)',
                            maxHeight: 'calc(100vh - 68px)',
                            zIndex: 99999,
                            background: '#16161e',
                            color: '#e6e8f0',
                            border: '1px solid #704cff',
                            borderRadius: '10px',
                            boxShadow: '0 14px 40px rgba(0, 0, 0, 0.65)',
                            display: 'flex',
                            flexDirection: 'column',
                            overflow: 'hidden',
                            fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, monospace',
                            textAlign: 'left'
                        }}
                    >
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                padding: '10px 14px',
                                background: 'linear-gradient(90deg, #271b59 0%, #1b1b26 100%)',
                                borderBottom: '1px solid rgba(112,76,255,0.4)'
                            }}
                        >
                            <div style={{display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '13px'}}>
                                <span style={{width: '9px', height: '9px', borderRadius: '50%', background: dotColor}} />
                                <span>TurboRust Diagnostics & Freeze Inspector</span>
                            </div>
                            <div style={{display: 'flex', gap: '6px'}}>
                                <button
                                    type="button"
                                    onClick={this.handleCopy}
                                    style={{
                                        padding: '4px 10px',
                                        borderRadius: '5px',
                                        border: '1px solid #704cff',
                                        background: copied ? '#2b8a57' : '#704cff',
                                        color: '#fff',
                                        fontSize: '11px',
                                        fontWeight: 600,
                                        cursor: 'pointer'
                                    }}
                                >
                                    {copied ? 'Copied!' : 'Copy Report'}
                                </button>
                                <button
                                    type="button"
                                    onClick={this.handleClear}
                                    style={{
                                        padding: '4px 10px',
                                        borderRadius: '5px',
                                        border: '1px solid rgba(255,255,255,0.2)',
                                        background: '#262635',
                                        color: '#ddd',
                                        fontSize: '11px',
                                        cursor: 'pointer'
                                    }}
                                >
                                    Clear
                                </button>
                                <button
                                    type="button"
                                    onClick={this.handleToggle}
                                    style={{
                                        padding: '4px 9px',
                                        borderRadius: '5px',
                                        border: '1px solid rgba(255,255,255,0.2)',
                                        background: '#262635',
                                        color: '#fff',
                                        fontSize: '11px',
                                        cursor: 'pointer'
                                    }}
                                >
                                    ✕
                                </button>
                            </div>
                        </div>

                        {/* Health Metrics Grid */}
                        <div
                            style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(4, 1fr)',
                                gap: '6px',
                                padding: '8px 12px',
                                background: '#1c1c28',
                                borderBottom: '1px solid rgba(255,255,255,0.08)',
                                fontSize: '11px'
                            }}
                        >
                            <div><strong>FPS:</strong> {snap.fps}</div>
                            <div><strong>Tick:</strong> {snap.lastStepMs} ms (max {snap.maxStepMs})</div>
                            <div><strong>Threads:</strong> {snap.activeThreads.length}</div>
                            <div><strong>Clones / Draw:</strong> {snap.cloneCount} / {snap.drawableCount}</div>
                            <div><strong>Heap:</strong> {snap.heapMB !== null ? `${snap.heapMB} MB` : 'N/A'}</div>
                            <div><strong>WASM JIT:</strong> {snap.jitCompiledCount} procs ({snap.jitErrorCount} err)</div>
                            <div><strong>Rust Core:</strong> {snap.nativeReady ? 'Active' : 'Off'} / WASM: {snap.wasmReady ? 'Active' : 'Off'}</div>
                            <div><strong>Errors / Freezes:</strong> <span style={{color: hasError ? '#ff6b7a' : '#3ee68a'}}>{snap.errorCount}</span> / <span style={{color: hasFreeze ? '#ffb84d' : '#3ee68a'}}>{snap.freezeCount}</span></div>
                        </div>

                        {/* Active Threads Section (Freeze Locator) */}
                        <div
                            style={{
                                padding: '8px 12px',
                                borderBottom: '1px solid rgba(255,255,255,0.08)',
                                maxHeight: '130px',
                                overflowY: 'auto',
                                background: '#14141c',
                                fontSize: '11px'
                            }}
                        >
                            <div style={{fontWeight: 700, marginBottom: '4px', color: '#a899ff'}}>
                                Live VM Threads ({snap.activeThreads.length}) — inspect here if a project looks stuck:
                            </div>
                            {snap.activeThreads.length === 0 ? (
                                <div style={{color: '#777'}}>No threads currently running.</div>
                            ) : (
                                snap.activeThreads.slice(0, 15).map((t, idx) => (
                                    <div
                                        key={`${t.targetName}-${t.topBlock}-${idx}`}
                                        style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            padding: '2px 0',
                                            borderBottom: '1px solid rgba(255,255,255,0.04)',
                                            fontFamily: 'Consolas, monospace'
                                        }}
                                    >
                                        <span>
                                            <span style={{color: t.isWarp ? '#ffb84d' : '#7dd3fc'}}>[{t.status}{t.isWarp ? ' WARP' : ''}]</span>{' '}
                                            <strong>{t.targetName}</strong> → {t.procCode || t.topOpcode}
                                        </span>
                                        <span style={{color: '#888'}}>
                                            {t.isCompiled ? 'compiled' : 'interp'} · depth {t.stackDepth}
                                        </span>
                                    </div>
                                ))
                            )}
                        </div>

                        {/* Filter Tabs */}
                        <div
                            style={{
                                display: 'flex',
                                gap: '6px',
                                padding: '6px 12px',
                                background: '#1a1a24',
                                borderBottom: '1px solid rgba(255,255,255,0.08)'
                            }}
                        >
                            {[
                                ['all', `All (${snap.logs.length})`],
                                ['profiler', 'FPS Profiler'],
                                ['errors', `Errors (${snap.errorCount})`],
                                ['freezes', `Freezes / Slow (${snap.freezeCount})`],
                                ['wasm', 'WASM / Rust']
                            ].map(([id, label]) => (
                                <button
                                    key={id}
                                    type="button"
                                    onClick={() => this.setState({filter: id})}
                                    style={{
                                        padding: '3px 9px',
                                        borderRadius: '4px',
                                        border: 'none',
                                        background: filter === id ? '#704cff' : '#2a2a3a',
                                        color: '#fff',
                                        fontSize: '11px',
                                        fontWeight: filter === id ? 700 : 500,
                                        cursor: 'pointer'
                                    }}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        {/* Event Log Stream / Live FPS Profiler */}
                        <div
                            style={{
                                flex: 1,
                                overflowY: 'auto',
                                padding: '8px 12px',
                                fontFamily: 'Consolas, monospace',
                                fontSize: '11px',
                                lineHeight: 1.45
                            }}
                        >
                            {filter === 'profiler' ? (() => {
                                const prof = getFrameProfilerSnapshot();
                                const isHealthy = prof.bottleneck.startsWith('Healthy');
                                return (
                                    <div style={{display: 'flex', flexDirection: 'column', gap: '8px'}}>
                                        <div
                                            style={{
                                                padding: '8px 10px',
                                                borderRadius: '6px',
                                                background: isHealthy ? 'rgba(62, 230, 138, 0.12)' : 'rgba(255, 184, 77, 0.14)',
                                                borderLeft: `3px solid ${isHealthy ? '#3ee68a' : '#ffb84d'}`
                                            }}
                                        >
                                            <div style={{fontSize: '10px', color: '#9aa4b2', textTransform: 'uppercase'}}>Detected Bottleneck</div>
                                            <div style={{fontSize: '12px', fontWeight: 700, color: isHealthy ? '#3ee68a' : '#ffd479', marginTop: '2px'}}>
                                                {prof.bottleneck}
                                            </div>
                                        </div>
                                        <div style={{display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px'}}>
                                            <div style={{background: '#1c1c28', padding: '7px 9px', borderRadius: '5px'}}>
                                                <div style={{color: '#8f98a8', fontSize: '10px'}}>UI Main Thread</div>
                                                <div style={{fontSize: '12px', fontWeight: 700}}>{prof.uiFps} FPS</div>
                                                <div style={{color: '#9aa4b2', fontSize: '10px'}}>avg {prof.avgFrameMs} ms · max {prof.worstFrameMs} ms</div>
                                            </div>
                                            <div style={{background: '#1c1c28', padding: '7px 9px', borderRadius: '5px'}}>
                                                <div style={{color: '#8f98a8', fontSize: '10px'}}>VM / Stage WebGL</div>
                                                <div style={{fontSize: '12px', fontWeight: 700}}>{prof.lastVmMs} ms / {prof.lastRenderMs} ms</div>
                                                <div style={{color: '#9aa4b2', fontSize: '10px'}}>Long tasks (&gt;50ms): {prof.longTaskCount}</div>
                                            </div>
                                            <div style={{background: '#1c1c28', padding: '7px 9px', borderRadius: '5px'}}>
                                                <div style={{color: '#8f98a8', fontSize: '10px'}}>Code Editor Draw</div>
                                                <div style={{fontSize: '12px', fontWeight: 700}}>Tile {prof.lastTileDrawMs} ms · Drag {prof.lastDragFrameMs} ms</div>
                                                <div style={{color: '#9aa4b2', fontSize: '10px'}}>Baking in flight: {prof.bakingInFlight}</div>
                                            </div>
                                        </div>
                                        <div style={{background: '#1c1c28', padding: '8px 10px', borderRadius: '5px'}}>
                                            <div style={{color: '#a899ff', fontWeight: 700, marginBottom: '4px'}}>Code Editor DOM, Input &amp; Unbaked Stacks</div>
                                            <div>Total Scripts: <strong>{prof.totalScripts}</strong> · Baked GPU: <strong style={{color: '#3ee68a'}}>{prof.bakedStacks}</strong> · Live SVG: <strong style={{color: prof.liveSvgStacks > 2 ? '#ffb84d' : '#3ee68a'}}>{prof.liveSvgStacks}</strong> · Lazy: <strong>{prof.lazyStacks}</strong></div>
                                            <div style={{marginTop: '3px'}}>DOM Nodes — Doc: <strong>{prof.docTotalNodes}</strong> · MainSVG: <strong>{prof.mainSvgTotalNodes}</strong> · Blocks: <strong style={{color: prof.svgDomNodes > 1200 ? '#ff6b7a' : '#3ee68a'}}>{prof.svgDomNodes}</strong> · Flyout: <strong style={{color: prof.flyoutDomNodes > 2000 ? '#ff6b7a' : '#3ee68a'}}>{prof.flyoutDomNodes}</strong></div>
                                            <div style={{marginTop: '3px'}}>Input/DOM — Mouse: <strong>{prof.mouseEventsPerSec}/s</strong> (gap <strong>{prof.maxMouseGapMs}ms</strong>) · DOM Mutations: <strong>{prof.domMutationsPerSec}/s</strong> · p95 Frame: <strong>{prof.p95FrameMs}ms</strong></div>
                                            {prof.unbakedDetails.length > 0 && (
                                                <div style={{marginTop: '4px', color: '#ffd479', fontSize: '10px'}}>
                                                    Unbaked: {prof.unbakedDetails.map(u => `[#${u.slot} ${u.type} ${u.blocks}b ${u.w}x${u.h} ${u.nodes}n -> ${u.reason}]`).join(' ')}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })() : (filteredLogs.length === 0 ? (
                                <div style={{color: '#777', padding: '12px 0'}}>
                                    No diagnostic events recorded yet. Any thread crash, compile error, slow tick (&gt;150ms), or WASM fallback will appear here with stack trace.
                                </div>
                            ) : (
                                filteredLogs.map(item => (
                                    <div
                                        key={item.id}
                                        style={{
                                            padding: '5px 7px',
                                            marginBottom: '5px',
                                            borderRadius: '5px',
                                            background: item.level === 'error'
                                                ? 'rgba(255, 68, 85, 0.12)'
                                                : (item.level === 'freeze' ? 'rgba(255, 184, 77, 0.12)' : 'rgba(255,255,255,0.03)'),
                                            borderLeft: `3px solid ${levelColor(item.level)}`
                                        }}
                                    >
                                        <div>
                                            <span style={{color: '#777'}}>[{item.ts}]</span>{' '}
                                            <strong style={{color: levelColor(item.level)}}>[{item.source}]</strong>{' '}
                                            <span>{item.message}</span>
                                        </div>
                                        {item.detail && (
                                            <pre
                                                style={{
                                                    margin: '4px 0 0 0',
                                                    padding: '4px 6px',
                                                    background: 'rgba(0,0,0,0.35)',
                                                    borderRadius: '4px',
                                                    color: '#b8bfd0',
                                                    whiteSpace: 'pre-wrap',
                                                    wordBreak: 'break-word',
                                                    fontSize: '10px',
                                                    maxHeight: '110px',
                                                    overflowY: 'auto'
                                                }}
                                            >
                                                {item.detail}
                                            </pre>
                                        )}
                                    </div>
                                ))
                            ))}
                        </div>
                    </div>
                )}
            </React.Fragment>
        );
    }
}

TurboRustLogWidget.propTypes = {
    buttonClassName: PropTypes.string,
    vm: PropTypes.object,
    wrapperClassName: PropTypes.string
};

export default TurboRustLogWidget;
