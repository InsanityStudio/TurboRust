const path = require('path');

let nativeBinding = null;
let loadAttempted = false;

const loadNativeBinding = () => {
  if (loadAttempted) {
    return nativeBinding;
  }
  loadAttempted = true;

  try {
    nativeBinding = require(path.join(__dirname, '..', 'native'));
  } catch (err) {
    console.warn('TurboRust native core (turborust-core) failed to load; falling back to JS:', err);
    nativeBinding = null;
  }

  return nativeBinding;
};

const toNodeBuffer = (data) => {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  return Buffer.from(data);
};

const isAvailable = () => {
  const binding = loadNativeBinding();
  return !!(
    binding &&
    typeof binding.loadSb3Fast === 'function' &&
    typeof binding.saveSb3Fast === 'function'
  );
};

const isCostumeDecodeAvailable = () => {
  const binding = loadNativeBinding();
  return !!(binding && typeof binding.decodeCostumesFast === 'function');
};

const isSoundDecodeAvailable = () => {
  const binding = loadNativeBinding();
  return !!(binding && typeof binding.decodeSoundsFast === 'function');
};

/**
 * @param {string} filePath
 */
const loadSb3Fast = async (filePath) => {
  const binding = loadNativeBinding();
  if (!binding) {
    throw new Error('turborust-core native module is not available');
  }
  if (typeof binding.loadSb3FastAsync === 'function') {
    return binding.loadSb3FastAsync(filePath);
  }
  return binding.loadSb3Fast(filePath);
};

/**
 * @param {string} filePath
 * @param {string} projectJson
 * @param {Array<{filename: string, data: Uint8Array|Buffer|ArrayBuffer}>} assets
 */
const saveSb3Fast = async (filePath, projectJson, assets) => {
  const binding = loadNativeBinding();
  if (!binding) {
    throw new Error('turborust-core native module is not available');
  }
  const normalizedAssets = assets.map((asset) => ({
    filename: String(asset.filename),
    data: toNodeBuffer(asset.data)
  }));
  if (typeof binding.saveSb3FastAsync === 'function') {
    return binding.saveSb3FastAsync(filePath, projectJson, normalizedAssets);
  }
  return binding.saveSb3Fast(filePath, projectJson, normalizedAssets);
};

/**
 * @param {Array<{assetId: string, format: string, data: Uint8Array|Buffer|ArrayBuffer, scale?: number}>} assets
 */
const decodeCostumesFast = async (assets) => {
  const binding = loadNativeBinding();
  if (!binding || typeof binding.decodeCostumesFast !== 'function') {
    throw new Error('turborust-core decodeCostumesFast is not available');
  }
  const normalized = assets.map((asset) => ({
    assetId: String(asset.assetId),
    format: String(asset.format),
    data: toNodeBuffer(asset.data),
    scale: typeof asset.scale === 'number' ? asset.scale : undefined
  }));
  if (typeof binding.decodeCostumesFastAsync === 'function') {
    return binding.decodeCostumesFastAsync(normalized);
  }
  return binding.decodeCostumesFast(normalized);
};

/**
 * @param {Array<{assetId: string, format: string, data: Uint8Array|Buffer|ArrayBuffer}>} assets
 */
const decodeSoundsFast = async (assets) => {
  const binding = loadNativeBinding();
  if (!binding || typeof binding.decodeSoundsFast !== 'function') {
    throw new Error('turborust-core decodeSoundsFast is not available');
  }
  const normalized = assets.map((asset) => ({
    assetId: String(asset.assetId),
    format: String(asset.format),
    data: toNodeBuffer(asset.data)
  }));
  if (typeof binding.decodeSoundsFastAsync === 'function') {
    return binding.decodeSoundsFastAsync(normalized);
  }
  return binding.decodeSoundsFast(normalized);
};

/**
 * Stream-oriented sound decoder with up to 256 MiB PCM ceiling for `turborust-asset://pcm/...`.
 * @param {{assetId: string, format: string, data: Uint8Array|Buffer|ArrayBuffer}} asset
 */
const decodeSoundStreamFast = async (asset) => {
  const binding = loadNativeBinding();
  if (!binding) {
    throw new Error('turborust-core native module is not available');
  }
  const input = {
    assetId: String(asset.assetId),
    format: String(asset.format),
    data: toNodeBuffer(asset.data)
  };
  if (typeof binding.decodeSoundStreamFastAsync === 'function') {
    const res = await binding.decodeSoundStreamFastAsync(input);
    return Array.isArray(res) ? res[0] : res;
  }
  const fallback = await decodeSoundsFast([input]);
  return Array.isArray(fallback) ? fallback[0] : fallback;
};

const isXmlBuilderAvailable = () => {
  const binding = loadNativeBinding();
  return !!(binding && typeof binding.buildBlocksXmlFast === 'function');
};

const buildBlocksXmlFast = (blocksJson, scripts, commentsJson) => {
  const binding = loadNativeBinding();
  if (!binding || typeof binding.buildBlocksXmlFast !== 'function') {
    return null;
  }
  return binding.buildBlocksXmlFast(blocksJson, scripts, commentsJson || undefined);
};

const preindexProjectJsonFast = (projectJson) => {
  const binding = loadNativeBinding();
  if (!binding || typeof binding.preindexProjectJsonFast !== 'function') {
    return null;
  }
  return binding.preindexProjectJsonFast(projectJson);
};

const buildTargetIrGraphFast = (projectJson) => {
  const binding = loadNativeBinding();
  if (!binding || typeof binding.buildTargetIrGraphFast !== 'function') {
    return null;
  }
  return binding.buildTargetIrGraphFast(projectJson);
};

const isThumbnailAvailable = () => {
  const binding = loadNativeBinding();
  return !!(binding && (typeof binding.generateThumbnailPngFastAsync === 'function' || typeof binding.generateThumbnailPngFast === 'function'));
};

const generateThumbnailPngFast = async (data, format, maxW = 96, maxH = 72) => {
  const binding = loadNativeBinding();
  if (!binding) {
    return null;
  }
  const buf = toNodeBuffer(data);
  if (typeof binding.generateThumbnailPngFastAsync === 'function') {
    return binding.generateThumbnailPngFastAsync(buf, String(format || 'png'), maxW, maxH);
  }
  if (typeof binding.generateThumbnailPngFast === 'function') {
    return binding.generateThumbnailPngFast(buf, String(format || 'png'), maxW, maxH);
  }
  return null;
};

module.exports = {
  isAvailable,
  isCostumeDecodeAvailable,
  isSoundDecodeAvailable,
  isXmlBuilderAvailable,
  isThumbnailAvailable,
  loadSb3Fast,
  saveSb3Fast,
  decodeCostumesFast,
  decodeSoundsFast,
  decodeSoundStreamFast,
  generateThumbnailPngFast,
  buildBlocksXmlFast,
  preindexProjectJsonFast,
  buildTargetIrGraphFast
};
