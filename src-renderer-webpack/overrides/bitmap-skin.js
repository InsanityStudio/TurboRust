const twgl = require('twgl.js');

const Skin = require('scratch-render/src/Skin');

/**
 * LRU GPU texture budget for lazy-hydrated bitmap skins (512 MiB) + background pre-warm worker.
 */
const MAX_LAZY_GPU_BYTES = 512 * 1024 * 1024;
/** @type {Map<BitmapSkin, number>} */
const hydratedLazySkins = new Map();
let hydratedLazyBytes = 0;

/** Background pre-warm queue so off-screen costumes hydrate smoothly right after load. */
const bgHydrateQueue = [];
let bgActiveWorkers = 0;
const MAX_BG_WORKERS = 8;

const pumpBgHydration = () => {
    while (bgActiveWorkers < MAX_BG_WORKERS && bgHydrateQueue.length > 0) {
        const skin = bgHydrateQueue.shift();
        if (!skin || skin._trDisposed || skin._trHydrated || !skin._trLazySpec) {
            continue;
        }
        if (hydratedLazyBytes >= MAX_LAZY_GPU_BYTES * 0.85) {
            // Stop background pre-warming once we've warmed up to 85% of the GPU budget
            bgHydrateQueue.length = 0;
            break;
        }
        bgActiveWorkers++;
        Promise.resolve(skin._triggerLazyHydration())
            .catch(() => {})
            .finally(() => {
                bgActiveWorkers--;
                if (bgHydrateQueue.length > 0) {
                    setTimeout(pumpBgHydration, 0);
                }
            });
    }
};

const enqueueBgHydration = (skin) => {
    bgHydrateQueue.push(skin);
    if (bgActiveWorkers === 0) {
        setTimeout(pumpBgHydration, 16);
    }
};

const touchLazySkin = (skin, bytes) => {
    if (hydratedLazySkins.has(skin)) {
        hydratedLazyBytes -= hydratedLazySkins.get(skin);
        hydratedLazySkins.delete(skin);
    }
    hydratedLazySkins.set(skin, bytes);
    hydratedLazyBytes += bytes;

    while (hydratedLazyBytes > MAX_LAZY_GPU_BYTES && hydratedLazySkins.size > 16) {
        const oldestSkin = hydratedLazySkins.keys().next().value;
        if (!oldestSkin || oldestSkin === skin) {
            break;
        }
        oldestSkin._evictLazyTexture();
    }
};

const untrackLazySkin = (skin) => {
    if (hydratedLazySkins.has(skin)) {
        hydratedLazyBytes = Math.max(0, hydratedLazyBytes - hydratedLazySkins.get(skin));
        hydratedLazySkins.delete(skin);
    }
};

class BitmapSkin extends Skin {
    /**
     * Create a new Bitmap Skin (with TurboRust lazy on-demand hydration & LRU GPU eviction).
     * @extends Skin
     * @param {!int} id - The ID for this Skin.
     * @param {!RenderWebGL} renderer - The renderer which will use this skin.
     */
    constructor (id, renderer) {
        super(id, renderer);

        /** @type {!int} */
        this._costumeResolution = 1;

        /** @type {Array<int>} */
        this._textureSize = [0, 0];

        /** @type {null|{__turborustLazy: boolean, width: number, height: number, decodeFn: () => Promise<*>}} */
        this._trLazySpec = null;
        this._trHydrated = true;
        this._trHydratePromise = null;
        this._trByteSize = 0;
        this._trDisposed = false;
    }

    /**
     * Dispose of this object. Do not use it after calling this method.
     */
    dispose () {
        this._trDisposed = true;
        this._trLazySpec = null;
        this._trHydratePromise = null;
        untrackLazySkin(this);
        if (this._texture) {
            this._renderer.gl.deleteTexture(this._texture);
            this._texture = null;
        }
        super.dispose();
    }

    _evictLazyTexture () {
        untrackLazySkin(this);
        if (!this._trLazySpec || this._trDisposed) {
            return;
        }
        if (this._texture && this._renderer && this._renderer.gl) {
            this._renderer.gl.deleteTexture(this._texture);
            this._texture = null;
        }
        if (this._silhouette) {
            this._silhouette._colorData = null;
            this._silhouette._lazyData = null;
        }
        this._trHydrated = false;
        this._trHydratePromise = null;
    }

    _triggerLazyHydration () {
        if (this._trHydrated || this._trHydratePromise || !this._trLazySpec || this._trDisposed) {
            return this._trHydratePromise;
        }
        const spec = this._trLazySpec;
        this._trHydratePromise = Promise.resolve()
            .then(() => spec.decodeFn())
            .then(bitmapData => {
                this._trHydratePromise = null;
                if (this._trDisposed || this._trLazySpec !== spec || !bitmapData) {
                    return;
                }
                const gl = this._renderer && this._renderer.gl;
                if (!gl) {
                    return;
                }
                let textureData = bitmapData;
                if (bitmapData instanceof HTMLCanvasElement && bitmapData.reusable !== false) {
                    const context = bitmapData.getContext('2d');
                    textureData = context.getImageData(0, 0, bitmapData.width, bitmapData.height);
                }
                if (this._texture === null) {
                    this._texture = twgl.createTexture(gl, {
                        auto: false,
                        wrap: gl.CLAMP_TO_EDGE
                    });
                }
                this._setTexture(textureData);
                this._textureSize = BitmapSkin._getBitmapSize(bitmapData);
                this._trHydrated = true;
                this._trByteSize = (this._textureSize[0] || 0) * (this._textureSize[1] || 0) * 4;
                touchLazySkin(this, this._trByteSize);
                if (this._renderer) {
                    this._renderer.dirty = true;
                }
                this.emitWasAltered();
            })
            .catch(() => {
                this._trHydratePromise = null;
            });
        return this._trHydratePromise;
    }

