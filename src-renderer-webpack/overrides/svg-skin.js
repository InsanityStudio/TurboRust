const twgl = require('twgl.js');

const Skin = require('scratch-render/src/Skin');
const {loadSvgString, serializeSvgToString} = require('@turbowarp/scratch-svg-renderer');
const ShaderManager = require('scratch-render/src/ShaderManager');
const {consumeDecodedSvg, svgNeedsBrowserFallback} = require('../editor/gui/turborust-costume-cache.js');

const INDEX_OFFSET = 8;

class SVGSkin extends Skin {
    constructor (id, renderer) {
        super(id, renderer);

        /** @type {HTMLImageElement} */
        this._svgImage = document.createElement('img');

        /** @type {boolean} */
        this._svgImageLoaded = false;

        /** @type {boolean} */
        this._svgDomImageReady = false;

        /** @type {string|null} */
        this._lazyRawSvgData = null;

        /** @type {number} */
        this._predecodedMipLevel = -1;

        /** @type {Array<number>} */
        this._size = [0, 0];

        /** @type {HTMLCanvasElement} */
        this._canvas = document.createElement('canvas');

        /** @type {CanvasRenderingContext2D} */
        this._context = this._canvas.getContext('2d');

        /** @type {Array<WebGLTexture>} */
        this._scaledMIPs = [];

        /** @type {number} */
        this._largestMIPScale = 0;

        /** @type {Number} */
        this._maxTextureScale = 1;
    }

    dispose () {
        this.resetMIPs();
        this._svgImage.onload = null;
        this._lazyRawSvgData = null;
        super.dispose();
    }

    get size () {
        return [this._size[0], this._size[1]];
    }

    useNearest (scale, drawable) {
        if ((drawable.enabledEffects & (
            ShaderManager.EFFECT_INFO.fisheye.mask |
            ShaderManager.EFFECT_INFO.whirl.mask |
            ShaderManager.EFFECT_INFO.pixelate.mask |
            ShaderManager.EFFECT_INFO.mosaic.mask
        )) !== 0) {
            return false;
        }

        if (drawable._direction % 90 !== 0) {
            return false;
        }

        if (Math.abs(scale[0]) > 99 && Math.abs(scale[0]) < 101 &&
            Math.abs(scale[1]) > 99 && Math.abs(scale[1]) < 101) {
            return true;
        }
        return false;
    }

    _ensureLazyDomSvgLoaded () {
        if (this._svgDomImageReady || !this._lazyRawSvgData) {
            return;
        }
        const rawSvg = this._lazyRawSvgData;
        this._lazyRawSvgData = null;
        try {
            const svgTag = loadSvgString(rawSvg);
            const svgText = serializeSvgToString(svgTag, this._renderer.customFonts);
            this._svgImage.onload = () => {
                this._svgDomImageReady = true;
                this.emitWasAltered();
            };
            this._svgImage.src = `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`;
        } catch (e) {
            // Keep rendering pre-decoded Rust MIP if lazy DOM SVG load fails
        }
    }

    createMIP (scale) {
        const isLargestMIP = this._largestMIPScale < scale;
        if (!isLargestMIP) {
            this._silhouette.unlazy();
        }

        const [width, height] = this._size;
        this._canvas.width = width * scale;
        this._canvas.height = height * scale;
        if (
            this._canvas.width <= 0 ||
            this._canvas.height <= 0 ||
            this._svgImage.naturalWidth <= 0 ||
            this._svgImage.naturalHeight <= 0
        ) return super.getTexture();
        this._context.clearRect(0, 0, this._canvas.width, this._canvas.height);
        this._context.setTransform(scale, 0, 0, scale, 0, 0);
        this._context.drawImage(this._svgImage, 0, 0);

        const textureData = this._canvas;

        const textureOptions = {
            auto: false,
            wrap: this._renderer.gl.CLAMP_TO_EDGE,
            src: textureData,
            premultiplyAlpha: true
        };

        const mip = twgl.createTexture(this._renderer.gl, textureOptions);

        if (isLargestMIP) {
            this._silhouette.update(textureData);
            this._largestMIPScale = scale;
        }

        return mip;
    }

    updateSilhouette (scale = [100, 100]) {
        this.getTexture(scale);
        this._silhouette.unlazy();
    }

    getTexture (scale) {
        const scaleMax = scale ? Math.max(Math.abs(scale[0]), Math.abs(scale[1])) : 100;
        const requestedScale = Math.min(scaleMax / 100, this._maxTextureScale);

        const mipLevel = Math.max(Math.ceil(Math.log2(requestedScale)) + INDEX_OFFSET, 0);
        const mipScale = Math.pow(2, mipLevel - INDEX_OFFSET);

        if (this._scaledMIPs[mipLevel]) {
            return this._scaledMIPs[mipLevel];
        }

        if (this._svgImageLoaded) {
            if (this._svgDomImageReady) {
                this._scaledMIPs[mipLevel] = this.createMIP(mipScale);
            } else if (this._predecodedMipLevel >= 0 && this._scaledMIPs[this._predecodedMipLevel]) {
                // Lazily load browser SVG image only if a zoomed/different MIP level is requested
                this._ensureLazyDomSvgLoaded();
                return this._scaledMIPs[this._predecodedMipLevel];
            }
        }

        return this._scaledMIPs[mipLevel] || super.getTexture();
    }

