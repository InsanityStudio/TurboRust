import PropTypes from 'prop-types';
import React from 'react';
import bindAll from 'lodash.bindall';
import VM from 'scratch-vm';
import PaintEditor from 'scratch-gui/src/lib/tw-scratch-paint';
import {inlineSvgFonts, sanitizeSvg} from '@turbowarp/scratch-svg-renderer';
import ErrorBoundaryHOC from 'scratch-gui/src/lib/error-boundary-hoc.jsx';
import {openFontsModal} from 'scratch-gui/src/reducers/modals';
import getCostumeUrl, {getFullCostumeUrl} from 'scratch-gui/src/lib/get-costume-url';

import {connect} from 'react-redux';
import {Theme} from 'scratch-gui/src/lib/themes/index.js';
import {initWasmPaint, hashSvgKeyFast} from '../editor/gui/turborust-wasm-paint.js';

const MAX_SANITIZED_SVG_CACHE = 512;
/** @type {Map<string, string>} */
const sanitizedSvgCache = new Map();

const getSanitizedSvgCached = (asset, rawSvg) => {
    const key = asset && asset.assetId
        ? `${asset.assetId}:${asset.data ? asset.data.byteLength : rawSvg.length}`
        : `h:${hashSvgKeyFast(rawSvg)}`;
    const hit = sanitizedSvgCache.get(key);
    if (hit !== undefined) {
        sanitizedSvgCache.delete(key);
        sanitizedSvgCache.set(key, hit);
        return hit;
    }
    const sanitized = sanitizeSvg.sanitizeSvgText(rawSvg);
    if (sanitizedSvgCache.size >= MAX_SANITIZED_SVG_CACHE) {
        const oldestKey = sanitizedSvgCache.keys().next().value;
        sanitizedSvgCache.delete(oldestKey);
    }
    sanitizedSvgCache.set(key, sanitized);
    return sanitized;
};

class PaintEditorWrapper extends React.Component {
    constructor (props) {
        super(props);
        bindAll(this, [
            'handleUpdateImage',
            'handleUpdateName',
            'handleUpdateFonts',
            'fontInlineFn'
        ]);
        this._lastCommittedSvgKey = null;
        this.state = {
            fonts: this.props.vm.runtime.fontManager.getFonts()
        };
    }
    componentDidMount () {
        initWasmPaint();
        this.props.vm.runtime.fontManager.on('change', this.handleUpdateFonts);
    }
    shouldComponentUpdate (nextProps, nextState) {
        if (this.props.imageId !== nextProps.imageId ||
            this.props.selectedCostumeIndex !== nextProps.selectedCostumeIndex) {
            this._lastCommittedSvgKey = null;
        }
        return this.props.imageId !== nextProps.imageId ||
            this.props.rtl !== nextProps.rtl ||
            this.props.name !== nextProps.name ||
            this.props.theme !== nextProps.theme ||
            this.props.customStageSize !== nextProps.customStageSize ||
            this.state.fonts !== nextState.fonts;
    }
    componentWillUnmount () {
        this.props.vm.runtime.fontManager.off('change', this.handleUpdateFonts);
    }
    handleUpdateFonts () {
        this.setState({
            fonts: this.props.vm.runtime.fontManager.getFonts()
        });
    }
    handleUpdateName (name) {
        this.props.vm.renameCostume(this.props.selectedCostumeIndex, name);
    }
    handleUpdateImage (isVector, image, rotationCenterX, rotationCenterY) {
        if (isVector) {
            const commitKey = `${this.props.selectedCostumeIndex}:${hashSvgKeyFast(image)}:${rotationCenterX}:${rotationCenterY}`;
            if (commitKey === this._lastCommittedSvgKey) {
                return;
            }
            this._lastCommittedSvgKey = commitKey;
            this.props.vm.updateSvg(
                this.props.selectedCostumeIndex,
                image,
                rotationCenterX,
                rotationCenterY);
        } else {
            this._lastCommittedSvgKey = null;
            this.props.vm.updateBitmap(
                this.props.selectedCostumeIndex,
                image,
                rotationCenterX,
                rotationCenterY,
                2 /* bitmapResolution */);
        }
    }
    fontInlineFn (svgString) {
        return inlineSvgFonts(svgString, this.props.vm.renderer.customFonts);
    }
    render () {
        if (!this.props.imageId) return null;
        const {
            selectedCostumeIndex,
            vm,
            ...componentProps
        } = this.props;

        const targetCostumes = vm.editingTarget && vm.editingTarget.sprite && vm.editingTarget.sprite.costumes;
        if (!Array.isArray(targetCostumes) || targetCostumes.length === 0) {
            return null;
        }
        const safeIndex = Math.max(0, Math.min(Number(selectedCostumeIndex) || 0, targetCostumes.length - 1));
        const costumeObj = targetCostumes[safeIndex];
        const asset = costumeObj && costumeObj.asset;
        if (!costumeObj || !asset) {
            return null;
        }

        let image;
        if (this.props.imageFormat === 'svg') {
            const rawSvg = asset.decodeText ? asset.decodeText() : vm.getCostume(safeIndex);
            image = getSanitizedSvgCached(asset, rawSvg);
        } else if (this.props.imageFormat === 'png' || this.props.imageFormat === 'jpg' || this.props.imageFormat === 'jpeg') {
            // TurboRust: pass full-resolution cached Blob ObjectURL to PaintEditor (never downscaled thumb!)
            image = typeof getFullCostumeUrl === 'function' ? getFullCostumeUrl(asset) : getCostumeUrl(asset);
        } else {
            image = vm.getCostume(safeIndex);
        }

        return (
            <PaintEditor
                {...componentProps}
                image={image}
                onUpdateImage={this.handleUpdateImage}
                onUpdateName={this.handleUpdateName}
                fontInlineFn={this.fontInlineFn}
                theme={this.props.theme.isDark() ? 'dark' : 'light'}
                customFonts={this.state.fonts}
                width={this.props.customStageSize.width}
                height={this.props.customStageSize.height}
            />
        );
    }
}

