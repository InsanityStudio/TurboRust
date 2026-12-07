import React from 'react';
import {FormattedMessage, injectIntl, intlShape, defineMessages} from 'react-intl';
import {connect} from 'react-redux';
import classNames from 'classnames';
import PropTypes from 'prop-types';
import bindAll from 'lodash.bindall';
import styles from 'scratch-gui/src/components/loader/loader.css';
import {getIsLoadingWithId} from 'scratch-gui/src/reducers/project-state';
import topBlock from 'scratch-gui/src/components/loader/top-block.svg';
import middleBlock from 'scratch-gui/src/components/loader/middle-block.svg';
import bottomBlock from 'scratch-gui/src/components/loader/bottom-block.svg';
import {
    subscribeDiagnostics,
    getDiagnosticsSnapshot,
    formatDiagnosticsReport
} from '../editor/gui/turborust-diagnostics.js';
import logStyles from './loader-logs.css';

const mainMessages = {
    'gui.loader.headline': (
        <FormattedMessage
            defaultMessage="Loading Project"
            description="Main loading message"
            id="gui.loader.headline"
        />
    ),
    'gui.loader.creating': (
        <FormattedMessage
            defaultMessage="Creating Project"
            description="Main creating message"
            id="gui.loader.creating"
        />
    )
};

const messages = defineMessages({
    projectData: {
        defaultMessage: 'Loading project …',
        description: 'Appears when loading project data, but not assets yet',
        id: 'tw.loader.projectData'
    },
    downloadingAssets: {
        defaultMessage: 'Downloading assets ({complete}/{total}) …',
        description: 'Appears when loading project assets from a project on a remote website',
        id: 'tw.loader.downloadingAssets'
    },
    loadingAssets: {
        defaultMessage: 'Loading assets ({complete}/{total}) …',
        description: 'Appears when loading project assets from a project file on the user\'s computer',
        id: 'tw.loader.loadingAssets'
    }
});

// Because progress events are fired so often during the very performance-critical loading
// process and React updates are very slow, we bypass React for updating the progress bar.

