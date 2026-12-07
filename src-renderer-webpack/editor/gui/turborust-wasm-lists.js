import initWasm, {FastListStore} from '../../../wasm/pkg/turborust_wasm.js';
import wasmUrl from '../../../wasm/pkg/turborust_wasm_bg.wasm';

const EMPTY_F64 = new Float64Array(0);

/** @type {FastListStore | null} */
let store = null;
/** @type {WebAssembly.Memory | null} */
let wasmMemory = null;
/** @type {Record<string, any> | null} */
let wasmRawExports = null;
/** @type {ArrayBuffer | null} */
let lastWasmBuffer = null;
/** @type {Promise<FastListStore | null> | null} */
let initPromise = null;
let initFailed = false;
let nextListSeq = 0;

/**
 * Weakly track active Wasm-backed lists so if `wasm.memory.grow()` detaches the
 * previous ArrayBuffer, every live list's `_trF64` view is rebound immediately.
 * @type {Set<WeakRef<object>>}
 */
const activeWasmRefs = new Set();

const listFinalizer = typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry((storeId) => {
        if (store) {
            try {
                store.remove_list(storeId);
            } catch (_) {
                // Ignore cleanup errors during teardown
            }
        }
    })
    : null;

/**
 * Initialize the Rust WebAssembly FastListStore asynchronously.
 * Safe to call multiple times; never throws (falls back gracefully to JS arrays).
 * @returns {Promise<FastListStore | null>}
 */
export const initWasmLists = () => {
    if (store) return Promise.resolve(store);
    if (initFailed) return Promise.resolve(null);
    if (!initPromise) {
        initPromise = initWasm({module_or_path: wasmUrl})
            .then((wasmExports) => {
                wasmRawExports = wasmExports || null;
                wasmMemory = wasmExports && wasmExports.memory ? wasmExports.memory : null;
                lastWasmBuffer = wasmMemory ? wasmMemory.buffer : null;
                store = new FastListStore();
                return store;
            })
            .catch((err) => {
                initFailed = true;
                // eslint-disable-next-line no-console
                console.warn('[TurboRust] turborust-wasm failed to initialize; falling back to JS lists:', err);
                return null;
            });
    }
    return initPromise;
};

if (typeof window !== 'undefined' && typeof WebAssembly !== 'undefined') {
    initWasmLists();
}

export const isWasmReady = () => store !== null && wasmMemory !== null;
export const getFastListStore = () => store;
export const getWasmMemory = () => wasmMemory;
export const getWasmExports = () => wasmRawExports;

let valListFlushHandler = null;
let valListPool = null;
export const registerValListFlushHandler = (fn) => {
    valListFlushHandler = fn;
};
export const registerValListPool = (pool) => {
    valListPool = pool;
};

const hasActiveValList = (list) => Boolean(
    valListPool &&
    list &&
    list._trValListDirty &&
    list._trValListHandle >= 0 &&
    list._trValListEpoch === valListPool.val_list_epoch()
);

const flushValListIfDirty = (list) => {
    if (list && list._trValListDirty && valListFlushHandler) {
        list._trValListDirty = false;
        valListFlushHandler(list);
    }
};

export const syncListToWasmForJit = (list) => {
    if (!store || !wasmMemory || !list) {
        return false;
    }
    if (list._trValListDirty) {
        // List currently lives in Rust `val_list` (mixed/string); never flush it to JS just to fail numeric promotion!
        return false;
    }
    checkWasmBufferGrowth();
    if (list._trLen < 0) {
        if (!tryPromoteJsToWasm(list)) {
            return false;
        }
    }
    if (list._trHandle < 0) {
        return false;
    }
    store.sync_len_by_handle(list._trHandle, list._trLen);
    return true;
};

export const syncAllViewsAfterJit = () => {
    checkWasmBufferGrowth();
};

export const syncListFromWasmAfterJit = (list) => {
    if (!store || !wasmMemory || !list || list._trHandle < 0 || list._trLen < 0) {
        return;
    }
    checkWasmBufferGrowth();
    const newLen = store.length_by_handle(list._trHandle);
    list._trLen = newLen;
    list._trMutated = 1;
    list._trVersion = (list._trVersion || 0) + 1;
    list._monitorUpToDate = false;
    store.mark_dirty_by_handle(list._trHandle);
    bindListView(list);
};

