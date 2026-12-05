import {registerMainCachedAssets, clearCostumeCaches} from './turborust-costume-cache.js';

/**
 * Lightweight JSZip-compatible adapter over assets already extracted in parallel
 * by the native Rust `turborust-core` module.
 *
 * Exposes `_turborustMd5` on each entry so `deserialize-assets.js` can skip
 * single-threaded pure-JS MD5 re-hashing of the entire project archive.
 */
const createFastZipAdapter = (assets, sessionId = null) => {
  const fileMap = new Map();
  const entries = [];

  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i];
    const name = asset.filename.replace(/\\/g, '/');
    let cachedBytes = asset.data
      ? (asset.data instanceof Uint8Array ? asset.data : new Uint8Array(asset.data))
      : null;
    const streamKey = asset.md5 || name.split('/').pop();
    const loadBytes = async () => {
      if (cachedBytes) {
        return cachedBytes;
      }
      if (sessionId && typeof fetch === 'function') {
        const res = await fetch(
          `turborust-asset://raw/${encodeURIComponent(sessionId)}/${encodeURIComponent(streamKey)}`
        );
        if (res.ok) {
          cachedBytes = new Uint8Array(await res.arrayBuffer());
          return cachedBytes;
        }
      }
      return new Uint8Array(0);
    };
    const entry = {
      name,
      _turborustMd5: asset.md5 || null,
      async: async (type) => {
        const bytes = await loadBytes();
        if (type === 'uint8array') {
          return bytes;
        }
        if (type === 'arraybuffer') {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
        if (type === 'string' || type === 'text') {
          return new TextDecoder('utf-8').decode(bytes);
        }
        return bytes;
      }
    };
    fileMap.set(name, entry);
    entries.push(entry);
  }

  return {
    file (nameOrRegex) {
      if (typeof nameOrRegex === 'string') {
        const normalized = nameOrRegex.replace(/\\/g, '/');
        return fileMap.get(normalized) || null;
      }
      if (nameOrRegex instanceof RegExp) {
        const matches = [];
        for (let i = 0; i < entries.length; i++) {
          if (nameOrRegex.test(entries[i].name)) {
            matches.push(entries[i]);
          }
        }
        return matches;
      }
      return null;
    }
  };
};

const isNativeCoreAvailable = () => {
  try {
    return (
      typeof EditorPreload !== 'undefined' &&
      typeof EditorPreload.isNativeCoreAvailable === 'function' &&
      EditorPreload.isNativeCoreAvailable()
    );
  } catch (e) {
    return false;
  }
};

/**
 * Loads an `.sb3` project directly via the native Rust parallel extractor,
 * automatically falling back to the JS loader on any error or unsupported format.
 *
 * @param {object} vm Scratch VM instance
 * @param {string} fileId Main-process-authorized file ID
 * @param {() => Promise<*>} fallbackFn JS loader fallback
 */
