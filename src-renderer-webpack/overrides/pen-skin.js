const twgl = require('twgl.js');

const RenderConstants = require('scratch-render/src/RenderConstants');
const Skin = require('scratch-render/src/Skin');

const ShaderManager = require('scratch-render/src/ShaderManager');
const {createWasmPenBuffer} = require('../editor/gui/turborust-wasm-pen.js');

/**
 * Attributes to use when drawing with the pen
 * @typedef {object} PenSkin#PenAttributes
 * @property {number} [diameter] - The size (diameter) of the pen.
 * @property {Array<number>} [color4f] - The pen color as an array of [r,g,b,a], each component in the range [0,1].
 */

/**
 * The pen attributes to use when unspecified.
 * @type {PenSkin#PenAttributes}
 * @memberof PenSkin
 * @private
 * @const
 */
const DefaultPenAttributes = {
    color4f: [0, 0, 1, 1],
    diameter: 1
};

// TurboRust: 4x larger batch capacity (65,536 instanced lines per flush)
const PEN_ATTRIBUTE_BUFFER_SIZE = 655360;
const PEN_ATTRIBUTE_STRIDE = 10;
const PEN_ATTRIBUTE_STRIDE_BYTES = PEN_ATTRIBUTE_STRIDE * 4;

class PenSkin extends Skin {
    /**
     * Create a Skin which implements a Scratch pen layer.
     * @param {int} id - The unique ID for this Skin.
     * @param {RenderWebGL} renderer - The renderer which will use this Skin.
     * @extends Skin
     * @listens RenderWebGL#event:NativeSizeChanged
     */
    constructor (id, renderer) {
        super(id, renderer);

        /** @type {Array<number>} */
        this._size = null;

        /** @type {WebGLFramebuffer} */
        this._framebuffer = null;

        /** @type {boolean} */
        this._silhouetteDirty = false;

        /** @type {Uint8Array} */
        this._silhouettePixels = null;

        /** @type {ImageData} */
        this._silhouetteImageData = null;

        /** @type {object} */
        this._lineOnBufferDrawRegionId = {
            enter: () => this._enterDrawLineOnBuffer(),
            exit: () => this._exitDrawLineOnBuffer()
        };

        /** @type {object} */
        this._usePenBufferDrawRegionId = {
            enter: () => this._enterUsePenBuffer(),
            exit: () => this._exitUsePenBuffer()
        };

        /** @type {WebGLRenderingContext} */
        const gl = this._renderer.gl;

        // tw: renderQuality attribute
        this.renderQuality = 1;

        // tw: keep track of native size
        this._nativeSize = renderer.getNativeSize();

        const NO_EFFECTS = 0;
        /** @type {twgl.ProgramInfo} */
        this._lineShader = this._renderer._shaderManager.getShader(ShaderManager.DRAW_MODE.line, NO_EFFECTS);

        // Draw region used to preserve texture when resizing
        this._drawTextureShader = this._renderer._shaderManager.getShader(ShaderManager.DRAW_MODE.default, NO_EFFECTS);
        /** @type {object} */
        this._drawTextureRegionId = {
            enter: () => this._enterDrawTexture(),
            exit: () => this._exitDrawTexture()
        };

        this.a_position_glbuffer = gl.createBuffer();
        this.a_position_loc = gl.getAttribLocation(this._lineShader.program, 'a_position');

        this.a_lineColor_loc = gl.getAttribLocation(this._lineShader.program, 'a_lineColor');
        this.a_lineThicknessAndLength_loc = gl.getAttribLocation(this._lineShader.program, 'a_lineThicknessAndLength');
        this.a_penPoints_loc = gl.getAttribLocation(this._lineShader.program, 'a_penPoints');

        this.attribute_glbuffer = gl.createBuffer();
        this.attribute_index = 0;
        this.attribute_data = new Float32Array(PEN_ATTRIBUTE_BUFFER_SIZE);
        this._wasmPen = null;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.attribute_glbuffer);
        gl.bufferData(gl.ARRAY_BUFFER, this.attribute_data.length * 4, gl.STREAM_DRAW);

