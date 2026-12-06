const fs = require('fs');
const fsPromises = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const {app} = require('electron');
const privilegedFetch = require('./fetch');

const BUNDLED_LIBRARY_DIR = path.resolve(__dirname, '../dist-library-files');
const MANIFEST_PATH = path.resolve(__dirname, '../scripts/library-files.json');

const getUserOfflineDir = () => path.join(app.getPath('userData'), 'offline-assets');

let manifestCache = null;
const getManifest = () => {
  if (!manifestCache) {
    try {
      manifestCache = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf-8'));
    } catch (error) {
      console.error('Failed to read library-files.json manifest:', error);
      manifestCache = [];
    }
  }
  return manifestCache;
};

const brotliCompress = (buffer) => new Promise((resolve, reject) => {
  zlib.brotliCompress(buffer, (err, res) => {
    if (err) {
      reject(err);
    } else {
      resolve(res);
    }
  });
});

const computeMD5 = (buffer) => crypto.createHash('md5').update(buffer).digest('hex');

const bundledFiles = new Set();
const userFiles = new Set();
let storageBytes = 0;
let indexPromise = null;

const refreshIndex = async () => {
  bundledFiles.clear();
  userFiles.clear();
  storageBytes = 0;

  try {
    const entries = await fsPromises.readdir(BUNDLED_LIBRARY_DIR);
    for (const file of entries) {
      if (file.endsWith('.br')) {
        bundledFiles.add(file.slice(0, -3));
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Failed to index bundled library files:', error);
    }
  }

  const userDir = getUserOfflineDir();
  try {
    const entries = await fsPromises.readdir(userDir, {withFileTypes: true});
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.br')) continue;
      userFiles.add(entry.name.slice(0, -3));
      try {
        const stat = await fsPromises.stat(path.join(userDir, entry.name));
        storageBytes += stat.size;
      } catch (_) {
        // Ignore stat race
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Failed to index user offline assets:', error);
    }
  }
};

const ensureIndexed = () => {
  if (!indexPromise) {
    indexPromise = refreshIndex().catch(error => {
      console.error(error);
    });
  }
  return indexPromise;
};

/**
 * Check if an asset filename (e.g. "<md5>.svg") exists in either the bundled
 * minimal pack or the user's persistent offline-assets directory.
 * @param {string} md5ext
 * @returns {Promise<boolean>}
 */
const hasLocalAsset = async (md5ext) => {
  await ensureIndexed();
  return bundledFiles.has(md5ext) || userFiles.has(md5ext);
};

/**
 * Resolve the absolute `.br` file path for a library asset if available locally,
 * checking the bundled pack first and then the persistent user offline pack.
 * @param {string} md5ext
 * @returns {string|null}
 */
const resolveLocalAssetBrotliPath = (md5ext) => {
  const safeName = path.basename(String(md5ext || ''));
  if (!safeName || safeName !== md5ext || safeName.includes('..')) {
    return null;
  }
  if (bundledFiles.has(safeName)) {
    return path.join(BUNDLED_LIBRARY_DIR, `${safeName}.br`);
  }
  if (userFiles.has(safeName)) {
    return path.join(getUserOfflineDir(), `${safeName}.br`);
  }
  // Fallback disk check in case index wasn't ready yet
  const bundledCandidate = path.join(BUNDLED_LIBRARY_DIR, `${safeName}.br`);
  if (fs.existsSync(bundledCandidate)) {
    bundledFiles.add(safeName);
    return bundledCandidate;
  }
  const userCandidate = path.join(getUserOfflineDir(), `${safeName}.br`);
  if (fs.existsSync(userCandidate)) {
    userFiles.add(safeName);
    return userCandidate;
  }
  return null;
};

// Download state & subscribers
const listeners = new Set();
const downloadState = {
  downloading: false,
  cancelRequested: false,
  completed: 0,
  total: 0,
  failed: 0,
  error: null
};
let activeDownloadPromise = null;
let lastNotifyTime = 0;

const getStatusSync = () => {
  const manifest = getManifest();
  const totalAssets = manifest.length;
  let installedCount = 0;
  for (let i = 0; i < manifest.length; i++) {
    const asset = manifest[i];
    const ext = path.extname(asset.src);
    const key = `${asset.md5}${ext}`;
    if (bundledFiles.has(key) || userFiles.has(key)) {
      installedCount++;
    }
  }
  return {
    totalAssets,
    bundledCount: bundledFiles.size,
    downloadedCount: userFiles.size,
    installedCount,
    isFullInstalled: totalAssets > 0 && installedCount >= totalAssets,
    storageBytes,
    storageDir: getUserOfflineDir(),
    downloading: downloadState.downloading,
    completed: downloadState.completed,
    total: downloadState.total,
    failed: downloadState.failed,
    error: downloadState.error
  };
};

const getStatus = async () => {
  await ensureIndexed();
  return getStatusSync();
};

const notifyListeners = (force = false) => {
  const now = Date.now();
  if (!force && now - lastNotifyTime < 120) {
    return;
  }
  lastNotifyTime = now;
  const status = getStatusSync();
  for (const cb of listeners) {
    try {
      cb(status);
    } catch (_) {
      // Ignore subscriber errors
    }
  }
};

const subscribe = (cb) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

const fetchAssetWithRetry = async (url, expectedMd5, attempts = 3) => {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (downloadState.cancelRequested) {
      return null;
    }
    try {
      const buffer = await privilegedFetch(url);
      const actualMd5 = computeMD5(buffer);
      if (expectedMd5 && actualMd5 !== expectedMd5) {
        throw new Error(`MD5 mismatch for ${url}`);
      }
      return buffer;
    } catch (err) {
      lastError = err;
      if (attempt < attempts && !downloadState.cancelRequested) {
        await new Promise(resolve => setTimeout(resolve, 400 * attempt));
      }
    }
  }
  throw lastError || new Error(`Failed to fetch ${url}`);
};