export const isFastNumber = (value) => typeof value === 'number' && Number.isFinite(value);

export const isNotActuallyZero = (val) => {
    if (typeof val !== 'string') return false;
    for (let i = 0; i < val.length; i++) {
        const code = val.charCodeAt(i);
        if ((code >= 48 && code <= 57) || code === 9) {
            return false;
        }
    }
    return true;
};

const bindListView = (list) => {
    if (!store || !wasmMemory || list._trHandle < 0) return;
    const buf = wasmMemory.buffer;
    const ptr = store.get_data_ptr_by_handle(list._trHandle);
    const cap = store.get_capacity_by_handle(list._trHandle);
    list._trF64 = cap > 0 && ptr > 0 ? new Float64Array(buf, ptr, cap) : EMPTY_F64;
    list._trCap = list._trF64.length;
};

/**
 * Rebind all live Wasm list Float64Array views if Wasm linear memory grew.
 */
const checkWasmBufferGrowth = () => {
    if (!wasmMemory) return;
    const currentBuf = wasmMemory.buffer;
    if (currentBuf === lastWasmBuffer) return;
    lastWasmBuffer = currentBuf;
    for (const ref of activeWasmRefs) {
        const item = ref.deref();
        if (!item) {
            activeWasmRefs.delete(ref);
            continue;
        }
        if (item._trLen >= 0 && item._trHandle >= 0) {
            bindListView(item);
        } else {
            activeWasmRefs.delete(ref);
        }
    }
};

const registerActiveWasmList = (list) => {
    if (typeof WeakRef === 'function') {
        if (!list._trWeakRef) {
            list._trWeakRef = new WeakRef(list);
        }
        activeWasmRefs.add(list._trWeakRef);
    }
};

const unregisterActiveWasmList = (list) => {
    if (list._trWeakRef) {
        activeWasmRefs.delete(list._trWeakRef);
    }
};

const ensureHandle = (list) => {
    if (list._trHandle >= 0) {
        return list._trHandle;
    }
    const handle = store.get_or_create_handle(list._trStoreId);
    list._trHandle = handle;
    if (listFinalizer) {
        listFinalizer.register(list, list._trStoreId, list);
    }
    return handle;
};

const invalidateJsSearchIndex = (list) => {
    list._trJsSearchStreak = 0;
    list._trJsStrMap = null;
    list._trJsNumMap = null;
    list._trJsNonNumStrMap = null;
    list._trVersion = (list._trVersion || 0) + 1;
};

/**
 * Initialize TurboRust Wasm list metadata on a ListSpecializedVariable instance.
 * `_trF64` stays monomorphic Float64Array and `_trLen >= 0` signals active Wasm mode.
 * @param {*} list
 */
export const attachList = (list) => {
    list._trIsList = true;
    list._trStoreId = `${list.id}#${++nextListSeq}`;
    list._trHandle = -1;
    list._trF64 = EMPTY_F64;
    list._trLen = -1;
    list._trCap = -1;
    list._trMutated = 1;
    list._trNumericEligible = true;
    list._trJsValue = [];
    list._trWeakRef = null;
    list._trVersion = 0;
    list._trValListHandle = -1;
    list._trValListEpoch = 0;
    list._trValListVersion = -1;
    list._trValListDirty = false;
    invalidateJsSearchIndex(list);
};

/**
 * Materialize a Wasm-backed list back into a mutable JS Array and deactivate Wasm mode.
 * @param {*} list
 * @returns {Array}
 */
export const demoteToJs = (list) => {
    if (list._trLen < 0) {
        return list._trJsValue;
    }
    checkWasmBufferGrowth();
    const len = list._trLen;
    const f64 = list._trF64;
    const arr = new Array(len);
    for (let i = 0; i < len; i++) {
        arr[i] = f64[i];
    }
    if (store && list._trHandle >= 0) {
        store.clear_list_by_handle(list._trHandle);
    }
    unregisterActiveWasmList(list);
    list._trJsValue = arr;
    list._trLen = -1;
    list._trCap = -1;
    list._trF64 = EMPTY_F64;
    list._trMutated = 1;
    invalidateJsSearchIndex(list);
    return arr;
};

/**
 * Try to promote a numeric JS list into Wasm linear memory with a zero-copy Float64Array view.
 * @param {*} list
 * @returns {boolean}
 */