    /**
     * @return {Array<number>} the "native" size, in texels, of this skin.
     */
    get size () {
        return [this._textureSize[0] / this._costumeResolution, this._textureSize[1] / this._costumeResolution];
    }

    /**
     * @param {Array<number>} scale - The scaling factors to be used.
     * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given scale.
     */
    // eslint-disable-next-line no-unused-vars
    getTexture (scale) {
        if (!this._trHydrated && this._trLazySpec) {
            this._triggerLazyHydration();
            return super.getTexture();
        }
        if (this._trLazySpec && this._trByteSize > 0) {
            touchLazySkin(this, this._trByteSize);
        }
        return this._texture || super.getTexture();
    }

    updateSilhouette () {
        if (!this._trHydrated && this._trLazySpec) {
            this._triggerLazyHydration();
            return;
        }
        super.updateSilhouette();
    }

    /**
     * Set the contents of this skin to a snapshot of the provided bitmap data (or lazy descriptor).
     * @param {ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement|object} bitmapData
     * @param {int} [costumeResolution=1]
     * @param {Array<number>} [rotationCenter]
     * @fires Skin.event:WasAltered
     */
    setBitmap (bitmapData, costumeResolution, rotationCenter) {
        if (!bitmapData || !bitmapData.width || !bitmapData.height) {
            this._trLazySpec = null;
            this._trHydrated = true;
            untrackLazySkin(this);
            super.setEmptyImageData();
            return;
        }

        // TurboRust lazy streaming path: set exact dimensions & rotation center immediately
        // without decoding pixels or uploading WebGL textures until first rendered.
        if (bitmapData.__turborustLazy) {
            untrackLazySkin(this);
            if (this._texture && this._renderer && this._renderer.gl) {
                this._renderer.gl.deleteTexture(this._texture);
                this._texture = null;
            }
            this._trLazySpec = bitmapData;
            this._trHydrated = false;
            this._trHydratePromise = null;
            this._trByteSize = 0;
            this._costumeResolution = costumeResolution || 2;
            this._textureSize = [bitmapData.width, bitmapData.height];
            if (typeof rotationCenter === 'undefined') rotationCenter = this.calculateRotationCenter();
            this._rotationCenter[0] = rotationCenter[0];
            this._rotationCenter[1] = rotationCenter[1];
            // Ensure empty fallback texture exists while hydrating
            if (!this._emptyImageTexture) {
                this._emptyImageData = new ImageData(1, 1);
                const gl = this._renderer.gl;
                this._emptyImageTexture = twgl.createTexture(gl, {
                    auto: true,
                    wrap: gl.CLAMP_TO_EDGE,
                    src: this._emptyImageData
                });
            }
            this.emitWasAltered();
            enqueueBgHydration(this);
            return;
        }

        this._trLazySpec = null;
        this._trHydrated = true;
        this._trHydratePromise = null;
        untrackLazySkin(this);

        const gl = this._renderer.gl;

        let textureData = bitmapData;
        if (bitmapData instanceof HTMLCanvasElement && bitmapData.reusable !== false) {
            const context = bitmapData.getContext('2d');
            textureData = context.getImageData(0, 0, bitmapData.width, bitmapData.height);
        }

        if (this._texture === null) {
            const textureOptions = {
                auto: false,
                wrap: gl.CLAMP_TO_EDGE
            };

            this._texture = twgl.createTexture(gl, textureOptions);
        }

        this._setTexture(textureData);

        this._costumeResolution = costumeResolution || 2;
        this._textureSize = BitmapSkin._getBitmapSize(bitmapData);

        if (typeof rotationCenter === 'undefined') rotationCenter = this.calculateRotationCenter();
        this._rotationCenter[0] = rotationCenter[0];
        this._rotationCenter[1] = rotationCenter[1];

        this.emitWasAltered();
    }

    /**
     * @param {ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement} bitmapData
     * @returns {Array<int>}
     * @private
     */
    static _getBitmapSize (bitmapData) {
        if (bitmapData instanceof HTMLImageElement) {
            return [bitmapData.naturalWidth || bitmapData.width, bitmapData.naturalHeight || bitmapData.height];
        }

        if (bitmapData instanceof HTMLVideoElement) {
            return [bitmapData.videoWidth || bitmapData.width, bitmapData.videoHeight || bitmapData.height];
        }

        return [bitmapData.width, bitmapData.height];
    }
}

module.exports = BitmapSkin;
