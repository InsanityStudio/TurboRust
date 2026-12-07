/**
 * TurboRust WebGL2 Instanced Sprite Batcher (Rust WASM Frustum Culler & Linear Memory Packer)
 *
 * Batches consecutive drawables in `RenderWebGL._drawThese` that share the same
 * skin WebGLTexture & filter mode and use zero/ghost-only effects into a single
 * `gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count)` GPU draw call using a
 * dedicated WebGL2 VAO (so default VAO 0 bindings remain untouched).
 *
 * When `turborust-wasm` is active, frustum culling and 17-float mat4+ghost packing
 * happen inside Rust `SpriteBatchBuffer` linear memory and upload via zero-copy
 * `Float32Array` slice with `STREAM_DRAW` VBO orphaning.
 */

import {SpriteBatchBuffer} from '../../../wasm/pkg/turborust_wasm.js';
import {isWasmReady, getWasmMemory, syncAllViewsAfterJit} from './turborust-wasm-lists.js';

const MAX_INSTANCES_PER_FLUSH = 4096;
const FLOATS_PER_INSTANCE = 19; // mat4 (16 floats) + effects vec3(ghost, color, brightness)
const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4;

const INSTANCED_VERT = `#version 300 es
precision mediump float;
uniform mat4 u_projectionMatrix;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_texCoord;
layout(location = 2) in vec4 a_col0;
layout(location = 3) in vec4 a_col1;
layout(location = 4) in vec4 a_col2;
layout(location = 5) in vec4 a_col3;
layout(location = 6) in vec3 a_effects;

out vec2 v_texCoord;
out vec3 v_effects;

void main() {
    mat4 model = mat4(a_col0, a_col1, a_col2, a_col3);
    gl_Position = u_projectionMatrix * model * vec4(a_position, 0.0, 1.0);
    v_texCoord = a_texCoord;
    v_effects = a_effects;
}
`;

const INSTANCED_FRAG = `#version 300 es
precision mediump float;
uniform sampler2D u_skin;

in vec2 v_texCoord;
in vec3 v_effects; // x = ghost, y = color, z = brightness
out vec4 outColor;

vec3 convertRGB2HSV(vec3 rgb) {
    const vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    vec4 p = mix(vec4(rgb.bg, K.wz), vec4(rgb.gb, K.xy), step(rgb.b, rgb.g));
    vec4 q = mix(vec4(p.xyw, rgb.r), vec4(rgb.r, p.yzx), step(p.x, rgb.r));
    float d = q.x - min(q.w, q.y);
    const float e = 1.0e-10;
    return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 convertHSV2RGB(vec3 hsv) {
    const vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    vec3 p = abs(fract(hsv.xxx + K.xyz) * 6.0 - K.www);
    return hsv.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), hsv.y);
}

void main() {
    vec4 texColor = texture(u_skin, v_texCoord);
    float ghost = v_effects.x;
    float colorShift = v_effects.y;
    float brightness = v_effects.z;
    if (colorShift == 0.0 && brightness == 0.0) {
        outColor = texColor * ghost;
        return;
    }
    if (texColor.a <= 0.0) {
        outColor = vec4(0.0);
        return;
    }
    vec3 rgb = texColor.rgb / max(texColor.a, 1.0e-3);
    if (colorShift != 0.0) {
        vec3 hsv = convertRGB2HSV(rgb);
        const float minLightness = 0.11 / 2.0;
        const float minSaturation = 0.09;
        if (hsv.z < minLightness) {
            hsv = vec3(0.0, 1.0, minLightness);
        } else if (hsv.y < minSaturation) {
            hsv = vec3(0.0, minSaturation, hsv.z);
        }
        hsv.x = mod(hsv.x + colorShift, 1.0);
        if (hsv.x < 0.0) hsv.x += 1.0;
        rgb = convertHSV2RGB(hsv);
    }
    if (brightness != 0.0) {
        rgb = clamp(rgb + vec3(brightness), vec3(0.0), vec3(1.0));
    }
    outColor = vec4(rgb * texColor.a, texColor.a) * ghost;
}
`;