const tryPromoteJsToWasm = (list) => {
    if (list._trLen >= 0) return true;
    if (!store || !wasmMemory || !list._trNumericEligible) return false;
    const arr = list._trJsValue;
    if (!Array.isArray(arr)) {
        list._trNumericEligible = false;
        return false;
    }
    const len = arr.length;
    for (let i = 0; i < len; i++) {
        if (!isFastNumber(arr[i])) {
            list._trNumericEligible = false;
            return false;
        }
    }
    const handle = ensureHandle(list);
    if (len > 0) {
        store.ensure_capacity_by_handle(handle, Math.max(64, len));
        checkWasmBufferGrowth();
        bindListView(list);
        const f64 = list._trF64;
        for (let i = 0; i < len; i++) {
            f64[i] = arr[i];
        }
    } else {
        store.ensure_capacity_by_handle(handle, 64);
        checkWasmBufferGrowth();
        bindListView(list);
    }
    list._trLen = len;
    list._trMutated = 1;
    list._trJsValue = null;
    invalidateJsSearchIndex(list);
    registerActiveWasmList(list);
    return true;
};

export const setListValue = (list, newValue) => {
    list._trValListDirty = false;
    list._monitorUpToDate = false;
    invalidateJsSearchIndex(list);
    if (!Array.isArray(newValue)) {
        if (list._trLen >= 0 && store && list._trHandle >= 0) {
            store.clear_list_by_handle(list._trHandle);
        }
        unregisterActiveWasmList(list);
        list._trLen = -1;
        list._trCap = -1;
        list._trF64 = EMPTY_F64;
        list._trNumericEligible = false;
        list._trJsValue = newValue;
        return;
    }

    const len = newValue.length;
    if (len === 0) {
        if (list._trLen >= 0) {
            list._trLen = 0;
            list._trMutated = 1;
            list._trNumericEligible = true;
            return;
        }
        if (store && wasmMemory && list._trHandle >= 0) {
            store.clear_list_by_handle(list._trHandle);
            checkWasmBufferGrowth();
            bindListView(list);
            list._trLen = 0;
            list._trMutated = 1;
            list._trNumericEligible = true;
            list._trJsValue = null;
            registerActiveWasmList(list);
        } else {
            list._trLen = -1;
            list._trCap = -1;
            list._trF64 = EMPTY_F64;
            list._trNumericEligible = true;
            list._trJsValue = [];
        }
        return;
    }

    if (store && wasmMemory) {
        let allNumeric = true;
        for (let i = 0; i < len; i++) {
            if (!isFastNumber(newValue[i])) {
                allNumeric = false;
                break;
            }
        }
        if (allNumeric) {
            const handle = ensureHandle(list);
            store.ensure_capacity_by_handle(handle, Math.max(64, len));
            checkWasmBufferGrowth();
            bindListView(list);
            const f64 = list._trF64;
            for (let i = 0; i < len; i++) {
                f64[i] = newValue[i];
            }
            list._trLen = len;
            list._trMutated = 1;
            list._trNumericEligible = true;
            list._trJsValue = null;
            registerActiveWasmList(list);
            return;
        }
    }

    if (list._trLen >= 0 && store && list._trHandle >= 0) {
        store.clear_list_by_handle(list._trHandle);
    }
    unregisterActiveWasmList(list);
    list._trLen = -1;
    list._trCap = -1;
    list._trF64 = EMPTY_F64;
    // Keep eligible if Wasm simply hadn't finished initializing yet when this list loaded.
    list._trNumericEligible = !(store && wasmMemory);
    list._trJsValue = newValue;
};

export const getListValueForExternal = (list) => {
    flushValListIfDirty(list);
    if (list._trLen < 0) {
        // External caller may mutate the returned array directly; invalidate search cache.
        invalidateJsSearchIndex(list);
        return list._trJsValue;
    }
    return demoteToJs(list);
};

export const getMonitorSnapshot = (list) => {
    flushValListIfDirty(list);
    if (list._trLen >= 0) {
        checkWasmBufferGrowth();
        const len = list._trLen;
        const f64 = list._trF64;
        const arr = new Array(len);
        for (let i = 0; i < len; i++) {
            arr[i] = f64[i];
        }
        return arr;
    }
    return list._trJsValue.slice();
};