const startDownload = async () => {
  await ensureIndexed();
  if (downloadState.downloading) {
    return getStatusSync();
  }

  const manifest = getManifest();
  const userDir = getUserOfflineDir();
  await fsPromises.mkdir(userDir, {recursive: true});

  const queue = [];
  for (let i = 0; i < manifest.length; i++) {
    const asset = manifest[i];
    const ext = path.extname(asset.src);
    const md5ext = `${asset.md5}${ext}`;
    if (!bundledFiles.has(md5ext) && !userFiles.has(md5ext)) {
      queue.push({asset, md5ext});
    }
  }

  if (queue.length === 0) {
    downloadState.downloading = false;
    downloadState.completed = 0;
    downloadState.total = 0;
    downloadState.failed = 0;
    downloadState.error = null;
    notifyListeners(true);
    return getStatusSync();
  }

  downloadState.downloading = true;
  downloadState.cancelRequested = false;
  downloadState.completed = 0;
  downloadState.total = queue.length;
  downloadState.failed = 0;
  downloadState.error = null;
  notifyListeners(true);

  const CONCURRENCY = 10;
  const worker = async () => {
    while (queue.length > 0 && !downloadState.cancelRequested) {
      const item = queue.shift();
      if (!item) break;
      const {asset, md5ext} = item;
      const finalPath = path.join(userDir, `${md5ext}.br`);
      const tempPath = `${finalPath}.tmp`;
      try {
        const rawData = await fetchAssetWithRetry(asset.src, asset.md5, 3);
        if (!rawData || downloadState.cancelRequested) {
          break;
        }
        const compressed = await brotliCompress(rawData);
        if (downloadState.cancelRequested) {
          break;
        }
        await fsPromises.writeFile(tempPath, compressed);
        await fsPromises.rename(tempPath, finalPath);
        userFiles.add(md5ext);
        storageBytes += compressed.byteLength;
        downloadState.completed++;
      } catch (err) {
        try {
          await fsPromises.rm(tempPath, {force: true});
        } catch (_) {
          // ignore cleanup error
        }
        if (!downloadState.cancelRequested) {
          downloadState.failed++;
          downloadState.completed++;
          if (!downloadState.error) {
            downloadState.error = err && err.message ? err.message : String(err);
          }
        }
      }
      notifyListeners(false);
    }
  };

  activeDownloadPromise = Promise.all(
    Array.from({length: Math.min(CONCURRENCY, queue.length)}, () => worker())
  ).finally(() => {
    const wasCancelled = downloadState.cancelRequested;
    downloadState.downloading = false;
    downloadState.cancelRequested = false;
    if (wasCancelled) {
      downloadState.error = null;
    } else if (downloadState.failed > 0) {
      downloadState.error = `${downloadState.failed} asset(s) failed to download. Click Retry to download the remaining files.`;
    }
    activeDownloadPromise = null;
    notifyListeners(true);
  });

  return getStatusSync();
};

const cancelDownload = async () => {
  if (downloadState.downloading) {
    downloadState.cancelRequested = true;
    if (activeDownloadPromise) {
      try {
        await activeDownloadPromise;
      } catch (_) {
        // ignore
      }
    }
  }
  notifyListeners(true);
  return getStatusSync();
};

const removeOfflineLibrary = async () => {
  await cancelDownload();
  const userDir = getUserOfflineDir();
  try {
    await fsPromises.rm(userDir, {recursive: true, force: true});
  } catch (error) {
    console.error('Failed to remove offline assets directory:', error);
    throw error;
  }
  userFiles.clear();
  storageBytes = 0;
  downloadState.completed = 0;
  downloadState.total = 0;
  downloadState.failed = 0;
  downloadState.error = null;
  notifyListeners(true);
  return getStatusSync();
};

module.exports = {
  ensureIndexed,
  hasLocalAsset,
  resolveLocalAssetBrotliPath,
  getStatus,
  startDownload,
  cancelDownload,
  removeOfflineLibrary,
  subscribe
};
