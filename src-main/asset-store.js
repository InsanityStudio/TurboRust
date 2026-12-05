/**
 * Zero-copy session-scoped asset registry for the `turborust-asset://` protocol.
 *
 * Keeps raw extracted `.sb3` assets and `project.json` resident in the Electron main
 * process so the renderer can stream arbitrarily large assets, decoded RGBA8 bitmaps,
 * and decoded Float32 PCM audio directly via Chromium's Fetch / custom protocol pipeline
 * with zero structured-clone Mojo IPC overhead and zero 128 MiB message limit.
 */

const nodeCrypto = require('crypto');

/**
 * @typedef {object} StoredAsset
 * @property {Buffer} data
 * @property {string} filename
 * @property {string} md5
 * @property {string} format
 * @property {number} width
 * @property {number} height
 */

/**
 * @typedef {object} AssetSession
 * @property {string} id
 * @property {string} projectJson
 * @property {Map<string, StoredAsset>} assets
 */

/** @type {Map<string, AssetSession>} */
const sessions = new Map();

const createSession = () => {
  const id = nodeCrypto.randomBytes(16).toString('hex');
  const session = {
    id,
    projectJson: '',
    assets: new Map(),
    thumbs: new Map()
  };
  sessions.set(id, session);
  return session;
};

const getSession = (sessionId) => sessions.get(sessionId) || null;

const clearSession = (sessionId) => {
  const session = sessions.get(sessionId);
  if (session) {
    session.projectJson = '';
    session.assets.clear();
    session.thumbs.clear();
  }
};

const destroySession = (sessionId) => {
  clearSession(sessionId);
  sessions.delete(sessionId);
};

/**
 * Populate a session with the raw buffers returned by `turborust-core::load_sb3_fast`.
 * Keys each asset by `md5`, `baseName`, and `baseNameWithoutExt` for O(1) lookups.
 *
 * @param {string} sessionId
 * @param {string} projectJson
 * @param {Array<{filename: string, data: Buffer, md5: string, width?: number, height?: number}>} extractedAssets
 */
const populateSession = (sessionId, projectJson, extractedAssets) => {
  const session = sessions.get(sessionId);
  if (!session) {
    return;
  }
  session.projectJson = typeof projectJson === 'string' ? projectJson : '';
  session.assets.clear();
  session.thumbs.clear();

  for (let i = 0; i < extractedAssets.length; i++) {
    const asset = extractedAssets[i];
    const baseName = asset.filename.split('/').pop();
    const dotIdx = baseName.lastIndexOf('.');
    const nameId = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
    const format = dotIdx > 0 ? baseName.slice(dotIdx + 1).toLowerCase() : '';
    const record = {
      data: asset.data,
      filename: asset.filename,
      md5: asset.md5 || '',
      format,
      width: asset.width || 0,
      height: asset.height || 0
    };
    if (asset.md5) {
      session.assets.set(asset.md5, record);
    }
    session.assets.set(baseName, record);
    if (nameId && !session.assets.has(nameId)) {
      session.assets.set(nameId, record);
    }
    if (asset.filename !== baseName) {
      session.assets.set(asset.filename, record);
    }
  }
};

const getAsset = (sessionId, key) => {
  const session = sessions.get(sessionId);
  if (!session) {
    return null;
  }
  return session.assets.get(key) || null;
};

const getThumb = (sessionId, key) => {
  const session = sessions.get(sessionId);
  return session ? (session.thumbs.get(key) || null) : null;
};

const setThumb = (sessionId, key, pngBuf) => {
  const session = sessions.get(sessionId);
  if (session && pngBuf) {
    if (session.thumbs.size > 4096) {
      const oldest = session.thumbs.keys().next().value;
      if (oldest !== undefined) session.thumbs.delete(oldest);
    }
    session.thumbs.set(key, pngBuf);
  }
};

module.exports = {
  createSession,
  getSession,
  clearSession,
  destroySession,
  populateSession,
  getAsset,
  getThumb,
  setThumb
};