const toZeroBasedIndex = (index, length) => {
    if (typeof index === 'number') {
        const i = index | 0;
        return i < 1 || i > length ? -1 : i - 1;
    }
    if (index === 'last') {
        return length - 1;
    }
    if (index === 'random' || index === 'any') {
        return length > 0 ? (Math.random() * length) | 0 : -1;
    }
    const i = (+index || 0) | 0;
    return i < 1 || i > length ? -1 : i - 1;
};

export const listLength = (list) => {
    if (hasActiveValList(list)) {
        return valListPool.len_val_list(list._trValListHandle);
    }
    flushValListIfDirty(list);
    return list._trLen >= 0 ? list._trLen : list._trJsValue.length;
};

export const listAdd = (list, item) => {
    if (hasActiveValList(list)) {
        const h = list._trValListHandle;
        if (isFastNumber(item)) {
            valListPool.push_val_list_num(h, item);
        } else {
            valListPool.push_val_list_str(h, String(item));
        }
        list._monitorUpToDate = false;
        return;
    }
    flushValListIfDirty(list);
    if (isFastNumber(item)) {
        if (list._trLen >= 0) {
            checkWasmBufferGrowth();
            if (list._trLen < list._trF64.length) {
                list._trF64[list._trLen++] = item;
                list._trMutated = 1;
                list._trVersion = (list._trVersion || 0) + 1;
                list._monitorUpToDate = false;
                return;
            }
            const newLen = store.grow_and_push_by_handle(list._trHandle, list._trLen, item);
            checkWasmBufferGrowth();
            bindListView(list);
            list._trLen = newLen;
            list._trMutated = 1;
            list._trVersion = (list._trVersion || 0) + 1;
            list._monitorUpToDate = false;
            return;
        }
        if (store && wasmMemory && list._trNumericEligible && (list._trJsValue.length === 0 || list._trJsValue.length >= 32)) {
            if (tryPromoteJsToWasm(list)) {
                listAdd(list, item);
                return;
            }
        }
        invalidateJsSearchIndex(list);
        list._trJsValue.push(item);
        list._monitorUpToDate = false;
        return;
    }

    if (list._trLen >= 0) {
        demoteToJs(list);
    }
    list._trNumericEligible = false;
    invalidateJsSearchIndex(list);
    list._trJsValue.push(item);
    list._monitorUpToDate = false;
};

export const listDeleteAll = (list) => {
    if (hasActiveValList(list)) {
        valListPool.clear_val_list(list._trValListHandle);
        list._monitorUpToDate = false;
        return;
    }
    list._trValListDirty = false;
    if (list._trLen >= 0) {
        list._trLen = 0;
        list._trMutated = 1;
        list._trVersion = (list._trVersion || 0) + 1;
        list._trNumericEligible = true;
        list._monitorUpToDate = false;
        return;
    }
    if (store && wasmMemory && list._trHandle >= 0) {
        store.clear_list_by_handle(list._trHandle);
        checkWasmBufferGrowth();
        bindListView(list);
        list._trLen = 0;
        list._trMutated = 1;
        list._trNumericEligible = true;
        list._trJsValue = null;
        registerActiveWasmList(list);
    } else {
        list._trNumericEligible = true;
        list._trJsValue = [];
    }
    invalidateJsSearchIndex(list);
    list._monitorUpToDate = false;
};

export const listPop = (list) => {
    if (hasActiveValList(list)) {
        valListPool.pop_val_list(list._trValListHandle);
        list._monitorUpToDate = false;
        return;
    }
    flushValListIfDirty(list);
    if (list._trLen > 0) {
        list._trLen--;
        list._trMutated = 1;
        list._trVersion = (list._trVersion || 0) + 1;
        list._monitorUpToDate = false;
        return;
    }
    if (list._trLen === 0) {
        return;
    }
    invalidateJsSearchIndex(list);
    list._trJsValue.pop();
    list._monitorUpToDate = false;
};

