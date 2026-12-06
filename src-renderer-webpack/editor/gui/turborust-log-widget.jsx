import PropTypes from 'prop-types';
import React from 'react';
import classNames from 'classnames';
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
import styles from './turborust-log-widget.css';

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

/**
 * Detects which horizontal side of the window the stage currently occupies,
 * and returns the opposite side ('left' or 'right') so the logs panel opens
 * without covering the stage by default.
 */
const detectOppositeOfStageSide = () => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return 'left';
    }
    const stageEl = document.querySelector(
        '[class*="gui_stage-and-target-wrapper_"], [class*="stage-wrapper_stage-wrapper_"]'
    );
    if (stageEl && typeof stageEl.getBoundingClientRect === 'function') {
        const rect = stageEl.getBoundingClientRect();
        if (rect.width > 0) {
            const stageCenterX = rect.left + (rect.width / 2);
            return stageCenterX >= (window.innerWidth / 2) ? 'left' : 'right';
        }
    }
    return document.documentElement.dir === 'rtl' ? 'right' : 'left';
};

class TurboRustLogWidget extends React.Component {
    constructor (props) {
        super(props);
        this.state = {
            open: false,
            side: 'left',
            hasCustomSide: false,
            filter: 'all',
            copied: false,
            snap: getDiagnosticsSnapshot(props.vm)
        };
        this.unsub = null;
        this.pollTimer = null;
        this.hoverTooltipRef = React.createRef();
        this.hoverNameRef = React.createRef();
        this.hoverFpsRef = React.createRef();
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
        this.handleSwitchSide = this.handleSwitchSide.bind(this);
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
            if (tip.style.display === '' || tip.style.display === 'none') {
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
                const nameEl = this.hoverNameRef.current;
                const fpsEl = this.hoverFpsRef.current;
                if (nameEl) nameEl.textContent = menu.name;
                if (fpsEl) {
                    fpsEl.textContent = `${fps} FPS`;
                    const levelClass = fps >= 45
                        ? styles.fpsGood
                        : (fps >= 20 ? styles.fpsWarn : styles.fpsBad);
                    fpsEl.className = `${styles.hoverTooltipFps} ${levelClass}`;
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
        this.setState(prevState => ({
            open: nextOpen,
            side: (nextOpen && !prevState.hasCustomSide) ? detectOppositeOfStageSide() : prevState.side,
            copied: false,
            snap: getDiagnosticsSnapshot(this.props.vm)
        }));
    }

    handleSwitchSide () {
        this.setState(prevState => ({
            side: prevState.side === 'left' ? 'right' : 'left',
            hasCustomSide: true
        }));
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
        const {open, side, filter, copied, snap} = this.state;
        const {buttonClassName, wrapperClassName} = this.props;
        const hasError = snap.errorCount > 0;
        const hasFreeze = snap.freezeCount > 0 || snap.lastStepMs >= 150;
        const badgeCount = snap.unreadErrors;

        const filteredLogs = snap.logs.filter(item => {
            if (filter === 'all') return true;
            if (filter === 'errors') return item.level === 'error';
            if (filter === 'freezes') return item.level === 'freeze' || item.level === 'warn';
            if (filter === 'wasm') return /wasm|rust|compiler/i.test(item.source);
            return true;
        });

        const getEntryClass = (lvl) => classNames(styles.logEntry, {
            [styles.logEntryError]: lvl === 'error',
            [styles.logEntryFreeze]: lvl === 'freeze',
            [styles.logEntryWarn]: lvl === 'warn'
        });

        const getSourceClass = (lvl) => classNames({
            [styles.logSourceError]: lvl === 'error',
            [styles.logSourceFreeze]: lvl === 'freeze',
            [styles.logSourceWarn]: lvl === 'warn',
            [styles.logSourceInfo]: lvl !== 'error' && lvl !== 'freeze' && lvl !== 'warn'
        });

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
                        className={styles.hoverTooltip}
                    >
                        <span ref={this.hoverNameRef}>TurboRust UI</span>
                        <span className={styles.hoverTooltipDivider} />
                        <span
                            ref={this.hoverFpsRef}
                            className={classNames(styles.hoverTooltipFps, styles.fpsGood)}
                        >
                            -- FPS
                        </span>
                    </div>
                )}

                {open && (
                    <div
                        data-tr-logs-panel="true"
                        className={classNames(
                            styles.panel,
                            side === 'left' ? styles.sideLeft : styles.sideRight
                        )}
                    >
                        <div className={styles.header}>
                            <div className={styles.headerTitleGroup}>
                                <span
                                    className={classNames(styles.statusDot, {
                                        [styles.statusDotError]: hasError,
                                        [styles.statusDotWarn]: !hasError && hasFreeze,
                                        [styles.statusDotOk]: !hasError && !hasFreeze
                                    })}
                                />
                                <span>TurboRust Diagnostics</span>
                            </div>
                            <div className={styles.headerActions}>
                                <button
                                    type="button"
                                    onClick={this.handleSwitchSide}
                                    className={styles.headerButton}
                                    title={side === 'left' ? 'Move panel to right side' : 'Move panel to left side'}
                                >
                                    {side === 'left' ? 'Move Right →' : '← Move Left'}
                                </button>
                                <button
                                    type="button"
                                    onClick={this.handleCopy}
                                    className={classNames(styles.headerButton, {
                                        [styles.headerButtonCopied]: copied
                                    })}
                                >
                                    {copied ? 'Copied!' : 'Copy Report'}
                                </button>
                                <button
                                    type="button"
                                    onClick={this.handleClear}
                                    className={styles.headerButton}
                                >
                                    Clear
                                </button>
                                <button
                                    type="button"
                                    onClick={this.handleToggle}
                                    className={styles.closeButton}
                                    aria-label="Close"
                                >
                                    ✕
                                </button>
                            </div>
                        </div>

                        {/* Health Metrics Grid */}
                        <div className={styles.metricsGrid}>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>FPS: </span>
                                {snap.fps}
                            </div>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>Tick: </span>
                                {snap.lastStepMs} ms (max {snap.maxStepMs})
                            </div>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>Threads: </span>
                                {snap.activeThreads.length}
                            </div>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>Clones / Draw: </span>
                                {snap.cloneCount} / {snap.drawableCount}
                            </div>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>Heap: </span>
                                {snap.heapMB !== null ? `${snap.heapMB} MB` : 'N/A'}
                            </div>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>WASM JIT: </span>
                                {snap.jitCompiledCount} procs ({snap.jitErrorCount} err)
                            </div>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>Rust / WASM: </span>
                                {snap.nativeReady ? 'On' : 'Off'} / {snap.wasmReady ? 'On' : 'Off'}
                            </div>
                            <div className={styles.metricItem}>
                                <span className={styles.metricLabel}>Errors / Freezes: </span>
                                <span className={hasError ? styles.fpsBad : styles.fpsGood}>{snap.errorCount}</span>
                                {' / '}
                                <span className={hasFreeze ? styles.fpsWarn : styles.fpsGood}>{snap.freezeCount}</span>
                            </div>
                        </div>

                        {/* Active Threads Section (Freeze Locator) */}
                        <div className={styles.threadsSection}>
                            <div className={styles.sectionHeading}>
                                Live VM Threads ({snap.activeThreads.length})
                            </div>
                            {snap.activeThreads.length === 0 ? (
                                <div className={styles.mutedText}>No threads currently running.</div>
                            ) : (
                                snap.activeThreads.slice(0, 15).map((t, idx) => (
                                    <div
                                        key={`${t.targetName}-${t.topBlock}-${idx}`}
                                        className={styles.threadRow}
                                    >
                                        <span>
                                            <span
                                                className={classNames(styles.threadBadge, {
                                                    [styles.threadBadgeWarp]: t.isWarp
                                                })}
                                            >
                                                [{t.status}{t.isWarp ? ' WARP' : ''}]
                                            </span>{' '}
                                            <strong>{t.targetName}</strong> → {t.procCode || t.topOpcode}
                                        </span>
                                        <span className={styles.threadMeta}>
                                            {t.isCompiled ? 'compiled' : 'interp'} · depth {t.stackDepth}
                                        </span>
                                    </div>
                                ))
                            )}
                        </div>

                        {/* Filter Tabs */}
                        <div className={styles.filterBar}>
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
                                    className={classNames(styles.filterTab, {
                                        [styles.filterTabActive]: filter === id
                                    })}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        {/* Event Log Stream / Live FPS Profiler */}
                        <div className={styles.contentArea}>
                            {filter === 'profiler' ? (() => {
                                const prof = getFrameProfilerSnapshot();
                                const isHealthy = prof.bottleneck.startsWith('Healthy');
                                return (
                                    <div className={styles.profilerStack}>
                                        <div
                                            className={classNames(
                                                styles.profilerBanner,
                                                isHealthy ? styles.profilerBannerHealthy : styles.profilerBannerWarn
                                            )}
                                        >
                                            <div className={styles.profilerBannerLabel}>Detected Bottleneck</div>
                                            <div
                                                className={classNames(
                                                    styles.profilerBannerValue,
                                                    isHealthy ? styles.fpsGood : styles.fpsWarn
                                                )}
                                            >
                                                {prof.bottleneck}
                                            </div>
                                        </div>
                                        <div className={styles.profilerCards}>
                                            <div className={styles.profilerCard}>
                                                <div className={styles.profilerCardLabel}>UI Main Thread</div>
                                                <div className={styles.profilerCardValue}>{prof.uiFps} FPS</div>
                                                <div className={styles.profilerCardSub}>avg {prof.avgFrameMs} ms · max {prof.worstFrameMs} ms</div>
                                            </div>
                                            <div className={styles.profilerCard}>
                                                <div className={styles.profilerCardLabel}>VM / Stage WebGL</div>
                                                <div className={styles.profilerCardValue}>{prof.lastVmMs} ms / {prof.lastRenderMs} ms</div>
                                                <div className={styles.profilerCardSub}>Long tasks (&gt;50ms): {prof.longTaskCount}</div>
                                            </div>
                                            <div className={styles.profilerCard}>
                                                <div className={styles.profilerCardLabel}>Code Editor Draw</div>
                                                <div className={styles.profilerCardValue}>Tile {prof.lastTileDrawMs} ms · Drag {prof.lastDragFrameMs} ms</div>
                                                <div className={styles.profilerCardSub}>Baking in flight: {prof.bakingInFlight}</div>
                                            </div>
                                        </div>
                                        <div className={styles.profilerDetailCard}>
                                            <div className={styles.profilerDetailTitle}>Code Editor DOM, Input &amp; Unbaked Stacks</div>
                                            <div>
                                                Total Scripts: <strong>{prof.totalScripts}</strong>
                                                {' · '}Baked GPU: <strong className={styles.fpsGood}>{prof.bakedStacks}</strong>
                                                {' · '}Live SVG: <strong className={prof.liveSvgStacks > 2 ? styles.fpsWarn : styles.fpsGood}>{prof.liveSvgStacks}</strong>
                                                {' · '}Lazy: <strong>{prof.lazyStacks}</strong>
                                            </div>
                                            <div>
                                                DOM Nodes — Doc: <strong>{prof.docTotalNodes}</strong>
                                                {' · '}MainSVG: <strong>{prof.mainSvgTotalNodes}</strong>
                                                {' · '}Blocks: <strong className={prof.svgDomNodes > 1200 ? styles.fpsBad : styles.fpsGood}>{prof.svgDomNodes}</strong>
                                                {' · '}Flyout: <strong className={prof.flyoutDomNodes > 2000 ? styles.fpsBad : styles.fpsGood}>{prof.flyoutDomNodes}</strong>
                                            </div>
                                            <div>
                                                Input/DOM — Mouse: <strong>{prof.mouseEventsPerSec}/s</strong> (gap <strong>{prof.maxMouseGapMs}ms</strong>)
                                                {' · '}DOM Mutations: <strong>{prof.domMutationsPerSec}/s</strong>
                                                {' · '}p95 Frame: <strong>{prof.p95FrameMs}ms</strong>
                                            </div>
                                            {prof.unbakedDetails.length > 0 && (
                                                <div className={styles.fpsWarn}>
                                                    Unbaked: {prof.unbakedDetails.map(u => `[#${u.slot} ${u.type} ${u.blocks}b ${u.w}x${u.h} ${u.nodes}n -> ${u.reason}]`).join(' ')}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })() : (filteredLogs.length === 0 ? (
                                <div className={styles.logEmpty}>
                                    No diagnostic events recorded yet. Any thread crash, compile error, slow tick (&gt;150ms), or WASM fallback will appear here with stack trace.
                                </div>
                            ) : (
                                filteredLogs.map(item => (
                                    <div
                                        key={item.id}
                                        className={getEntryClass(item.level)}
                                    >
                                        <div>
                                            <span className={styles.logTimestamp}>[{item.ts}]</span>{' '}
                                            <strong className={getSourceClass(item.level)}>[{item.source}]</strong>{' '}
                                            <span>{item.message}</span>
                                        </div>
                                        {item.detail && (
                                            <pre className={styles.logDetail}>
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
