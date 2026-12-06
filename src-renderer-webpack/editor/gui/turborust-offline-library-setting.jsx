import React from 'react';
import classNames from 'classnames';
import styles from './turborust-offline-library-setting.css';

const formatBytes = (bytes) => {
    const num = Number(bytes) || 0;
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    return `${(num / (1024 * 1024)).toFixed(1)} MB`;
};

class OfflineAssetLibrarySection extends React.Component {
    constructor (props) {
        super(props);
        this.state = {
            status: null,
            busy: false,
            actionError: null
        };
        this.unsubscribe = null;
        this.handleDownload = this.handleDownload.bind(this);
        this.handleCancel = this.handleCancel.bind(this);
        this.handleRemove = this.handleRemove.bind(this);
    }

    componentDidMount () {
        if (typeof EditorPreload === 'undefined' || typeof EditorPreload.getOfflineLibraryStatus !== 'function') {
            return;
        }
        EditorPreload.getOfflineLibraryStatus()
            .then((status) => {
                if (!this._unmounted) {
                    this.setState({status});
                }
            })
            .catch((err) => {
                if (!this._unmounted) {
                    this.setState({actionError: err && err.message ? err.message : String(err)});
                }
            });

        if (typeof EditorPreload.onOfflineLibraryProgress === 'function') {
            this.unsubscribe = EditorPreload.onOfflineLibraryProgress((status) => {
                if (!this._unmounted) {
                    this.setState({status, actionError: null});
                }
            });
        }
    }

    componentWillUnmount () {
        this._unmounted = true;
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }
    }

    async handleDownload () {
        if (typeof EditorPreload === 'undefined' || typeof EditorPreload.startOfflineLibraryDownload !== 'function') {
            return;
        }
        this.setState({busy: true, actionError: null});
        try {
            const status = await EditorPreload.startOfflineLibraryDownload();
            if (!this._unmounted) {
                this.setState({status, busy: false});
            }
        } catch (err) {
            if (!this._unmounted) {
                this.setState({
                    busy: false,
                    actionError: err && err.message ? err.message : String(err)
                });
            }
        }
    }

    async handleCancel () {
        if (typeof EditorPreload === 'undefined' || typeof EditorPreload.cancelOfflineLibraryDownload !== 'function') {
            return;
        }
        this.setState({busy: true});
        try {
            const status = await EditorPreload.cancelOfflineLibraryDownload();
            if (!this._unmounted) {
                this.setState({status, busy: false});
            }
        } catch (err) {
            if (!this._unmounted) {
                this.setState({
                    busy: false,
                    actionError: err && err.message ? err.message : String(err)
                });
            }
        }
    }

    async handleRemove () {
        if (typeof EditorPreload === 'undefined' || typeof EditorPreload.removeOfflineLibrary !== 'function') {
            return;
        }
        this.setState({busy: true, actionError: null});
        try {
            const status = await EditorPreload.removeOfflineLibrary();
            if (!this._unmounted) {
                this.setState({status, busy: false});
            }
        } catch (err) {
            if (!this._unmounted) {
                this.setState({
                    busy: false,
                    actionError: err && err.message ? err.message : String(err)
                });
            }
        }
    }

    render () {
        if (typeof EditorPreload === 'undefined' || typeof EditorPreload.getOfflineLibraryStatus !== 'function') {
            return null;
        }

        const {status, busy, actionError} = this.state;
        if (!status) {
            return (
                <div className={styles.container}>
                    <div className={styles.description}>Checking offline asset library status...</div>
                </div>
            );
        }

        const isFull = Boolean(status.isFullInstalled);
        const isDownloading = Boolean(status.downloading);
        const hasDownloadedAssets = (status.downloadedCount || 0) > 0;
        const pct = status.total > 0
            ? Math.min(100, Math.round((status.completed / status.total) * 100))
            : 0;
        const errorText = actionError || status.error;

        let statusLabel = 'Minimal Pack Installed';
        if (isFull) {
            statusLabel = 'Full Offline Library Installed';
        } else if (hasDownloadedAssets) {
            statusLabel = 'Partial Offline Library Installed';
        }

        return (
            <div className={styles.container}>
                <div className={styles.statusRow}>
                    <div className={styles.statusTitle}>
                        <span
                            className={classNames(styles.statusDot, {
                                [styles.statusDotFull]: isFull
                            })}
                        />
                        <span>{statusLabel}</span>
                    </div>
                    <div className={styles.storageBadge}>
                        {status.installedCount} / {status.totalAssets} assets · {formatBytes(status.storageBytes)}
                    </div>
                </div>

                <div className={styles.description}>
                    {isFull
                        ? 'All Scratch sprite, costume, backdrop, and sound library assets are stored locally for offline use and persist across TurboRust updates.'
                        : 'Only the minimal default assets (Dango, Neon Tunnel, Pop, Meow, Meow2) are bundled. Other library assets load on-demand when online, or you can download the full pack for offline use.'}
                </div>

                {status.storageDir && (
                    <div className={styles.pathLine}>
                        Storage folder: {status.storageDir}
                    </div>
                )}

                {isDownloading && (
                    <div className={styles.progressWrapper}>
                        <div className={styles.progressTrack}>
                            <div
                                className={styles.progressFill}
                                style={{width: `${pct}%`}}
                            />
                        </div>
                        <div className={styles.progressText}>
                            Downloading {status.completed} / {status.total} assets ({pct}%)
                            {status.failed > 0 ? ` · ${status.failed} failed` : ''}
                        </div>
                    </div>
                )}

                {errorText && !isDownloading && (
                    <div className={styles.errorText}>
                        {errorText}
                    </div>
                )}

                <div className={styles.buttonRow}>
                    {!isFull && !isDownloading && (
                        <button
                            type="button"
                            className={styles.primaryButton}
                            onClick={this.handleDownload}
                            disabled={busy}
                        >
                            {hasDownloadedAssets || errorText
                                ? 'Resume / Retry Download'
                                : 'Download Full Offline Library'}
                        </button>
                    )}

                    {isDownloading && (
                        <button
                            type="button"
                            className={styles.secondaryButton}
                            onClick={this.handleCancel}
                            disabled={busy}
                        >
                            Cancel Download
                        </button>
                    )}

                    {hasDownloadedAssets && !isDownloading && (
                        <button
                            type="button"
                            className={styles.secondaryButton}
                            onClick={this.handleRemove}
                            disabled={busy}
                        >
                            Remove Offline Library
                        </button>
                    )}
                </div>
            </div>
        );
    }
}

export default OfflineAssetLibrarySection;