export const listDelete = (list, idx, acceptAll = true) => {
    if (idx === 'all') {
        if (acceptAll) {
            listDeleteAll(list);
        }
        return;
    }
    if (hasActiveValList(list)) {
        const h = list._trValListHandle;
        const len = valListPool.len_val_list(h);
        const zeroIdx = toZeroBasedIndex(idx, len);
        if (zeroIdx === -1) return;
        valListPool.delete_val_list(h, zeroIdx);
        list._monitorUpToDate = false;
        return;
    }
    flushValListIfDirty(list);
    if (list._trLen >= 0) {
        const len = list._trLen;
        const zeroIdx = toZeroBasedIndex(idx, len);
        if (zeroIdx === -1) return;
        if (zeroIdx === len - 1) {
            list._trLen = len - 1;
            list._trMutated = 1;
            list._trVersion = (list._trVersion || 0) + 1;
            list._monitorUpToDate = false;
            return;
        }
        // Fast bulk-memory shift inside Rust Wasm
        const newLen = store.delete_synced_by_handle(list._trHandle, len, zeroIdx);
        checkWasmBufferGrowth();
        bindListView(list);
        list._trLen = newLen;
        list._trMutated = 1;
        list._trVersion = (list._trVersion || 0) + 1;
        list._monitorUpToDate = false;
        return;
    }
    const arr = list._trJsValue;
    const zeroIdx = toZeroBasedIndex(idx, arr.length);
    if (zeroIdx === -1) return;
    invalidateJsSearchIndex(list);
    if (zeroIdx === 0) {
        arr.shift();
    } else if (zeroIdx === arr.length - 1) {
        arr.pop();
    } else {
        arr.splice(zeroIdx, 1);
    }
    list._monitorUpToDate = false;
};

export const listInsert = (list, idx, item) => {
    if (hasActiveValList(list)) {
        const h = list._trValListHandle;
        const len = valListPool.len_val_list(h);
        const zeroIdx = toZeroBasedIndex(idx, len + 1);
        if (zeroIdx === -1) return;
        if (isFastNumber(item)) {
            valListPool.insert_val_list_num(h, zeroIdx, item);
        } else {
            valListPool.insert_val_list_str(h, zeroIdx, String(item));
        }
        list._monitorUpToDate = false;
        return;
    }
    flushValListIfDirty(list);
    if (isFastNumber(item)) {
        if (list._trLen < 0 && store && wasmMemory && list._trNumericEligible && list._trJsValue.length === 0) {
            tryPromoteJsToWasm(list);
        }
        if (list._trLen >= 0) {
            checkWasmBufferGrowth();
            const len = list._trLen;
            const zeroIdx = toZeroBasedIndex(idx, len + 1);
            if (zeroIdx === -1) return;
            if (zeroIdx === len && len < list._trF64.length) {
                list._trF64[len] = item;
                list._trLen = len + 1;
                list._trMutated = 1;
                list._trVersion = (list._trVersion || 0) + 1;
                list._monitorUpToDate = false;
                return;
            }
            // Fast bulk-memory shift inside Rust Wasm
            const newLen = store.insert_synced_by_handle(list._trHandle, len, zeroIdx, item);
            checkWasmBufferGrowth();
            bindListView(list);
            list._trLen = newLen;
            list._trMutated = 1;
            list._trVersion = (list._trVersion || 0) + 1;
            list._monitorUpToDate = false;
            return;
        }
        const arr = list._trJsValue;
        const zeroIdx = toZeroBasedIndex(idx, arr.length + 1);
        if (zeroIdx === -1) return;
        invalidateJsSearchIndex(list);
        if (zeroIdx === 0) {
            arr.unshift(item);
        } else if (zeroIdx === arr.length) {
            arr.push(item);
        } else {
            arr.splice(zeroIdx, 0, item);
        }
        list._monitorUpToDate = false;
        return;
    }

    if (list._trLen >= 0) {
        demoteToJs(list);
    }
    const arr = list._trJsValue;
    const zeroIdx = toZeroBasedIndex(idx, arr.length + 1);
    if (zeroIdx === -1) return;
    list._trNumericEligible = false;
    invalidateJsSearchIndex(list);
    if (zeroIdx === 0) {
        arr.unshift(item);
    } else if (zeroIdx === arr.length) {
        arr.push(item);
    } else {
        arr.splice(zeroIdx, 0, item);
    }
    list._monitorUpToDate = false;
};

