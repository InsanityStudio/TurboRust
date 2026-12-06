import PropTypes from 'prop-types';
import React from 'react';
import styles from './turborust-load-scratch-modal.css';

const SCRATCH_PROJECTS_PREFIX = 'https://scratch.mit.edu/projects/';

const extractScratchProjectId = (raw) => {
    const text = String(raw || '').trim();
    if (!text) return '';
    const scratchMatch = text.match(/projects\/(\d+)/i);
    if (scratchMatch) {
        return scratchMatch[1];
    }
    const twMatch = text.match(/turbowarp\.org\/(\d+)/i);
    if (twMatch) {
        return twMatch[1];
    }
    return text.replace(/\D/g, '');
};

class LoadScratchModal extends React.Component {
    constructor (props) {
        super(props);
        this.state = {
            projectId: '',
            loading: false,
            error: ''
        };
        this.inputRef = React.createRef();
        this.handleBoxClick = this.handleBoxClick.bind(this);
        this.handleChange = this.handleChange.bind(this);
        this.handlePaste = this.handlePaste.bind(this);
        this.handleKeyDown = this.handleKeyDown.bind(this);
        this.handleOverlayClick = this.handleOverlayClick.bind(this);
        this.handleSubmit = this.handleSubmit.bind(this);
        this.handleGlobalKeyDown = this.handleGlobalKeyDown.bind(this);
    }

    componentDidMount () {
        document.addEventListener('keydown', this.handleGlobalKeyDown);
        if (this.inputRef.current) {
            this.inputRef.current.focus();
        }
    }

    componentWillUnmount () {
        this._unmounted = true;
        document.removeEventListener('keydown', this.handleGlobalKeyDown);
    }

    handleGlobalKeyDown (e) {
        if (e.key === 'Escape' && !this.state.loading) {
            e.preventDefault();
            this.props.onCancel();
        }
    }

    handleOverlayClick (e) {
        if (e.target === e.currentTarget && !this.state.loading) {
            this.props.onCancel();
        }
    }

    handleBoxClick () {
        if (this.inputRef.current && !this.state.loading) {
            this.inputRef.current.focus();
        }
    }

    handleChange (e) {
        const parsed = extractScratchProjectId(e.target.value);
        this.setState({
            projectId: parsed,
            error: ''
        });
    }

    handlePaste (e) {
        const clipboardData = e.clipboardData || window.clipboardData;
        const pastedText = clipboardData ? clipboardData.getData('text') : '';
        if (!pastedText) return;
        const parsed = extractScratchProjectId(pastedText);
        if (parsed) {
            e.preventDefault();
            this.setState({
                projectId: parsed,
                error: ''
            });
        }
    }

    handleKeyDown (e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            this.handleSubmit();
        }
    }

    async handleSubmit () {
        const id = this.state.projectId.trim();
        if (!/^\d+$/.test(id)) {
            this.setState({error: 'Please enter a valid Scratch project ID or URL.'});
            return;
        }
        if (this.state.loading) return;

        this.setState({loading: true, error: ''});
        try {
            await this.props.onLoadProject(id);
        } catch (err) {
            if (!this._unmounted) {
                const rawMsg = err && err.message ? err.message : String(err || 'Unknown error');
                const cleanMsg = rawMsg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
                let friendly = cleanMsg;
                if (/HTTP error 404/i.test(cleanMsg)) {
                    friendly = `Project ${id} was not found or is not shared on Scratch.`;
                }
                this.setState({
                    loading: false,
                    error: friendly
                });
            }
        }
    }

    render () {
        const {onCancel} = this.props;
        const {projectId, loading, error} = this.state;

        return (
            <div
                className={styles.overlay}
                onMouseDown={this.handleOverlayClick}
            >
                <div
                    className={styles.modal}
                    role="dialog"
                    aria-modal="true"
                    aria-label="Load from Scratch"
                >
                    <div className={styles.header}>
                        <div className={styles.headerTitle}>Load from Scratch</div>
                        <button
                            type="button"
                            className={styles.closeButton}
                            onClick={onCancel}
                            disabled={loading}
                            aria-label="Close"
                        >
                            ✕
                        </button>
                    </div>
                    <div className={styles.body}>
                        <label
                            className={styles.label}
                            htmlFor="turborust-scratch-project-id"
                        >
                            Scratch Project URL
                        </label>
                        <div
                            className={styles.urlInputBox}
                            onClick={this.handleBoxClick}
                        >
                            <span className={styles.urlPrefix}>
                                {SCRATCH_PROJECTS_PREFIX}
                            </span>
                            <input
                                id="turborust-scratch-project-id"
                                ref={this.inputRef}
                                type="text"
                                inputMode="numeric"
                                className={styles.urlIdInput}
                                value={projectId}
                                onChange={this.handleChange}
                                onPaste={this.handlePaste}
                                onKeyDown={this.handleKeyDown}
                                disabled={loading}
                                autoComplete="off"
                                spellCheck={false}
                            />
                        </div>
                        {error && (
                            <div className={styles.errorText}>
                                {error}
                            </div>
                        )}
                        <div className={styles.buttonRow}>
                            <button
                                type="button"
                                className={`${styles.button} ${styles.cancelButton}`}
                                onClick={onCancel}
                                disabled={loading}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                className={`${styles.button} ${styles.okButton}`}
                                onClick={this.handleSubmit}
                                disabled={loading || !projectId}
                            >
                                {loading ? 'Loading...' : 'Load'}
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        );
    }
}

LoadScratchModal.propTypes = {
    onCancel: PropTypes.func.isRequired,
    onLoadProject: PropTypes.func.isRequired
};

export {
    LoadScratchModal as default,
    extractScratchProjectId
};
