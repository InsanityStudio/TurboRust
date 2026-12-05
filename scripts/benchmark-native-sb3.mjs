import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const JSZip = require('@turbowarp/jszip');
const native = require('../native');
const nativeCore = require('../src-main/native-core.js');

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');

/**
 * Create a realistic synthetic .sb3 archive with many costumes/sounds to test
 * multi-threaded extraction/packaging and round-trip integrity.
 */
async function createSyntheticSb3(outPath, assetCount = 60) {
  const zip = new JSZip();
  const costumes = [];
  const sounds = [];

  for (let i = 0; i < assetCount; i++) {
    if (i % 3 === 0) {
      // Vector SVG costume (~12 KB)
      const paths = [];
      for (let p = 0; p < 80; p++) {
        paths.push(`<path d="M${(i * 7 + p) % 480} ${(p * 11) % 360} L${(p * 17) % 480} ${(i * 13 + p) % 360}" stroke="#704cff" fill="none"/>`);
      }
      const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">${paths.join('')}</svg>`, 'utf-8');
      const hash = md5(svg);
      const filename = `${hash}.svg`;
      zip.file(filename, svg);
      costumes.push({
        name: `costume_${i}`,
        bitmapResolution: 1,
        dataFormat: 'svg',
        assetId: hash,
        md5ext: filename,
        rotationCenterX: 240,
        rotationCenterY: 180
      });
    } else if (i % 3 === 1) {
      // Synthetic WAV sound (~48 KB)
      const wav = Buffer.alloc(48 * 1024);
      wav.write('RIFF', 0);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVEfmt ', 8);
      for (let b = 44; b < wav.length; b++) {
        wav[b] = (b * (i + 3) + (b >> 4)) & 0xff;
      }
      const hash = md5(wav);
      const filename = `${hash}.wav`;
      zip.file(filename, wav);
      sounds.push({
        name: `sound_${i}`,
        dataFormat: 'wav',
        assetId: hash,
        md5ext: filename,
        rate: 44100,
        sampleCount: 12000
      });
    } else {
      // Synthetic PNG-like binary blob (~24 KB)
      const png = Buffer.alloc(24 * 1024);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
      crypto.createHash('sha256').update(`seed-${i}`).digest().copy(png, 8);
      for (let b = 40; b < png.length; b++) {
        png[b] = ((b * 31) ^ (i * 17)) & 0xff;
      }
      const hash = md5(png);
      const filename = `${hash}.png`;
      zip.file(filename, png);
      costumes.push({
        name: `bitmap_${i}`,
        bitmapResolution: 2,
        dataFormat: 'png',
        assetId: hash,
        md5ext: filename,
        rotationCenterX: 120,
        rotationCenterY: 90
      });
    }
  }

  // Pretty-printed project.json (with extra whitespace to verify minification)
  const projectObj = {
    targets: [
      {
        isStage: true,
        name: 'Stage',
        variables: { var1: ['score', 0] },
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: costumes.slice(0, 1),
        sounds: [],
        volume: 100,
        layerOrder: 0,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'on'
      },
      {
        isStage: false,
        name: 'TurboRustSprite',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: 0,
        costumes: costumes.slice(1),
        sounds,
        volume: 100,
        layerOrder: 1,
        visible: true,
        x: 0,
        y: 0,
        size: 100,
        direction: 90,
        draggable: false,
        rotationStyle: 'all around'
      }
    ],
    monitors: [],
    extensions: [],
    meta: {
      semver: '3.0.0',
      vm: '0.2.0',
      agent: 'TurboRust'
    }
  };

  const prettyJson = JSON.stringify(projectObj, null, 2);
  zip.file('project.json', prettyJson);

  const buf = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });
  fs.writeFileSync(outPath, buf);
  return { prettyJsonLength: prettyJson.length, fileSize: buf.length };
}

async function jsLoadSb3(filePath) {
  const raw = fs.readFileSync(filePath);
  const zip = await JSZip.loadAsync(raw);
  const projectJsonText = await zip.file('project.json').async('string');
  const parsed = JSON.parse(projectJsonText);
  const assets = [];
  const entries = Object.values(zip.files).filter((f) => !f.dir && f.name !== 'project.json');
  for (const entry of entries) {
    const data = await entry.async('uint8array');
    assets.push({ filename: entry.name, data });
  }
  return { projectJson: JSON.stringify(parsed), assets };
}

async function jsSaveSb3(filePath, projectJson, assets) {
  const zip = new JSZip();
  zip.file('project.json', JSON.stringify(JSON.parse(projectJson)));
  for (const a of assets) {
    zip.file(a.filename, a.data);
  }
  const buf = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });
  fs.writeFileSync(filePath, buf);
}