export const listReplace = (list, idx, item) => {
    if (hasActiveValList(list)) {
        const h = list._trValListHandle;
        const len = valListPool.len_val_list(h);
        const zeroIdx = toZeroBasedIndex(idx, len);
        if (zeroIdx === -1) return;
        if (isFastNumber(item)) {
            valListPool.set_val_list_num(h, zeroIdx, item);
        } else {
            valListPool.set_val_list_str(h, zeroIdx, String(item));
        }
        list._monitorUpToDate = false;
        return;
    }
    flushValListIfDirty(list);
    if (list._trLen >= 0) {
        checkWasmBufferGrowth();
        const zeroIdx = toZeroBasedIndex(idx, list._trLen);
        if (zeroIdx === -1) return;
        if (isFastNumber(item)) {
            list._trF64[zeroIdx] = item;
            list._trMutated = 1;
            list._trVersion = (list._trVersion || 0) + 1;
            list._monitorUpToDate = false;
            return;
        }
        const arr = demoteToJs(list);
        list._trNumericEligible = false;
        arr[zeroIdx] = item;
        list._monitorUpToDate = false;
        return;
    }

    const arr = list._trJsValue;
    const zeroIdx = toZeroBasedIndex(idx, arr.length);
    if (zeroIdx === -1) return;
    if (!isFastNumber(item)) {
        list._trNumericEligible = false;
    }
    invalidateJsSearchIndex(list);
    arr[zeroIdx] = item;
    list._monitorUpToDate = false;
};

export const listGet = (list, idx) => {
    if (list && list._trIsList) {
        if (hasActiveValList(list)) {
            const h = list._trValListHandle;
            const len = valListPool.len_val_list(h);
            const zeroIdx = toZeroBasedIndex(idx, len);
            if (zeroIdx === -1) return '';
            return valListPool.val_list_item_is_str(h, zeroIdx)
                ? valListPool.val_list_item_str(h, zeroIdx)
                : valListPool.val_list_item_num(h, zeroIdx);
        }
        flushValListIfDirty(list);
        if (list._trLen >= 0) {
            checkWasmBufferGrowth();
            const zeroIdx = toZeroBasedIndex(idx, list._trLen);
            return zeroIdx === -1 ? '' : list._trF64[zeroIdx];
        }
        const arr = list._trJsValue;
        const zeroIdx = toZeroBasedIndex(idx, arr.length);
        return zeroIdx === -1 ? '' : arr[zeroIdx];
    }

    if (typeof idx === 'number' && idx >= 1) {
        const item = list[(idx | 0) - 1];
        return item === undefined ? '' : item;
    }
    const zeroIdx = toZeroBasedIndex(idx, list.length);
    return zeroIdx === -1 ? '' : list[zeroIdx];
};

const jsArrayFind = (arr, item) => {
    const itemNumber = +item;
    const itemString = ('' + item).toLowerCase();
    if (itemNumber !== itemNumber || (itemNumber === 0 && isNotActuallyZero(item))) {
        for (let i = 0; i < arr.length; i++) {
            const value = arr[i];
            if (value === item || ('' + value).toLowerCase() === itemString) {
                return i;
            }
        }
        return -1;
    }
    for (let i = 0; i < arr.length; i++) {
        const value = arr[i];
        const n = +value;
        if (n !== n || (n === 0 && isNotActuallyZero(value))) {
            if (('' + value).toLowerCase() === itemString) {
                return i;
            }
        } else if (n === itemNumber) {
            return i;
        }
    }
    return -1;
};

const buildJsSearchIndex = (list) => {
    const arr = list._trJsValue;
    const strMap = new Map();
    const numMap = new Map();
    const nonNumStrMap = new Map();
    for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        const s = ('' + v).toLowerCase();
        if (!strMap.has(s)) {
            strMap.set(s, i);
        }
        const n = +v;
        if (n !== n || (n === 0 && isNotActuallyZero(v))) {
            if (!nonNumStrMap.has(s)) {
                nonNumStrMap.set(s, i);
            }
        } else {
            const canon = n === 0 ? 0 : n;
            if (!numMap.has(canon)) {
                numMap.set(canon, i);
            }
        }
    }
    list._trJsStrMap = strMap;
    list._trJsNumMap = numMap;
    list._trJsNonNumStrMap = nonNumStrMap;
};