class LoaderComponent extends React.Component {
    constructor (props) {
        super(props);
        this.state = {
            showLogs: false,
            copied: false,
            snap: getDiagnosticsSnapshot(props.vm)
        };
        bindAll(this, [
            'handleAssetProgress',
            'handleProjectLoaded',
            'handleToggleLogs',
            'handleCopyLogs',
            'barInnerRef',
            'messageRef'
        ]);
        this.barInnerEl = null;
        this.messageEl = null;
        this.ignoreProgress = false;
        this.unsubDiag = null;
    }
    componentDidMount () {
        this.handleAssetProgress(
            this.props.vm.runtime.finishedAssetRequests,
            this.props.vm.runtime.totalAssetRequests
        );
        this.props.vm.on('ASSET_PROGRESS', this.handleAssetProgress);
        this.props.vm.runtime.on('PROJECT_LOADED', this.handleProjectLoaded);
        this.unsubDiag = subscribeDiagnostics(() => {
            if (!this._unmounted) {
                this.setState({snap: getDiagnosticsSnapshot(this.props.vm)});
            }
        });
    }
    componentWillUnmount () {
        this._unmounted = true;
        this.props.vm.off('ASSET_PROGRESS', this.handleAssetProgress);
        this.props.vm.runtime.off('PROJECT_LOADED', this.handleProjectLoaded);
        if (this.unsubDiag) {
            this.unsubDiag();
            this.unsubDiag = null;
        }
    }
    handleAssetProgress (finished, total) {
        if (this.ignoreProgress || !this.barInnerEl || !this.messageEl) {
            return;
        }

        if (total === 0) {
            // Started loading a new project.
            this.barInnerEl.style.width = '0';
            this.messageEl.textContent = this.props.intl.formatMessage(messages.projectData);
        } else {
            this.barInnerEl.style.width = `${finished / total * 100}%`;
            const message = this.props.isRemote ? messages.downloadingAssets : messages.loadingAssets;
            this.messageEl.textContent = this.props.intl.formatMessage(message, {
                complete: finished,
                total
            });
        }
    }
    handleProjectLoaded () {
        if (this.ignoreProgress || !this.barInnerEl || !this.messageEl) {
            return;
        }

        this.ignoreProgress = true;
        this.props.vm.runtime.resetProgress();
    }
    handleToggleLogs () {
        this.setState(prev => ({
            showLogs: !prev.showLogs,
            snap: getDiagnosticsSnapshot(this.props.vm)
        }));
    }
    handleCopyLogs () {
        const finished = this.props.vm && this.props.vm.runtime ? this.props.vm.runtime.finishedAssetRequests : 0;
        const total = this.props.vm && this.props.vm.runtime ? this.props.vm.runtime.totalAssetRequests : 0;
        const header = [
            '=== TurboRust Project Loader State ===',
            `LoadingState: ${this.props.loadingState || 'unknown'}`,
            `AssetProgress: ${finished}/${total}`,
            ''
        ].join('\n');
        const report = header + formatDiagnosticsReport(this.props.vm);
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(report).then(() => {
                if (!this._unmounted) {
                    this.setState({copied: true});
                    setTimeout(() => {
                        if (!this._unmounted) this.setState({copied: false});
                    }, 1800);
                }
            }).catch(() => {});
        }
    }
    barInnerRef (barInner) {
        this.barInnerEl = barInner;
    }
    messageRef (message) {
        this.messageEl = message;
    }
    render () {
        const {showLogs, copied, snap} = this.state;
        const finished = this.props.vm && this.props.vm.runtime ? this.props.vm.runtime.finishedAssetRequests : 0;
        const total = this.props.vm && this.props.vm.runtime ? this.props.vm.runtime.totalAssetRequests : 0;
        const recentLogs = snap.logs.slice(-40).reverse();

        return (
            <div
                className={classNames(styles.background, {
                    [styles.fullscreen]: this.props.isFullScreen
                })}
            >
                <div className={styles.container}>
                    <div className={styles.blockAnimation}>
                        <img
                            className={styles.topBlock}
                            src={topBlock}
                            draggable={false}
                        />
                        <img
                            className={styles.middleBlock}
                            src={middleBlock}
                            draggable={false}
                        />
                        <img
                            className={styles.bottomBlock}
                            src={bottomBlock}
                            draggable={false}
                        />
                    </div>

                    <div className={styles.title}>
                        {mainMessages[this.props.messageId]}
                    </div>

                    <div
                        className={styles.message}
                        ref={this.messageRef}
                    />

                    <div className={styles.barOuter}>
                        <div
                            className={styles.barInner}
                            ref={this.barInnerRef}
                        />
                    </div>

                    <div className={logStyles.actionsRow}>
                        <button
                            type="button"
                            className={logStyles.actionButton}
                            onClick={this.handleToggleLogs}
                        >
                            {showLogs
                                ? 'Hide Logs'
                                : (snap.errorCount > 0 ? `Show Logs (${snap.errorCount} err)` : 'Show Logs')}
                        </button>
                        <button
                            type="button"
                            className={classNames(logStyles.actionButton, {
                                [logStyles.actionButtonCopied]: copied
                            })}
                            onClick={this.handleCopyLogs}
                        >
                            {copied ? 'Copied!' : 'Copy Logs'}
                        </button>
                    </div>

                    {showLogs && (
                        <div className={logStyles.logsPanel}>
                            <div className={logStyles.logsMeta}>
                                <span><strong>State:</strong> {this.props.loadingState || 'unknown'}</span>
                                <span><strong>Assets:</strong> {finished} / {total}</span>
                                <span><strong>Errors:</strong> {snap.errorCount}</span>
                            </div>
                            <div className={logStyles.logsList}>
                                {recentLogs.length === 0 ? (
                                    <div className={logStyles.logEmpty}>
                                        No diagnostic logs recorded yet.
                                    </div>
                                ) : (
                                    recentLogs.map(item => (
                                        <div
                                            key={item.id}
                                            className={classNames(logStyles.logEntry, {
                                                [logStyles.logEntryError]: item.level === 'error',
                                                [logStyles.logEntryWarn]: item.level === 'warn' || item.level === 'freeze'
                                            })}
                                        >
                                            <div>
                                                <span className={logStyles.logTs}>[{item.ts}]</span>{' '}
                                                <strong>[{item.source}]</strong>{' '}
                                                <span>{item.message}</span>
                                            </div>
                                            {item.detail && (
                                                <pre className={logStyles.logDetail}>{item.detail}</pre>
                                            )}
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>
                    )}
                </div>
            </div>
        );
    }
}

LoaderComponent.propTypes = {
    intl: intlShape,
    isFullScreen: PropTypes.bool,
    isRemote: PropTypes.bool,
    loadingState: PropTypes.string,
    messageId: PropTypes.string,
    vm: PropTypes.shape({
        on: PropTypes.func,
        off: PropTypes.func,
        runtime: PropTypes.shape({
            totalAssetRequests: PropTypes.number,
            finishedAssetRequests: PropTypes.number,
            resetProgress: PropTypes.func,
            on: PropTypes.func,
            off: PropTypes.func
        })
    })
};
LoaderComponent.defaultProps = {
    isFullScreen: false,
    messageId: 'gui.loader.headline'
};

const mapStateToProps = state => ({
    isRemote: getIsLoadingWithId(state.scratchGui.projectState.loadingState),
    loadingState: state.scratchGui.projectState.loadingState,
    vm: state.scratchGui.vm
});

const mapDispatchToProps = () => ({});

export default connect(
    mapStateToProps,
    mapDispatchToProps
)(injectIntl(LoaderComponent));