    resetMIPs () {
        this._scaledMIPs.forEach(oldMIP => this._renderer.gl.deleteTexture(oldMIP));
        this._scaledMIPs.length = 0;
        this._largestMIPScale = 0;
        this._predecodedMipLevel = -1;
    }

    setSVG (svgData, rotationCenter) {
        this._svgImageLoaded = false;
        this._svgDomImageReady = false;
        this._lazyRawSvgData = null;
        this._svgImage.onload = null;

        // TurboRust ultra-fast path: when Rust resvg pre-rasterized this SVG AND extracted
        // its viewBox, skip main-thread DOMParser (loadSvgString) & XMLSerializer completely!
        const predecoded = (
            !svgNeedsBrowserFallback(svgData) &&
            typeof ImageData === 'function'
        ) ? consumeDecodedSvg(svgData) : null;

        if (predecoded && predecoded.width > 0 && predecoded.height > 0 && predecoded.hasViewBox) {
            try {
                const x = predecoded.viewBoxX;
                const y = predecoded.viewBoxY;
                const width = predecoded.viewBoxWidth;
                const height = predecoded.viewBoxHeight;
                this._size[0] = width;
                this._size[1] = height;

                const maxDimension = Math.ceil(Math.max(width, height));
                const rendererMax = this._renderer.maxTextureDimension;
                this._maxTextureScale = 1;
                for (let testScale = 2; maxDimension * testScale <= rendererMax; testScale *= 2) {
                    this._maxTextureScale = testScale;
                }

                this.resetMIPs();

                const imageData = new ImageData(
                    predecoded.rgba,
                    predecoded.width,
                    predecoded.height
                );
                const mipScale = predecoded.scale || 1;
                const mipLevel = Math.max(Math.round(Math.log2(mipScale)) + INDEX_OFFSET, 0);

                const mip = twgl.createTexture(this._renderer.gl, {
                    auto: false,
                    wrap: this._renderer.gl.CLAMP_TO_EDGE,
                    src: imageData,
                    premultiplyAlpha: true
                });

                this._scaledMIPs[mipLevel] = mip;
                this._predecodedMipLevel = mipLevel;
                this._largestMIPScale = mipScale;
                this._silhouette.update(imageData);

                if (typeof rotationCenter === 'undefined') rotationCenter = this.calculateRotationCenter();
                this._rotationCenter[0] = rotationCenter[0] - x;
                this._rotationCenter[1] = rotationCenter[1] - y;

                this._lazyRawSvgData = svgData;
                this._svgImageLoaded = true;

                this.emitWasAltered();
                return;
            } catch (err) {
                this.resetMIPs();
            }
        }

        // Standard path (or predecoded without explicit viewBox)
        const svgTag = loadSvgString(svgData);
        const {x, y, width, height} = svgTag.viewBox.baseVal;
        this._size[0] = width;
        this._size[1] = height;

        if (predecoded && predecoded.width > 0 && predecoded.height > 0 && width > 0 && height > 0) {
            try {
                const maxDimension = Math.ceil(Math.max(width, height));
                const rendererMax = this._renderer.maxTextureDimension;
                this._maxTextureScale = 1;
                for (let testScale = 2; maxDimension * testScale <= rendererMax; testScale *= 2) {
                    this._maxTextureScale = testScale;
                }

                this.resetMIPs();

                const imageData = new ImageData(
                    predecoded.rgba,
                    predecoded.width,
                    predecoded.height
                );
                const mipScale = predecoded.scale || 1;
                const mipLevel = Math.max(Math.round(Math.log2(mipScale)) + INDEX_OFFSET, 0);

                const mip = twgl.createTexture(this._renderer.gl, {
                    auto: false,
                    wrap: this._renderer.gl.CLAMP_TO_EDGE,
                    src: imageData,
                    premultiplyAlpha: true
                });

                this._scaledMIPs[mipLevel] = mip;
                this._predecodedMipLevel = mipLevel;
                this._largestMIPScale = mipScale;
                this._silhouette.update(imageData);

                if (typeof rotationCenter === 'undefined') rotationCenter = this.calculateRotationCenter();
                this._rotationCenter[0] = rotationCenter[0] - x;
                this._rotationCenter[1] = rotationCenter[1] - y;

                this._lazyRawSvgData = svgData;
                this._svgImageLoaded = true;

                this.emitWasAltered();
                return;
            } catch (err) {
                this.resetMIPs();
            }
        }

        const svgText = serializeSvgToString(svgTag, this._renderer.customFonts);
        this._svgImage.onload = () => {
            if (width === 0 || height === 0) {
                super.setEmptyImageData();
                return;
            }

            const maxDimension = Math.ceil(Math.max(width, height));
            const rendererMax = this._renderer.maxTextureDimension;
            let testScale = 2;
            for (testScale; maxDimension * testScale <= rendererMax; testScale *= 2) {
                this._maxTextureScale = testScale;
            }

            this.resetMIPs();

            if (typeof rotationCenter === 'undefined') rotationCenter = this.calculateRotationCenter();
            this._rotationCenter[0] = rotationCenter[0] - x;
            this._rotationCenter[1] = rotationCenter[1] - y;

            this._svgDomImageReady = true;
            this._svgImageLoaded = true;

            this.emitWasAltered();
        };

        this._svgImage.src = `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`;
    }
}

module.exports = SVGSkin;