        if (gl.drawArraysInstanced) {
            // WebGL2 has native instanced rendering
            this.instancedRendering = true;
            this.glDrawArraysInstanced = gl.drawArraysInstanced.bind(gl);
            this.glVertexAttribDivisor = gl.vertexAttribDivisor.bind(gl);
        } else {
            // WebGL1 may have instanced rendering through the ANGLE_instanced_arrays extension
            const instancedArraysExtension = gl.getExtension('ANGLE_instanced_arrays');
            if (instancedArraysExtension) {
                this.instancedRendering = true;
                this.glDrawArraysInstanced = instancedArraysExtension.drawArraysInstancedANGLE.bind(
                    instancedArraysExtension
                );
                this.glVertexAttribDivisor = instancedArraysExtension.vertexAttribDivisorANGLE.bind(
                    instancedArraysExtension
                );
            } else {
                // Inefficient but still supported
                this.instancedRendering = false;
            }
        }

        if (this.instancedRendering) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.a_position_glbuffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
                1, 0,
                0, 0,
                1, 1,
                0, 1
            ]), gl.STATIC_DRAW);
        } else {
            const positionBuffer = new Float32Array(PEN_ATTRIBUTE_BUFFER_SIZE / PEN_ATTRIBUTE_STRIDE * 2);
            for (let i = 0; i < positionBuffer.length; i += 12) {
                positionBuffer[i + 0] = 1;
                positionBuffer[i + 1] = 0;
                positionBuffer[i + 2] = 0;
                positionBuffer[i + 3] = 0;
                positionBuffer[i + 4] = 1;
                positionBuffer[i + 5] = 1;
                positionBuffer[i + 6] = 1;
                positionBuffer[i + 7] = 1;
                positionBuffer[i + 8] = 0;
                positionBuffer[i + 9] = 0;
                positionBuffer[i + 10] = 0;
                positionBuffer[i + 11] = 1;
            }
            gl.bindBuffer(gl.ARRAY_BUFFER, this.a_position_glbuffer);
            gl.bufferData(gl.ARRAY_BUFFER, positionBuffer, gl.STATIC_DRAW);
        }

        // TurboRust: WebGL2 VAO caches all 4 vertex attribute pointers + instanced divisors in 1 call
        this._isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
        this._vao = null;
        if (this.instancedRendering && typeof gl.createVertexArray === 'function') {
            this._vao = gl.createVertexArray();
            gl.bindVertexArray(this._vao);

            gl.bindBuffer(gl.ARRAY_BUFFER, this.a_position_glbuffer);
            gl.enableVertexAttribArray(this.a_position_loc);
            gl.vertexAttribPointer(this.a_position_loc, 2, gl.FLOAT, false, 2 * 4, 0);
            this.glVertexAttribDivisor(this.a_position_loc, 0);

            gl.bindBuffer(gl.ARRAY_BUFFER, this.attribute_glbuffer);
            gl.enableVertexAttribArray(this.a_lineColor_loc);
            gl.vertexAttribPointer(this.a_lineColor_loc, 4, gl.FLOAT, false, PEN_ATTRIBUTE_STRIDE_BYTES, 0);
            this.glVertexAttribDivisor(this.a_lineColor_loc, 1);

            gl.enableVertexAttribArray(this.a_lineThicknessAndLength_loc);
            gl.vertexAttribPointer(
                this.a_lineThicknessAndLength_loc, 2, gl.FLOAT, false, PEN_ATTRIBUTE_STRIDE_BYTES, 4 * 4
            );
            this.glVertexAttribDivisor(this.a_lineThicknessAndLength_loc, 1);

            gl.enableVertexAttribArray(this.a_penPoints_loc);
            gl.vertexAttribPointer(this.a_penPoints_loc, 4, gl.FLOAT, false, PEN_ATTRIBUTE_STRIDE_BYTES, 6 * 4);
            this.glVertexAttribDivisor(this.a_penPoints_loc, 1);

            gl.bindVertexArray(null);
        }

        this.onNativeSizeChanged = this.onNativeSizeChanged.bind(this);
        this._renderer.on(RenderConstants.Events.NativeSizeChanged, this.onNativeSizeChanged);

        this._setCanvasSize(renderer.getNativeSize());
    }

    /**
     * Dispose of this object. Do not use it after calling this method.
     */
    dispose () {
        this._renderer.removeListener(RenderConstants.Events.NativeSizeChanged, this.onNativeSizeChanged);
        const gl = this._renderer.gl;
        if (this._vao && typeof gl.deleteVertexArray === 'function') {
            gl.deleteVertexArray(this._vao);
            this._vao = null;
        }
        if (this._wasmPen) {
            this._wasmPen.dispose();
            this._wasmPen = null;
        }
        gl.deleteTexture(this._texture);
        this._texture = null;
        super.dispose();
    }

    /**
     * @return {Array<number>} the "native" size, in texels, of this skin. [width, height]
     */
    get size () {
        // tw: use native size for Drawable positioning logic
        return this._nativeSize;
    }

    useNearest (scale) {
        // Use nearest-neighbor interpolation when scaling up the pen skin-- this matches Scratch 2.0.
        // When scaling it down, use linear interpolation to avoid giving pen lines a "dashed" appearance.
        return Math.max(scale[0], scale[1]) >= 100;
    }

    /**
     * @param {Array<number>} scale The X and Y scaling factors to be used, as percentages of this skin's "native" size.
     * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given size.
     */
    // eslint-disable-next-line no-unused-vars
    getTexture (scale) {
        return this._texture;
    }

    /**
     * Clear the pen layer.
     */
    clear () {
        // Drop any unflushed lines that are about to be cleared anyway
        this.attribute_index = 0;
        if (this._wasmPen) {
            this._wasmPen.clear();
        }
        this._renderer.enterDrawRegion(this._usePenBufferDrawRegionId);

        /* Reset framebuffer to transparent black */
        const gl = this._renderer.gl;
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        this._silhouetteDirty = true;
    }

    /**
     * Draw a point on the pen layer.
     * @param {PenAttributes} penAttributes - how the point should be drawn.
     * @param {number} x - the X coordinate of the point to draw.
     * @param {number} y - the Y coordinate of the point to draw.
     */
    drawPoint (penAttributes, x, y) {
        this.drawLine(penAttributes, x, y, x, y);
    }

    /**
     * Draw a line on the pen layer.
     * @param {PenAttributes} penAttributes - how the line should be drawn.
     * @param {number} x0 - the X coordinate of the beginning of the line.
     * @param {number} y0 - the Y coordinate of the beginning of the line.
     * @param {number} x1 - the X coordinate of the end of the line.
     * @param {number} y1 - the Y coordinate of the end of the line.
     */
    /**
     * TurboRust: ensure the Rust WASM PenBuffer is initialized and the WebGL
     * pen framebuffer draw region is active so WASM JIT loops can push lines
     * directly into shared linear memory with zero per-segment JS dispatch.
     * @returns {object|null}
     */
    _ensureWasmPenRegion () {
        if (!this.instancedRendering || !this._vao) {
            return null;
        }
        if (!this._wasmPen) {
            this._wasmPen = createWasmPenBuffer();
        }
        if (!this._wasmPen) {
            return null;
        }
        if (this._renderer._regionId !== this._lineOnBufferDrawRegionId) {
            this._renderer.enterDrawRegion(this._lineOnBufferDrawRegionId);
        }
        return this._wasmPen;
    }

    drawLine (penAttributes, x0, y0, x1, y1) {
        // TurboRust: pack instanced pen lines directly in Rust WASM linear memory
        // (zero JS vertex math + zero-copy Float32Array GPU upload)
        const wasmPen = this._ensureWasmPenRegion();
        if (wasmPen) {
            const penColor = penAttributes.color4f || DefaultPenAttributes.color4f;
            const quality = this.renderQuality;
            const diameter = penAttributes.diameter || DefaultPenAttributes.diameter;
            if (!wasmPen.pushLine(
                x0, y0, x1, y1,
                penColor[0], penColor[1], penColor[2], penColor[3],
                diameter, quality
            )) {
                this._flushLines();
                wasmPen.pushLine(
                    x0, y0, x1, y1,
                    penColor[0], penColor[1], penColor[2], penColor[3],
                    diameter, quality
                );
            }
            this.attribute_index = wasmPen.floatLen();
            this._silhouetteDirty = true;
            return;
        }

        // For compatibility with Scratch 2.0, offset pen lines of width 1 and 3 so they're pixel-aligned.
        // See https://github.com/LLK/scratch-render/pull/314
        const diameter = penAttributes.diameter || DefaultPenAttributes.diameter;
        const offset = (diameter === 1 || diameter === 3) ? 0.5 : 0;

        this._drawLineOnBuffer(
            penAttributes,
            x0 + offset, y0 + offset,
            x1 + offset, y1 + offset
        );

        this._silhouetteDirty = true;
    }

    /**
     * Prepare to draw lines in the _lineOnBufferDrawRegionId region.
     */
    _enterDrawLineOnBuffer () {
        const gl = this._renderer.gl;

        twgl.bindFramebufferInfo(gl, this._framebuffer);

        gl.viewport(0, 0, this._size[0], this._size[1]);

        const currentShader = this._lineShader;
        gl.useProgram(currentShader.program);

        const uniforms = {
            u_skin: this._texture,
            u_stageSize: this._size
        };

        twgl.setUniforms(currentShader, uniforms);

        if (!this._vao) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.a_position_glbuffer);
            gl.enableVertexAttribArray(this.a_position_loc);
            gl.vertexAttribPointer(this.a_position_loc, 2, gl.FLOAT, false, 2 * 4, 0);
        }

        this.attribute_index = 0;
        if (this._wasmPen) {
            this._wasmPen.clear();
        }
    }

    /**
     * Return to a base state from _lineOnBufferDrawRegionId.
     */
    _exitDrawLineOnBuffer () {
        // tw: flush when exiting pen rendering
        if (this.attribute_index) {
            this._flushLines();
        }

        const gl = this._renderer.gl;

        twgl.bindFramebufferInfo(gl, null);
    }

    /**
     * Prepare to do things with this PenSkin's framebuffer
     */
    _enterUsePenBuffer () {
        twgl.bindFramebufferInfo(this._renderer.gl, this._framebuffer);
    }

    /**
     * Return to a base state
     */
    _exitUsePenBuffer () {
        twgl.bindFramebufferInfo(this._renderer.gl, null);
    }

    // tw: draw region used to preserve texture when resizing
    _enterDrawTexture () {
        this._enterUsePenBuffer();
        const gl = this._renderer.gl;
        gl.viewport(0, 0, this._size[0], this._size[1]);
        gl.useProgram(this._drawTextureShader.program);
        twgl.setBuffersAndAttributes(gl, this._drawTextureShader, this._renderer._bufferInfo);
    }
    _exitDrawTexture () {
        this._exitUsePenBuffer();
    }
    _drawPenTexture (texture) {
        this._renderer.enterDrawRegion(this._drawTextureRegionId);
        const gl = this._renderer.gl;
        const width = this._size[0];
        const height = this._size[1];

        const uniforms = {
            u_skin: texture,
            u_projectionMatrix: twgl.m4.ortho(
                width / 2,
                width / -2,
                height / -2,
                height / 2,
                -1,
                1,
                twgl.m4.identity()
            ),
            u_modelMatrix: twgl.m4.scaling(twgl.v3.create(
                width,
                height,
                0
            ), twgl.m4.identity())
        };

        twgl.setTextureParameters(gl, texture, {
            // Always use NEAREST because this most closely matches Scratch behavior
            minMag: gl.NEAREST
        });
        twgl.setUniforms(this._drawTextureShader, uniforms);
        twgl.drawBufferInfo(gl, this._renderer._bufferInfo, gl.TRIANGLES);
    }

    /**
     * Draw a line on the framebuffer.
     * Note that the point coordinates are in the following coordinate space:
     * +y is down, (0, 0) is the center, and the coords range from (-width / 2, -height / 2) to (height / 2, width / 2).
     * @param {PenAttributes} penAttributes - how the line should be drawn.
     * @param {number} x0 - the X coordinate of the beginning of the line.
     * @param {number} y0 - the Y coordinate of the beginning of the line.
     * @param {number} x1 - the X coordinate of the end of the line.
     * @param {number} y1 - the Y coordinate of the end of the line.
     */
    _drawLineOnBuffer (penAttributes, x0, y0, x1, y1) {
        if (this._renderer._regionId !== this._lineOnBufferDrawRegionId) {
            this._renderer.enterDrawRegion(this._lineOnBufferDrawRegionId);
        }

        const instanced = this.instancedRendering;
        const iters = instanced ? 1 : 6;
        let idx = this.attribute_index;

        if (idx + (PEN_ATTRIBUTE_STRIDE * iters) > PEN_ATTRIBUTE_BUFFER_SIZE) {
            this._flushLines();
            idx = 0;
        }

        const penColor = penAttributes.color4f || DefaultPenAttributes.color4f;
        const quality = this.renderQuality;
        if (quality !== 1) {
            x0 *= quality;
            y0 *= quality;
            x1 *= quality;
            y1 *= quality;
        }

        const lineDiffX = x1 - x0;
        const lineDiffY = y1 - y0;
        const lineLength = (lineDiffX === 0 && lineDiffY === 0)
            ? 0
            : Math.sqrt((lineDiffX * lineDiffX) + (lineDiffY * lineDiffY));

        const diameter = penAttributes.diameter || DefaultPenAttributes.diameter;
        const lineThickness = quality === 1 ? diameter : diameter * quality;

        const a = penColor[3];
        const r = penColor[0] * a;
        const g = penColor[1] * a;
        const b = penColor[2] * a;
        const data = this.attribute_data;

        if (instanced) {
            data[idx] = r;
            data[idx + 1] = g;
            data[idx + 2] = b;
            data[idx + 3] = a;
            data[idx + 4] = lineThickness;
            data[idx + 5] = lineLength;
            data[idx + 6] = x0;
            data[idx + 7] = -y0;
            data[idx + 8] = lineDiffX;
            data[idx + 9] = -lineDiffY;
            this.attribute_index = idx + 10;
        } else {
            for (let i = 0; i < 6; i++) {
                data[idx] = r;
                data[idx + 1] = g;
                data[idx + 2] = b;
                data[idx + 3] = a;
                data[idx + 4] = lineThickness;
                data[idx + 5] = lineLength;
                data[idx + 6] = x0;
                data[idx + 7] = -y0;
                data[idx + 8] = lineDiffX;
                data[idx + 9] = -lineDiffY;
                idx += 10;
            }
            this.attribute_index = idx;
        }
    }

    _flushLines () {
        /** @type {WebGLRenderingContext} */
        const gl = this._renderer.gl;
        const count = this.attribute_index;
        if (count === 0) return;

        if (this._vao) {
            gl.bindVertexArray(this._vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.attribute_glbuffer);
            const srcData = (this._wasmPen && this._wasmPen.floatLen() === count)
                ? (this._wasmPen.getView() || this.attribute_data)
                : this.attribute_data;
            // Orphan VBO storage to avoid ANGLE/D3D11 pipeline stalls, then upload zero-copy slice
            gl.bufferData(gl.ARRAY_BUFFER, PEN_ATTRIBUTE_BUFFER_SIZE * 4, gl.STREAM_DRAW);
            if (this._isWebGL2) {
                gl.bufferSubData(gl.ARRAY_BUFFER, 0, srcData, 0, count);
            } else {
                gl.bufferSubData(gl.ARRAY_BUFFER, 0, srcData.subarray(0, count));
            }
            this.glDrawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count / PEN_ATTRIBUTE_STRIDE);
            gl.bindVertexArray(null);
            this.attribute_index = 0;
            if (this._wasmPen) {
                this._wasmPen.clear();
            }
            this._silhouetteDirty = true;
            return;
        }

        gl.bindBuffer(gl.ARRAY_BUFFER, this.attribute_glbuffer);
        if (this._isWebGL2) {
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.attribute_data, 0, count);
        } else {
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(this.attribute_data.buffer, 0, count));
        }

        gl.enableVertexAttribArray(this.a_lineColor_loc);
        gl.vertexAttribPointer(
            this.a_lineColor_loc,
            4, gl.FLOAT, false,
            PEN_ATTRIBUTE_STRIDE_BYTES, 0
        );

        gl.enableVertexAttribArray(this.a_lineThicknessAndLength_loc);
        gl.vertexAttribPointer(
            this.a_lineThicknessAndLength_loc,
            2, gl.FLOAT, false,
            PEN_ATTRIBUTE_STRIDE_BYTES, 4 * 4
        );

        gl.enableVertexAttribArray(this.a_penPoints_loc);
        gl.vertexAttribPointer(
            this.a_penPoints_loc,
            4, gl.FLOAT, false,
            PEN_ATTRIBUTE_STRIDE_BYTES, 6 * 4
        );

        if (this.instancedRendering) {
            this.glVertexAttribDivisor(this.a_lineColor_loc, 1);
            this.glVertexAttribDivisor(this.a_lineThicknessAndLength_loc, 1);
            this.glVertexAttribDivisor(this.a_penPoints_loc, 1);

            this.glDrawArraysInstanced(
                gl.TRIANGLE_STRIP,
                0, 4,
                count / PEN_ATTRIBUTE_STRIDE
            );

            this.glVertexAttribDivisor(this.a_lineColor_loc, 0);
            this.glVertexAttribDivisor(this.a_lineThicknessAndLength_loc, 0);
            this.glVertexAttribDivisor(this.a_penPoints_loc, 0);
        } else {
            gl.drawArrays(gl.TRIANGLES, 0, count / PEN_ATTRIBUTE_STRIDE);
        }

        this.attribute_index = 0;
        if (this._wasmPen) {
            this._wasmPen.clear();
        }
        this._silhouetteDirty = true;
    }

    /**
     * React to a change in the renderer's native size.
     * @param {object} event - The change event.
     */
    onNativeSizeChanged (event) {
        // tw: keep track of native size
        this._nativeSize = event.newSize;
        this._setCanvasSize([
            event.newSize[0] * this.renderQuality,
            event.newSize[1] * this.renderQuality
        ]);
        this.emitWasAltered();
    }

    /**
     * Set the size of the pen canvas.
     * @param {Array<int>} canvasSize - the new width and height for the canvas.
     * @private
     */
    _setCanvasSize (canvasSize) {
        const [width, height] = canvasSize;

        // tw: do not resize if new size === old size
        if (this._size && this._size[0] === width && this._size[1] === height) {
            return;
        }

        this._size = canvasSize;
        // tw: use native size for Drawable positioning logic
        this._rotationCenter[0] = this._nativeSize[0] / 2;
        this._rotationCenter[1] = this._nativeSize[1] / 2;

        const gl = this._renderer.gl;

        // tw: store current texture to redraw it later
        const oldTexture = this._texture;

        this._texture = twgl.createTexture(
            gl,
            {
                mag: gl.NEAREST,
                min: gl.NEAREST,
                wrap: gl.CLAMP_TO_EDGE,
                width,
                height
            }
        );

        const attachments = [
            {
                format: gl.RGBA,
                attachment: this._texture
            }
        ];

        if (this._framebuffer) {
            // tw: resize framebuffer info doesn't work here, so always make a new framebuffer
            // twgl.resizeFramebufferInfo(gl, this._framebuffer, attachments, width, height);
            this._framebuffer = twgl.createFramebufferInfo(gl, attachments, width, height);
        } else {
            this._framebuffer = twgl.createFramebufferInfo(gl, attachments, width, height);
        }

        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        // tw: preserve old texture when resizing
        if (oldTexture) {
            this._drawPenTexture(oldTexture);
        }

        this._silhouettePixels = new Uint8Array(Math.floor(width * height * 4));
        this._silhouetteImageData = new ImageData(width, height);

        this._silhouetteDirty = true;
    }

    // tw: sets the "quality" of the pen skin
    setRenderQuality (quality) {
        if (this.renderQuality === quality) {
            return;
        }
        this.renderQuality = quality;
        this._setCanvasSize([Math.round(this._nativeSize[0] * quality), Math.round(this._nativeSize[1] * quality)]);
    }

    /**
     * If there have been pen operations that have dirtied the canvas, update
     * now before someone wants to use our silhouette.
     */
    updateSilhouette () {
        if (this._silhouetteDirty) {
            this._renderer.enterDrawRegion(this._usePenBufferDrawRegionId);
            // Sample the framebuffer's pixels into the silhouette instance
            const gl = this._renderer.gl;
            gl.readPixels(
                0, 0,
                this._size[0], this._size[1],
                gl.RGBA, gl.UNSIGNED_BYTE, this._silhouettePixels
            );

            this._silhouetteImageData.data.set(this._silhouettePixels);
            this._silhouette.update(this._silhouetteImageData, true /* isPremultiplied */);

            this._silhouetteDirty = false;
        }
    }
}

module.exports = PenSkin;