const compileShader = (gl, type, src) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
    }
    return shader;
};

export class InstancedSpriteBatcher {
    /**
     * @param {WebGL2RenderingContext} gl
     */
    constructor (gl) {
        this.gl = gl;
        this.supported = Boolean(
            gl &&
            typeof gl.drawArraysInstanced === 'function' &&
            typeof gl.createVertexArray === 'function'
        );
        this.program = null;
        this.vao = null;
        this.quadBuffer = null;
        this.instanceBuffer = null;
        this.uProjectionLoc = null;
        this.uSkinLoc = null;
        this.instanceData = new Float32Array(MAX_INSTANCES_PER_FLUSH * FLOATS_PER_INSTANCE);
        this.jsCount = 0;
        /** @type {SpriteBatchBuffer|null} */
        this.wasmBuf = null;
        this.initialized = false;
    }

    _ensureWasmBuf () {
        if (this.wasmBuf) return this.wasmBuf;
        if (isWasmReady()) {
            try {
                this.wasmBuf = new SpriteBatchBuffer();
                syncAllViewsAfterJit();
            } catch (_) {
                this.wasmBuf = null;
            }
        }
        return this.wasmBuf;
    }

    clear () {
        this.jsCount = 0;
        if (this.wasmBuf) {
            this.wasmBuf.clear();
        }
    }

    /**
     * Frustum-cull against stage bounds and pack a sprite's 4x4 model matrix +
     * ghost/color/brightness effects into Rust WASM linear memory (or JS fallback).
     *
     * @returns {number} 1 = packed, 0 = culled offscreen/invisible, 2 = buffer full
     */
    pushMat4Culled (mat, ghost, color, brightness, stageLeft, stageRight, stageBottom, stageTop) {
        const wbuf = this._ensureWasmBuf();
        if (wbuf) {
            return wbuf.push_mat4_culled(
                mat[0], mat[1], mat[2], mat[3],
                mat[4], mat[5], mat[6], mat[7],
                mat[8], mat[9], mat[10], mat[11],
                mat[12], mat[13], mat[14], mat[15],
                ghost, color, brightness,
                stageLeft, stageRight, stageBottom, stageTop
            );
        }
        // JS fallback with identical 2D affine AABB frustum cull
        if (ghost <= 0) return 0;
        const hx = 0.5 * (Math.abs(mat[0]) + Math.abs(mat[4]));
        const hy = 0.5 * (Math.abs(mat[1]) + Math.abs(mat[5]));
        if (
            (mat[12] + hx) < stageLeft ||
            (mat[12] - hx) > stageRight ||
            (mat[13] + hy) < stageBottom ||
            (mat[13] - hy) > stageTop
        ) {
            return 0;
        }
        if (this.jsCount >= MAX_INSTANCES_PER_FLUSH) return 2;
        const off = this.jsCount * FLOATS_PER_INSTANCE;
        const dst = this.instanceData;
        for (let i = 0; i < 16; i++) dst[off + i] = mat[i];
        dst[off + 16] = ghost;
        dst[off + 17] = color;
        dst[off + 18] = brightness;
        this.jsCount++;
        return 1;
    }

    ensureInit () {
        if (this.initialized) {
            return this.supported;
        }
        this.initialized = true;
        if (!this.supported) {
            return false;
        }
        const gl = this.gl;
        try {
            const vs = compileShader(gl, gl.VERTEX_SHADER, INSTANCED_VERT);
            const fs = compileShader(gl, gl.FRAGMENT_SHADER, INSTANCED_FRAG);
            if (!vs || !fs) {
                if (vs) gl.deleteShader(vs);
                if (fs) gl.deleteShader(fs);
                this.supported = false;
                return false;
            }
            const prog = gl.createProgram();
            gl.attachShader(prog, vs);
            gl.attachShader(prog, fs);
            gl.linkProgram(prog);
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
                gl.deleteProgram(prog);
                this.supported = false;
                return false;
            }

            this.program = prog;
            this.uProjectionLoc = gl.getUniformLocation(prog, 'u_projectionMatrix');
            this.uSkinLoc = gl.getUniformLocation(prog, 'u_skin');

            // Interleaved quad matching scratch-render's exact positions & flipped UVs
            const quadData = new Float32Array([
                -0.5, -0.5, 1, 0,
                0.5, -0.5, 0, 0,
                -0.5, 0.5, 1, 1,
                -0.5, 0.5, 1, 1,
                0.5, -0.5, 0, 0,
                0.5, 0.5, 0, 1
            ]);

            this.vao = gl.createVertexArray();
            this.quadBuffer = gl.createBuffer();
            this.instanceBuffer = gl.createBuffer();

            gl.bindVertexArray(this.vao);

            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, quadData, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);

            gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, MAX_INSTANCES_PER_FLUSH * BYTES_PER_INSTANCE, gl.STREAM_DRAW);
            // mat4 columns (locations 2..5)
            for (let col = 0; col < 4; col++) {
                const loc = 2 + col;
                gl.enableVertexAttribArray(loc);
                gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, BYTES_PER_INSTANCE, col * 16);
                gl.vertexAttribDivisor(loc, 1);
            }
            // effects vec3(ghost, color, brightness) (location 6)
            gl.enableVertexAttribArray(6);
            gl.vertexAttribPointer(6, 3, gl.FLOAT, false, BYTES_PER_INSTANCE, 64);
            gl.vertexAttribDivisor(6, 1);

            gl.bindVertexArray(null);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            return true;
        } catch (_) {
            this.supported = false;
            return false;
        }
    }

    /**
     * Draw packed instances sharing `texture` and `minMagFilter` in one GPU draw call.
     * @param {WebGLTexture} texture
     * @param {number} minMagFilter gl.NEAREST or gl.LINEAR
     * @param {Float32Array|Array<number>} projection
     * @param {number} count
     */
    flush (texture, minMagFilter, projection, count) {
        const wbuf = this.wasmBuf;
        const actualCount = wbuf ? wbuf.instance_count() : count;
        if (actualCount <= 0 || !this.ensureInit()) {
            this.clear();
            return;
        }
        const gl = this.gl;
        gl.useProgram(this.program);
        gl.bindVertexArray(this.vao);

        gl.uniformMatrix4fv(this.uProjectionLoc, false, projection);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        if (texture._trMinMag !== minMagFilter) {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minMagFilter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, minMagFilter);
            texture._trMinMag = minMagFilter;
        }
        gl.uniform1i(this.uSkinLoc, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
        // Orphan previous VBO storage so Windows ANGLE/D3D11 never stalls waiting on in-flight draws
        gl.bufferData(gl.ARRAY_BUFFER, MAX_INSTANCES_PER_FLUSH * BYTES_PER_INSTANCE, gl.STREAM_DRAW);

        let uploadSlice = null;
        if (wbuf) {
            const mem = getWasmMemory();
            if (mem) {
                uploadSlice = new Float32Array(mem.buffer, wbuf.data_ptr(), wbuf.float_len());
            }
        }
        if (!uploadSlice) {
            uploadSlice = this.instanceData.subarray(0, actualCount * FLOATS_PER_INSTANCE);
        }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, uploadSlice);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, actualCount);

        // Restore default VAO so stock twgl draw calls stay clean
        gl.bindVertexArray(null);
        this.clear();
    }

    dispose () {
        const gl = this.gl;
        if (this.wasmBuf) {
            try { this.wasmBuf.free(); } catch (_) {}
            this.wasmBuf = null;
        }
        if (!gl) return;
        if (this.vao) gl.deleteVertexArray(this.vao);
        if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer);
        if (this.instanceBuffer) gl.deleteBuffer(this.instanceBuffer);
        if (this.program) gl.deleteProgram(this.program);
        this.vao = null;
        this.quadBuffer = null;
        this.instanceBuffer = null;
        this.program = null;
        this.supported = false;
    }
}

export {MAX_INSTANCES_PER_FLUSH, FLOATS_PER_INSTANCE};