async function verifyRoundTrip(label, inputPath, tmpDir) {
  console.log(`\n=== Testing: ${label} (${path.basename(inputPath)}) ===`);
  const outSyncPath = path.join(tmpDir, `${label}-roundtrip-sync.sb3`);
  const outAsyncPath = path.join(tmpDir, `${label}-roundtrip-async.sb3`);
  const outJsPath = path.join(tmpDir, `${label}-js.sb3`);

  // 1. JS baseline load
  const tJsLoad0 = performance.now();
  const jsLoaded = await jsLoadSb3(inputPath);
  const jsLoadMs = performance.now() - tJsLoad0;

  // 2. Rust parallel load (sync)
  const tRustLoad0 = performance.now();
  const rustLoaded = native.loadSb3Fast(inputPath);
  const rustLoadMs = performance.now() - tRustLoad0;

  assert.deepStrictEqual(JSON.parse(rustLoaded.projectJson), JSON.parse(jsLoaded.projectJson), 'project.json mismatch on load');
  assert.strictEqual(rustLoaded.assets.length, jsLoaded.assets.length, 'asset count mismatch on load');

  // Verify every single asset byte-for-byte & md5
  const jsMap = new Map(jsLoaded.assets.map((a) => [a.filename, Buffer.from(a.data)]));
  for (const asset of rustLoaded.assets) {
    const expected = jsMap.get(asset.filename);
    assert.ok(expected, `Missing asset in JS map: ${asset.filename}`);
    assert.strictEqual(Buffer.compare(asset.data, expected), 0, `Byte mismatch for ${asset.filename}`);
    assert.strictEqual(asset.md5, md5(expected), `MD5 mismatch for ${asset.filename}`);
  }

  // 3. JS baseline save
  const tJsSave0 = performance.now();
  await jsSaveSb3(outJsPath, rustLoaded.projectJson, rustLoaded.assets);
  const jsSaveMs = performance.now() - tJsSave0;

  // 4. Rust parallel save (sync)
  const tRustSave0 = performance.now();
  const saveRes = native.saveSb3Fast(
    outSyncPath,
    rustLoaded.projectJson,
    rustLoaded.assets.map((a) => ({ filename: a.filename, data: a.data }))
  );
  const rustSaveMs = performance.now() - tRustSave0;

  assert.ok(saveRes.bytesWritten > 0, 'Saved file should be non-empty');
  assert.strictEqual(saveRes.assetCount, rustLoaded.assets.length, 'Saved assetCount mismatch');

  // 5. Re-load saved .sb3 with BOTH Rust AND JSZip to prove 100% lossless round-trip + compatibility
  const reloadedRust = native.loadSb3Fast(outSyncPath);
  const reloadedJs = await jsLoadSb3(outSyncPath);

  assert.strictEqual(reloadedRust.projectJson, rustLoaded.projectJson, 'Minified project.json changed across round-trip');
  assert.deepStrictEqual(JSON.parse(reloadedJs.projectJson), JSON.parse(rustLoaded.projectJson), 'JSZip failed to read Rust-saved project.json');
  assert.strictEqual(reloadedRust.assets.length, rustLoaded.assets.length, 'Asset count changed across round-trip');
  assert.strictEqual(reloadedJs.assets.length, rustLoaded.assets.length, 'JSZip asset count mismatch');

  for (const asset of reloadedRust.assets) {
    const expected = jsMap.get(asset.filename);
    assert.strictEqual(Buffer.compare(asset.data, expected), 0, `Round-trip byte mismatch for ${asset.filename}`);
  }

  // 6. Test async Electron main wrapper (`src-main/native-core.js`)
  assert.strictEqual(nativeCore.isAvailable(), true, 'nativeCore.isAvailable() should be true');
  const asyncLoaded = await nativeCore.loadSb3Fast(inputPath);
  assert.strictEqual(asyncLoaded.assets.length, rustLoaded.assets.length, 'Async load asset count mismatch');
  await nativeCore.saveSb3Fast(
    outAsyncPath,
    asyncLoaded.projectJson,
    asyncLoaded.assets.map((a) => ({ filename: a.filename, data: a.data }))
  );
  const asyncReloaded = await nativeCore.loadSb3Fast(outAsyncPath);
  assert.strictEqual(asyncReloaded.projectJson, rustLoaded.projectJson, 'Async round-trip project.json mismatch');

  console.log(`  Assets: ${rustLoaded.assets.length} | Uncompressed: ${(rustLoaded.totalBytes / 1024 / 1024).toFixed(2)} MiB`);
  console.log(`  Load: JSZip ${jsLoadMs.toFixed(2)} ms  vs  Rust ${rustLoadMs.toFixed(2)} ms  (${(jsLoadMs / Math.max(rustLoadMs, 0.01)).toFixed(2)}x)`);
  console.log(`  Save: JSZip ${jsSaveMs.toFixed(2)} ms  vs  Rust ${rustSaveMs.toFixed(2)} ms  (${(jsSaveMs / Math.max(rustSaveMs, 0.01)).toFixed(2)}x)`);
  console.log('  Round-trip verification: PASS (byte-for-byte & MD5 identical, JSZip compatible)');
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turborust-sb3-bench-'));
  try {
    // Test 1: Synthetic multi-asset SB3 project
    const syntheticPath = path.join(tmpDir, 'synthetic-60-assets.sb3');
    const info = await createSyntheticSb3(syntheticPath, 60);
    console.log(`Generated synthetic .sb3 (${(info.fileSize / 1024).toFixed(1)} KiB, pretty project.json=${info.prettyJsonLength} B)`);
    await verifyRoundTrip('synthetic-60', syntheticPath, tmpDir);

    // Verify project.json was actually minified
    const loaded = native.loadSb3Fast(syntheticPath);
    assert.ok(loaded.projectJson.length < info.prettyJsonLength, 'project.json should be minified');
    console.log(`  project.json minification: ${info.prettyJsonLength} B -> ${loaded.projectJson.length} B`);

    // Test 2: Real sample .sb3 bundled in @turbowarp/extensions if available
    const samplesDir = path.join(import.meta.dirname, '..', 'node_modules', '@turbowarp', 'extensions', 'samples');
    if (fs.existsSync(samplesDir)) {
      const sampleFiles = fs.readdirSync(samplesDir).filter((f) => f.endsWith('.sb3'));
      if (sampleFiles.length > 0) {
        const largest = sampleFiles
          .map((f) => ({ name: f, size: fs.statSync(path.join(samplesDir, f)).size }))
          .sort((a, b) => b.size - a.size)[0];
        await verifyRoundTrip('real-sample', path.join(samplesDir, largest.name), tmpDir);
      }
    }

    console.log('\n=== Testing: decodeCostumesFast (PNG + SVG + Scale + Edge-Case Fallback) ===');
    await testAndBenchmarkCostumeDecoding();

    console.log('\nALL TURBORUST-CORE TESTS & BENCHMARKS PASSED!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Minimal pure-JS PNG decoder baseline (parses IHDR + concatenates/inflates IDAT)
 * so we can measure real decode throughput vs Rust `image` + `rayon`.
 */
function jsDecodePngBaseline(buf) {
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const idatChunks = [];
  let offset = 8;
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(offset + 8, offset + 8 + len));
    }
    offset += 12 + len;
    if (type === 'IEND') break;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  return { width, height, rawBytes: raw.length };
}

async function testAndBenchmarkCostumeDecoding() {
  const rootDir = path.join(import.meta.dirname, '..');
  const iconPngPath = path.join(rootDir, 'art', 'icon.png');
  const iconSvgPath = path.join(rootDir, 'art', 'icon.svg');
  const iconPng = fs.readFileSync(iconPngPath);
  const iconSvg = fs.readFileSync(iconSvgPath);

  // 1. Accuracy test on art/icon.png (512x512) and art/icon.svg (1024x1024 at 1x and 0.5x) + edge-case SVG
  const unitBatch = [
    { assetId: 'icon-png', format: 'png', data: iconPng },
    { assetId: 'icon-svg-1x', format: 'svg', data: iconSvg, scale: 1.0 },
    { assetId: 'icon-svg-half', format: 'svg', data: iconSvg, scale: 0.5 },
    {
      assetId: 'edge-foreign-object',
      format: 'svg',
      data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><foreignObject width="64" height="64"><div>hi</div></foreignObject></svg>'),
      scale: 1.0
    }
  ];

  const unitResults = native.decodeCostumesFast(unitBatch);
  assert.strictEqual(unitResults.length, 4, 'Expected 4 decoded results');

  const pngRes = unitResults.find((r) => r.assetId === 'icon-png');
  assert.strictEqual(pngRes.error, undefined, `icon.png failed: ${pngRes.error}`);
  assert.strictEqual(pngRes.width, 512);
  assert.strictEqual(pngRes.height, 512);
  assert.strictEqual(pngRes.rgba.length, 512 * 512 * 4);

  const svg1x = unitResults.find((r) => r.assetId === 'icon-svg-1x');
  assert.strictEqual(svg1x.error, undefined, `icon.svg 1x failed: ${svg1x.error}`);
  assert.strictEqual(svg1x.width, 1024);
  assert.strictEqual(svg1x.height, 1024);
  assert.strictEqual(svg1x.rgba.length, 1024 * 1024 * 4);

  const svgHalf = unitResults.find((r) => r.assetId === 'icon-svg-half');
  assert.strictEqual(svgHalf.error, undefined, `icon.svg 0.5x failed: ${svgHalf.error}`);
  assert.strictEqual(svgHalf.width, 512);
  assert.strictEqual(svgHalf.height, 512);
  assert.strictEqual(svgHalf.rgba.length, 512 * 512 * 4);

  // Verify straight RGBA8 blurple pixel (#704cff => R=112, G=76, B=255, A=255) near top-left interior of icon.svg
  const sampleIdx = (150 * 1024 + 150) * 4;
  assert.strictEqual(svg1x.rgba[sampleIdx], 0x70, 'Expected blurple R=0x70');
  assert.strictEqual(svg1x.rgba[sampleIdx + 1], 0x4c, 'Expected blurple G=0x4c');
  assert.strictEqual(svg1x.rgba[sampleIdx + 2], 0xff, 'Expected blurple B=0xff');
  assert.strictEqual(svg1x.rgba[sampleIdx + 3], 0xff, 'Expected opaque alpha=0xff');

  // Verify edge-case SVG reports error cleanly without breaking the rest of the batch
  const edgeRes = unitResults.find((r) => r.assetId === 'edge-foreign-object');
  assert.ok(edgeRes.error, 'Expected foreignObject SVG to return fallback error');
  assert.strictEqual(edgeRes.width, 0);
  assert.strictEqual(edgeRes.rgba.length, 0);

  // Verify async IPC wrapper (`src-main/native-core.js`)
  const asyncResults = await nativeCore.decodeCostumesFast([
    { assetId: 'async-png', format: 'png', data: iconPng },
    { assetId: 'async-svg', format: 'svg', data: iconSvg, scale: 0.25 }
  ]);
  assert.strictEqual(asyncResults[0].width, 512);
  assert.strictEqual(asyncResults[1].width, 256);
  assert.strictEqual(asyncResults[1].height, 256);

  console.log('  Accuracy & blurple RGBA8 pixel check: PASS (icon.png 512x512, icon.svg 1024x1024 & 512x512, edge fallback OK)');

  // 2. Parallel batch benchmark on real Scratch library PNG + SVG costumes
  const libDir = path.join(rootDir, 'dist-library-files');
  if (fs.existsSync(libDir)) {
    const libFiles = fs.readdirSync(libDir);
    const pngFiles = libFiles.filter((f) => f.endsWith('.png.br')).slice(0, 20);
    const svgFiles = libFiles.filter((f) => f.endsWith('.svg.br')).slice(0, 20);

    const pngBatch = pngFiles.map((f) => ({
      assetId: f.replace('.png.br', ''),
      format: 'png',
      data: zlib.brotliDecompressSync(fs.readFileSync(path.join(libDir, f)))
    }));
    const svgBatch = svgFiles.map((f) => ({
      assetId: f.replace('.svg.br', ''),
      format: 'svg',
      data: zlib.brotliDecompressSync(fs.readFileSync(path.join(libDir, f))),
      scale: 1.0
    }));

    if (pngBatch.length > 0) {
      const tJs0 = performance.now();
      for (const item of pngBatch) {
        jsDecodePngBaseline(item.data);
      }
      const jsPngMs = performance.now() - tJs0;

      const tRust0 = performance.now();
      const rustPngOut = native.decodeCostumesFast(pngBatch);
      const rustPngMs = performance.now() - tRust0;

      const okCount = rustPngOut.filter((r) => !r.error && r.width > 0 && r.rgba.length === r.width * r.height * 4).length;
      assert.strictEqual(okCount, pngBatch.length, 'All library PNGs should decode cleanly');
      console.log(`  Library PNG batch (${pngBatch.length} images): JS inflate ${jsPngMs.toFixed(2)} ms  vs  Rust full RGBA8 decode ${rustPngMs.toFixed(2)} ms  (${(jsPngMs / Math.max(rustPngMs, 0.01)).toFixed(2)}x)`);
    }

    if (svgBatch.length > 0) {
      const tRustSvg0 = performance.now();
      const rustSvgOut = native.decodeCostumesFast(svgBatch);
      const rustSvgMs = performance.now() - tRustSvg0;

      const okSvgs = rustSvgOut.filter((r) => !r.error && r.width > 0 && r.rgba.length === r.width * r.height * 4);
      assert.ok(okSvgs.length > 0, 'Expected library SVGs to rasterize cleanly');
      console.log(`  Library SVG batch (${okSvgs.length}/${svgBatch.length} rasterized via resvg+rayon): ${rustSvgMs.toFixed(2)} ms (${(rustSvgMs / svgBatch.length).toFixed(2)} ms/SVG)`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
