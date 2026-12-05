import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const gluePath = path.resolve(__dirname, '../pkg/turborust_wasm.js');

let source = fs.readFileSync(gluePath, 'utf8');
const target = "new URL('turborust_wasm_bg.wasm', import.meta.url)";
if (source.includes(target)) {
    // Webpack 4's parser does not support `import.meta`; callers always pass
    // an explicit wasm URL or Buffer/WebAssembly.Module to init()/initSync().
    source = source.replace(target, "'turborust_wasm_bg.wasm'");
    fs.writeFileSync(gluePath, source, 'utf8');
    console.log('[turborust-wasm] Patched import.meta.url for Webpack 4 compatibility');
}