const loadSb3FastWithFallback = async (vm, fileId, fallbackFn) => {
  if (
    isNativeCoreAvailable() &&
    typeof EditorPreload.loadSb3Fast === 'function' &&
    vm &&
    typeof vm.deserializeProject === 'function'
  ) {
    try {
      const result = await EditorPreload.loadSb3Fast(fileId);
      if (result && Array.isArray(result.assets)) {
        let projectJsonText = result.projectJson;
        if (!projectJsonText && result.streamed && result.sessionId && typeof fetch === 'function') {
          const jsonRes = await fetch(`turborust-asset://json/${encodeURIComponent(result.sessionId)}`);
          if (jsonRes.ok) {
            projectJsonText = await jsonRes.text();
          }
        }
        if (typeof projectJsonText === 'string') {
          const parsed = JSON.parse(projectJsonText);
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed.targets)) {
            parsed.projectVersion = 3;
            // Eagerly decode each target's active costume + first 32 costumes (and all costumes of
            // UI sprites <= 800 costumes like Open City's OC_UI) so title screens & loading panels
            // are 100% crisp on frame 0 while thousands of 3D world costumes pre-warm in the background.
            const activeKeys = new Set();
            for (let t = 0; t < parsed.targets.length; t++) {
              const target = parsed.targets[t];
              const costumes = target && Array.isArray(target.costumes) ? target.costumes : null;
              if (costumes && costumes.length > 0) {
                const idx = Math.max(0, Math.min(costumes.length - 1, Number(target.currentCostume) || 0));
                const active = costumes[idx];
                if (active) {
                  if (active.assetId) activeKeys.add(active.assetId);
                  if (active.md5ext) activeKeys.add(active.md5ext);
                }
                const eagerCount = costumes.length <= 800 ? costumes.length : Math.min(32, costumes.length);
                for (let c = 0; c < eagerCount; c++) {
                  const item = costumes[c];
                  if (item) {
                    if (item.assetId) activeKeys.add(item.assetId);
                    if (item.md5ext) activeKeys.add(item.md5ext);
                  }
                }
              }
            }
            if (Array.isArray(result.irGraph)) {
              const graphByTarget = new Map();
              for (let g = 0; g < result.irGraph.length; g++) {
                const tg = result.irGraph[g];
                const procMap = new Map();
                if (tg && Array.isArray(tg.procedures)) {
                  for (let p = 0; p < tg.procedures.length; p++) {
                    const pm = tg.procedures[p];
                    if (pm && pm.proccode) procMap.set(pm.proccode, pm);
                  }
                }
                if (tg && tg.name) graphByTarget.set(tg.name, procMap);
              }
              globalThis.__trIrGraphByTarget = graphByTarget;
            } else {
              globalThis.__trIrGraphByTarget = null;
            }
            registerMainCachedAssets(result.assets, {
              sessionId: result.sessionId || null,
              activeKeys
            });
            try {
              const fastZip = createFastZipAdapter(result.assets, result.sessionId || null);
              await vm.deserializeProject(parsed, fastZip);
              await vm.runtime.handleProjectLoaded();
            } finally {
              clearCostumeCaches();
            }
            return {
              name: result.name,
              type: result.type,
              usedRust: true
            };
          }
        }
      }
    } catch (err) {
      clearCostumeCaches();
      console.warn('TurboRust native loadSb3Fast failed, falling back to JS loader:', err);
    }
  }
  return fallbackFn();
};

/**
 * Saves an `.sb3` project directly via the native Rust parallel packer,
 * automatically falling back to the JSZip streaming saver on any error.
 *
 * @param {object} vm Scratch VM instance
 * @param {string} fileId Main-process-authorized file ID
 * @param {() => Promise<void>} fallbackFn JSZip streaming saver fallback
 */
const saveSb3FastWithFallback = async (vm, fileId, fallbackFn) => {
  if (
    isNativeCoreAvailable() &&
    typeof EditorPreload.saveSb3Fast === 'function' &&
    vm &&
    typeof vm.toJSON === 'function' &&
    typeof vm.serializeAssets === 'function'
  ) {
    try {
      const projectJson = vm.toJSON();
      const assetDescs = vm.serializeAssets();
      const assets = assetDescs.map((desc) => ({
        filename: desc.fileName,
        data: desc.fileContent instanceof Uint8Array
          ? desc.fileContent
          : new Uint8Array(desc.fileContent)
      }));
      const res = await EditorPreload.saveSb3Fast(fileId, projectJson, assets);
      if (res && res.ok) {
        return true;
      }
    } catch (err) {
      console.warn('TurboRust native saveSb3Fast failed, falling back to JS saver:', err);
    }
  }
  await fallbackFn();
  return false;
};

export {
  createFastZipAdapter,
  isNativeCoreAvailable,
  loadSb3FastWithFallback,
  saveSb3FastWithFallback
};