PaintEditorWrapper.propTypes = {
    customStageSize: PropTypes.shape({
        width: PropTypes.number,
        height: PropTypes.number
    }),
    onManageFonts: PropTypes.func.isRequired,
    imageFormat: PropTypes.string.isRequired,
    imageId: PropTypes.string.isRequired,
    theme: PropTypes.instanceOf(Theme),
    name: PropTypes.string,
    rotationCenterX: PropTypes.number,
    rotationCenterY: PropTypes.number,
    rtl: PropTypes.bool,
    selectedCostumeIndex: PropTypes.number.isRequired,
    vm: PropTypes.instanceOf(VM)
};

const mapStateToProps = (state, {selectedCostumeIndex}) => {
    const editingTarget = state.scratchGui.vm && state.scratchGui.vm.editingTarget;
    const targetId = editingTarget && editingTarget.id;
    const sprite = editingTarget && editingTarget.sprite;
    const costumes = sprite && Array.isArray(sprite.costumes) ? sprite.costumes : [];
    const index = costumes.length > 0
        ? Math.max(0, Math.min(Number(selectedCostumeIndex) || 0, costumes.length - 1))
        : 0;
    const costume = costumes[index] || null;
    return {
        customStageSize: state.scratchGui.customStageSize,
        name: costume && costume.name,
        rotationCenterX: costume && costume.rotationCenterX,
        rotationCenterY: costume && costume.rotationCenterY,
        imageFormat: costume && costume.dataFormat,
        imageId: targetId && costume ? `${targetId}${costume.skinId}` : '',
        rtl: state.locales.isRtl,
        selectedCostumeIndex: index,
        theme: state.scratchGui.theme.theme,
        vm: state.scratchGui.vm,
        zoomLevelId: targetId
    };
};

const mapDispatchToProps = dispatch => ({
    onManageFonts: () => dispatch(openFontsModal())
});

export default ErrorBoundaryHOC('paint')(connect(
    mapStateToProps,
    mapDispatchToProps
)(PaintEditorWrapper));
