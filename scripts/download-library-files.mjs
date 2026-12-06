import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as pathUtil from 'node:path';
import { brotliCompress, brotliDecompress } from 'node:zlib';
import { computeMD5, computeSHA256, persistentFetch } from './lib.mjs';

/**
 * @typedef AssetMetadata
 * @property {string} src
 * @property {string} md5
 * @property {string} sha256
 */

const outDirectory = pathUtil.join(import.meta.dirname, '../dist-library-files');

/**
 * Minimal default offline asset set bundled into the installer:
 * - Dango sprite & all of its costumes (Dango, Dango Cat)
 * - Neon Tunnel backdrop
 * - Pop, Meow, and Meow2 sounds
 *
 * Remaining Scratch library assets are fetched on-demand when online or can be
 * downloaded in-app via Settings -> Offline Asset Library.
 */
const MINIMAL_DEFAULT_ASSET_MD5S = new Set([
  'b4ab6b3b69de1bc3ed6a94ace172a0b0', // Dango costume (svg)
  '927d672925e7b99f7813735c484c6922', // Dango Cat costume (svg)
  '57d2b13b2f73d3d878c72810c137b0d6', // Neon Tunnel backdrop (png)
  '83a9787d4cb6f3b7632b4ddfebf74367', // Pop sound (wav)
  '83c36d806dc92327b9e7049a565c6bff', // Meow sound (wav)
  'cf51a0c4088942d95bcc20af13202710'  // Meow2 sound (wav)
]);

/**
 * @param {AssetMetadata[]} remainingAssets List of remaining assets. Modified in-place.
 */
const startDownloading = async (remainingAssets) => {
  while (remainingAssets.length) {
    const asset = remainingAssets.shift();

    const extension = pathUtil.extname(asset.src);
    const assetPath = pathUtil.join(outDirectory, `${asset.md5}${extension}.br`);

    try {
      const compressedData = await fsPromises.readFile(assetPath);
      const decompressedData = await new Promise((resolve, reject) => {
        brotliDecompress(compressedData, (err, res) => {
          if (err) {
            reject(err);
          } else {
            resolve(res);
          }
        });
      });

      const actualMD5 = computeMD5(decompressedData);
      const actualSHA256 = computeSHA256(decompressedData);
      if (actualMD5 !== asset.md5) {
        throw new Error(`MD5 mismatch. Expected ${asset.md5} got ${actualMD5}`);
      }
      if (actualSHA256 !== asset.sha256) {
        throw new Error(`SHA256 mismatch. Expected ${asset.sha256} got ${actualSHA256}`);
      }

      console.log(`Already fetched ${asset.src}`);
      continue;
    } catch (e) {
      if (e.code != 'ENOENT') {
        console.error(e);
      }
    }

    console.log(`Fetching ${asset.src}`);
    const response = await persistentFetch(asset.src);
    const data = await response.arrayBuffer();

    const actualMD5 = computeMD5(data);
    const actualSHA256 = computeSHA256(data);
    if (actualMD5 !== asset.md5) {
      throw new Error(`MD5 mismatch. Expected ${asset.md5} got ${actualMD5}`);
    }
    if (actualSHA256 !== asset.sha256) {
      throw new Error(`SHA256 mismatch. Expected ${asset.sha256} got ${actualSHA256}`);
    }

    const compressedData = await new Promise((resolve, reject) => {
      brotliCompress(data, (err, res) => {
        if (err) {
          reject(err);
        } else {
          resolve(res);
        }
      });
    });

    await fsPromises.writeFile(assetPath, compressedData);
  }
};

const run = async () => {
  const fullMode = process.argv.includes('--full') || process.env.TURBORUST_BUNDLE_FULL_LIBRARY === '1';
  const metadataFile = pathUtil.join(import.meta.dirname, 'library-files.json');
  const allAssets = JSON.parse(fs.readFileSync(metadataFile, 'utf-8'));
  const targetAssets = fullMode
    ? allAssets
    : allAssets.filter(asset => MINIMAL_DEFAULT_ASSET_MD5S.has(asset.md5));

  await fsPromises.mkdir(outDirectory, {
    recursive: true
  });

  // In minimal mode, prune any non-minimal files left over in dist-library-files
  // so lightweight installers never accidentally bundle the full 40 MB pack.
  if (!fullMode) {
    const allowedFiles = new Set(
      targetAssets.map(asset => `${asset.md5}${pathUtil.extname(asset.src)}.br`)
    );
    const existingFiles = await fsPromises.readdir(outDirectory);
    let pruned = 0;
    for (const file of existingFiles) {
      if (!allowedFiles.has(file)) {
        await fsPromises.rm(pathUtil.join(outDirectory, file), {force: true});
        pruned++;
      }
    }
    if (pruned > 0) {
      console.log(`Pruned ${pruned} non-minimal library assets from dist-library-files/`);
    }
  }

  const remainingAssets = targetAssets.slice();
  const concurrentFetches = Math.min(20, Math.max(1, remainingAssets.length));
  await Promise.all(Array(concurrentFetches).fill().map(() => startDownloading(remainingAssets)));

  console.log(
    fullMode
      ? `Downloaded full library (${targetAssets.length} assets).`
      : `Prepared minimal default library (${targetAssets.length} assets). Pass --full to download all ${allAssets.length} assets.`
  );
};

run()
  .catch(err => {
    console.error(err);
    process.exit(1);
  });
