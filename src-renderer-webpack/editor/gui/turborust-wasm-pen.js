import {PenBuffer} from '../../../wasm/pkg/turborust_wasm.js';
import {isWasmReady, getWasmMemory, syncAllViewsAfterJit} from './turborust-wasm-lists.js';

export const createWasmPenBuffer = () => {
    if (!isWasmReady()) {
        return null;
    }
    try {
        const buf = new PenBuffer();
        syncAllViewsAfterJit();
        let cachedMemBuf = null;
        let cachedView = null;
        let cachedPtr = 0;

        const getView = () => {
            const mem = getWasmMemory();
            if (!mem) return null;
            const ptr = buf.data_ptr();
            if (mem.buffer !== cachedMemBuf || ptr !== cachedPtr || !cachedView) {
                cachedMemBuf = mem.buffer;
                cachedPtr = ptr;
                cachedView = new Float32Array(cachedMemBuf, ptr, buf.capacity_floats());
            }
            return cachedView;
        };

        return {
            pushLine (x0, y0, x1, y1, r, g, b, a, diameter, quality) {
                return buf.push_line(x0, y0, x1, y1, r, g, b, a, diameter, quality);
            },
            bindForJit (x, y, penDown, r, g, b, a, diameter, quality, fencing, halfW, halfH) {
                if (typeof buf.bind_for_jit === 'function') {
                    buf.bind_for_jit(x, y, penDown, r, g, b, a, diameter, quality, fencing, halfW, halfH);
                    return true;
                }
                return false;
            },
            floatLen () {
                return buf.float_len();
            },
            clear () {
                buf.clear();
            },
            getView,
            dispose () {
                try {
                    buf.free();
                } catch (_) {
                    // ignore
                }
                cachedView = null;
                cachedMemBuf = null;
            }
        };
    } catch (_) {
        return null;
    }
};
