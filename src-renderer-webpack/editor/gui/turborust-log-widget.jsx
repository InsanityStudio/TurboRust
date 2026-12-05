import PropTypes from 'prop-types';
import React from 'react';
import Button from 'scratch-gui/src/components/button/button.jsx';
import {
    attachVmDiagnostics,
    subscribeDiagnostics,
    getDiagnosticsSnapshot,
    formatDiagnosticsReport,
    clearDiagLogs,
    markDiagRead
} from './turborust-diagnostics.js';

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
        this.handleToggle = this.handleToggle.bind(this);
        this.handleCopy = this.handleCopy.bind(this);
        this.handleClear = this.handleClear.bind(this);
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
        if (this.unsub) this.unsub();
        if (this.pollTimer) clearInterval(this.pollTimer);
    }

    handleToggle () {
        const nextOpen = !this.state.open;
        if (nextOpen) {
            markDiagRead();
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

                        {/* Event Log Stream */}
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
                            {filteredLogs.length === 0 ? (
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
                            )}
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