const lookupJsSearchIndex = (list, item) => {
    const itemNumber = +item;
    if (itemNumber !== itemNumber || (itemNumber === 0 && isNotActuallyZero(item))) {
        const idx = list._trJsStrMap.get(('' + item).toLowerCase());
        return idx === undefined ? -1 : idx;
    }
    const canon = itemNumber === 0 ? 0 : itemNumber;
    const numIdx = list._trJsNumMap.get(canon);
    const nonNumIdx = list._trJsNonNumStrMap.size > 0
        ? list._trJsNonNumStrMap.get(('' + item).toLowerCase())
        : undefined;
    if (numIdx === undefined) {
        return nonNumIdx === undefined ? -1 : nonNumIdx;
    }
    if (nonNumIdx === undefined) {
        return numIdx;
    }
    return numIdx < nonNumIdx ? numIdx : nonNumIdx;
};

/**
 * High-speed search returning 0-based index or -1, matching Scratch's Cast.compare semantics.
 * Uses zero-copy Wasm SIMD128 + adaptive O(1) Rust hash index for numeric lists,
 * and adaptive O(1) Scratch-parity Map index for string/mixed lists.
 * @param {*} list
 * @param {*} item
 * @returns {number}
 */
export const listFind0 = (list, item) => {
    if (list && list._trIsList) {
        if (hasActiveValList(list)) {
            const h = list._trValListHandle;
            if (isFastNumber(item)) {
                return valListPool.find_val_list_num(h, item);
            }
            return valListPool.find_val_list_str(h, String(item));
        }
        flushValListIfDirty(list);
        if (list._trLen < 0 && store && wasmMemory && list._trNumericEligible && list._trJsValue.length >= 32) {
            tryPromoteJsToWasm(list);
        }
        if (list._trLen >= 0) {
            const n = +item;
            if (!Number.isFinite(n) || (n === 0 && isNotActuallyZero(item))) {
                return -1;
            }
            const mutated = list._trMutated !== 0;
            list._trMutated = 0;
            const res = store.index_of_synced_by_handle(list._trHandle, list._trLen, mutated, n);
            // Building the adaptive hash index may grow Wasm linear memory; rebind views immediately.
            checkWasmBufferGrowth();
            return res;
        }

        if (list._trJsStrMap) {
            return lookupJsSearchIndex(list, item);
        }
        list._trJsSearchStreak++;
        if (list._trJsSearchStreak >= 2 && list._trJsValue.length >= 16) {
            buildJsSearchIndex(list);
            return lookupJsSearchIndex(list, item);
        }
        return jsArrayFind(list._trJsValue, item);
    }
    return jsArrayFind(list, item);
};

export const listContains = (list, item) => listFind0(list, item) !== -1;

export const listContents = (list, compiledMode) => {
    flushValListIfDirty(list);
    if (list._trLen >= 0) {
        checkWasmBufferGrowth();
        const len = list._trLen;
        if (len === 0) return '';
        const f64 = list._trF64;
        const sub = f64.subarray(0, len);
        if (compiledMode) {
            let allSingleChar = true;
            for (let i = 0; i < len; i++) {
                const v = sub[i];
                if (!(v >= 0 && v <= 9 && (v | 0) === v)) {
                    allSingleChar = false;
                    break;
                }
            }
            return allSingleChar ? sub.join('') : sub.join(' ');
        }
        return sub.join(' ');
    }

    const arr = list._trJsValue;
    if (compiledMode) {
        for (let i = 0; i < arr.length; i++) {
            if ((arr[i] + '').length !== 1) {
                return arr.join(' ');
            }
        }
        return arr.join('');
    }
    let allSingleLetters = true;
    for (let i = 0; i < arr.length; i++) {
        const listItem = arr[i];
        if (!((typeof listItem === 'string') && (listItem.length === 1))) {
            allSingleLetters = false;
            break;
        }
    }
    return allSingleLetters ? arr.join('') : arr.join(' ');
};

const api = {
    initWasmLists,
    isWasmReady,
    getFastListStore,
    getWasmMemory,
    getWasmExports,
    registerValListFlushHandler,
    registerValListPool,
    syncListToWasmForJit,
    syncListFromWasmAfterJit,
    syncAllViewsAfterJit,
    isFastNumber,
    attachList,
    demoteToJs,
    setListValue,
    getListValueForExternal,
    getMonitorSnapshot,
    listLength,
    listAdd,
    listDeleteAll,
    listPop,
    listDelete,
    listInsert,
    listReplace,
    listGet,
    listFind0,
    listContains,
    listContents
};

if (typeof window !== 'undefined') {
    window.__TURBORUST_WASM_LISTS__ = api;
}

export default api;
