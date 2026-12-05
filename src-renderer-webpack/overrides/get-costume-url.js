import storage from 'scratch-gui/src/lib/storage';
import {inlineSvgFonts} from '@turbowarp/scratch-svg-renderer';
import {getAssetSessionId} from '../editor/gui/turborust-costume-cache.js';

// Contains 'font-family', but doesn't only contain 'font-family="none"'
const HAS_FONT_REGEXP = 'font-family(?!="none")';
const HAS_FONT_RE = new RegExp(HAS_FONT_REGEXP);

const MAX_CACHE_ENTRIES = 4096;
/** @type {Map<string, string>} */
const urlCache = new Map();

const FORMAT_TO_MIME = {
    svg: 'image/svg+xml;charset=utf-8',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp'
};

const getMimeType = (asset) => {
    const fmt = asset.dataFormat && String(asset.dataFormat).toLowerCase();
    if (fmt && FORMAT_TO_MIME[fmt]) {
        return FORMAT_TO_MIME[fmt];
    }
    if (asset.assetType && asset.assetType.contentType) {
        return asset.assetType.contentType;
    }
    return 'application/octet-stream';
};

const putInCache = (key, url) => {
    if (urlCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = urlCache.keys().next().value;
        const oldestUrl = urlCache.get(oldestKey);
        urlCache.delete(oldestKey);
        if (oldestUrl && oldestUrl.startsWith('blob:') && typeof URL !== 'undefined' && URL.revokeObjectURL) {
            setTimeout(() => {
                try {
                    URL.revokeObjectURL(oldestUrl);
                } catch (_) {
                    // ignore
                }
            }, 5000);
        }
    }
    urlCache.set(key, url);
};

/**
 * High-speed LRU Blob ObjectURL cache for Scratch costume/sprite thumbnails.
 * Replaces scratch-gui's 1-entry base64 data-URI cache so switching sprites,
 * scrolling hundreds of costumes, and re-rendering thumbnails require zero
 * base64 encoding and O(1) cache hits.
 * @param {*} asset
 * @returns {string}
 */
const getFullCostumeUrl = function (asset) {
    if (!asset) return '';
    const byteLength = asset.data ? asset.data.byteLength : 0;
    const key = `${asset.assetId}:${asset.dataFormat || ''}:${byteLength}`;

    const cached = urlCache.get(key);
    if (cached !== undefined) {
        // Refresh LRU recency
        urlCache.delete(key);
        urlCache.set(key, cached);
        return cached;
    }

    let url;
    const canUseBlobUrl = (
        typeof Blob !== 'undefined' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function' &&
        asset.data
    );

    if (asset.assetType === storage.AssetType.ImageVector) {
        const svgString = asset.decodeText();
        if (HAS_FONT_RE.test(svgString)) {
            const svgText = inlineSvgFonts(svgString);
            if (canUseBlobUrl) {
                url = URL.createObjectURL(new Blob([svgText], {type: 'image/svg+xml;charset=utf-8'}));
            } else {
                url = `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`;
            }
        } else if (canUseBlobUrl) {
            url = URL.createObjectURL(new Blob([asset.data], {type: 'image/svg+xml;charset=utf-8'}));
        } else {
            url = asset.encodeDataURI();
        }
    } else if (canUseBlobUrl) {
        url = URL.createObjectURL(new Blob([asset.data], {type: getMimeType(asset)}));
    } else {
        url = asset.encodeDataURI();
    }

    putInCache(key, url);
    return url;
};

/**
 * Thumbnail-optimized costume URL resolver for the Costume Editor sidebar & Sprite Selector.
 * Serves native Rust `96x72` PNG thumbnails via `turborust-asset://thumb/...` for large bitmaps
 * (> 16 KiB) in the active session so scrolling 3,500+ costumes never stalls Chromium decoding
 * full-resolution images. Use `getFullCostumeUrl` for PaintEditor canvas editing.
 * @param {*} asset
 * @returns {string}
 */
const getCostumeUrl = function (asset) {
    if (!asset) return '';
    const sessionId = typeof getAssetSessionId === 'function' ? getAssetSessionId() : null;
    const fmt = asset.dataFormat && String(asset.dataFormat).toLowerCase();
    const byteLength = asset.data ? asset.data.byteLength : 0;
    if (
        sessionId &&
        asset.assetId &&
        asset.assetType !== storage.AssetType.ImageVector &&
        byteLength > 16384 &&
        (fmt === 'png' || fmt === 'jpg' || fmt === 'jpeg' || fmt === 'webp' || fmt === 'bmp')
    ) {
        return `turborust-asset://thumb/${encodeURIComponent(sessionId)}/${encodeURIComponent(asset.assetId)}?fmt=${encodeURIComponent(fmt)}`;
    }
    return getFullCostumeUrl(asset);
};

export {
    getCostumeUrl as default,
    getFullCostumeUrl,
    HAS_FONT_REGEXP
};
