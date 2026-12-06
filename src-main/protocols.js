const path = require('path');
const zlib = require('zlib');
const nodeURL = require('url');
const {app, protocol, net} = require('electron');
const {getDist, getPlatform} = require('./platform');
const packageJSON = require('../package.json');
const assetStore = require('./asset-store');
const nativeCore = require('./native-core');
const offlineLibrary = require('./offline-library');

/**
 * @typedef Metadata
 * @property {string} root
 * @property {boolean} [standard] Defaults to false
 * @property {boolean} [cors] Defaults to false
 * @property {boolean} [supportFetch] Defaults to false
 * @property {boolean} [secure] Defaults to false
 * @property {boolean} [brotli] Defaults to false
 * @property {boolean} [embeddable] Defaults to false
 * @property {boolean} [stream] Defaults to false
 * @property {boolean} [codeCache] Defaults to false. Requires standard.
 * @property {string} [directoryIndex] Defaults to none
 * @property {string} [defaultExtension] Defaults to none
 * @property {string} [csp] Defaults to none
 */

/** @type {Record<string, Metadata>} */
const FILE_SCHEMES = {
  'tw-editor': {
    root: path.resolve(__dirname, '../dist-renderer-webpack/editor'),
    standard: true,
    supportFetch: true,
    secure: true,
    embeddable: true, // migration helper
    codeCache: true, // editor JS is huge; compiling it takes long enough that it's worth the disk space to cache
  },
  'tw-desktop-settings': {
    root: path.resolve(__dirname, '../src-renderer/desktop-settings'),
    csp: "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
  },
  'tw-privacy': {
    root: path.resolve(__dirname, '../src-renderer/privacy'),
    csp: "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
  },
  'tw-about': {
    root: path.resolve(__dirname, '../src-renderer/about'),
    csp: "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
  },
  'tw-packager': {
    root: path.resolve(__dirname, '../src-renderer/packager'),
    standard: true,
    secure: true,
    embeddable: true, // migration helper
  },
  'tw-library': {
    root: path.resolve(__dirname, '../dist-library-files'),
    supportFetch: true,
    cors: true,
    brotli: true,
    csp: "default-src 'none';"
  },
  'tw-extensions': {
    root: path.resolve(__dirname, '../dist-extensions'),
    standard: true,
    supportFetch: true,
    cors: true,
    brotli: true,
    embeddable: true,
    stream: true,
    directoryIndex: 'index.html',
    defaultExtension: '.html',
    csp: "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'"
  },
  'tw-docs': {
    root: path.resolve(__dirname, '../dist-docs'),
    standard: true,
    supportFetch: true,
    secure: true, // for navigator.clipboard
    brotli: true,
    directoryIndex: 'index.html',
    defaultExtension: '.html',
    csp: "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-src https://turbowarp.org"
  },
  'tw-update': {
    root: path.resolve(__dirname, '../src-renderer/update'),
    csp: "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src https://desktop.turbowarp.org"
  },
  'tw-security-prompt': {
    root: path.resolve(__dirname, '../src-renderer/security-prompt'),
    csp: "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';"
  },
  'tw-file-access': {
    root: path.resolve(__dirname, '../src-renderer/file-access'),
    csp: "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
  }
};

const MIME_TYPES = new Map();
MIME_TYPES.set('.html', 'text/html');
MIME_TYPES.set('.js', 'text/javascript');
MIME_TYPES.set('.css', 'text/css');
MIME_TYPES.set('.map', 'application/json');
MIME_TYPES.set('.txt', 'text/plain');
MIME_TYPES.set('.json', 'application/json');
MIME_TYPES.set('.wav', 'audio/wav');
MIME_TYPES.set('.svg', 'image/svg+xml');
MIME_TYPES.set('.png', 'image/png');
MIME_TYPES.set('.jpg', 'image/jpeg');
MIME_TYPES.set('.gif', 'image/gif');
MIME_TYPES.set('.cur', 'image/x-icon');
MIME_TYPES.set('.ico', 'image/x-icon');
MIME_TYPES.set('.mp3', 'audio/mpeg');
MIME_TYPES.set('.mp4', 'video/mp4');
MIME_TYPES.set('.wav', 'audio/wav');
MIME_TYPES.set('.ogg', 'audio/ogg');
MIME_TYPES.set('.ttf', 'font/ttf');
MIME_TYPES.set('.otf', 'font/otf');
MIME_TYPES.set('.woff', 'font/woff');
MIME_TYPES.set('.woff2', 'font/woff2');
MIME_TYPES.set('.hex', 'application/octet-stream');
MIME_TYPES.set('.wasm', 'application/wasm');
MIME_TYPES.set('.zip', 'application/zip');
MIME_TYPES.set('.xml', 'text/xml');
MIME_TYPES.set('.md', 'text/markdown');

protocol.registerSchemesAsPrivileged([
  ...Object.entries(FILE_SCHEMES).map(([scheme, metadata]) => ({
    scheme,
    privileges: {
      standard: !!metadata.standard,
      supportFetchAPI: !!metadata.supportFetch,
      corsEnabled: !!metadata.cors,
      secure: !!metadata.secure,
      stream: !!metadata.stream,
      codeCache: !!metadata.codeCache
    }
  })),
  {
    scheme: 'turborust-asset',
    privileges: {
      standard: true,
      supportFetchAPI: true,
      corsEnabled: true,
      secure: true,
      stream: true
    }
  }
]);

/**
 * Promisified zlib.brotliDecompress
 */
const brotliDecompress = (input) => new Promise((resolve, reject) => {
  zlib.brotliDecompress(input, (error, result) => {
    if (error) {
      reject(error);
    } else {
      resolve(result);
    }
  });
});

/**
 * @param {unknown} xml
 * @returns {string}
 */
const escapeXML = (xml) => String(xml).replace(/[<>&'"]/g, c => {
  switch (c) {
    case '<': return '&lt;';
    case '>': return '&gt;';
    case '&': return '&amp;';
    case '\'': return '&apos;';
    case '"': return '&quot;';
  }
});

/**
 * Note that custom extensions will be able to access this page and all of the information in it.
 * @param {Request | Electron.ProtocolRequest} request
 * @param {unknown} errorMessage
 * @returns {string}
 */
const createErrorPageHTML = (request, errorMessage) => `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Protocol handler error</title>
  </head>
  <body bgcolor="white" text="black">
    <h1>Protocol handler error</h1>
    <p>If you can see this page, <a href="https://github.com/TurboWarp/desktop/issues" target="_blank" rel="noreferrer">please open a GitHub issue</a> or <a href="mailto:contact@turbowarp.org" target="_blank" rel="noreferrer">email us</a> with all the information below.</p>
    <pre>${escapeXML(errorMessage)}</pre>
    <pre>URL: ${escapeXML(request.url)}</pre>
    <pre>Version ${escapeXML(packageJSON.version)}, Electron ${escapeXML(process.versions.electron)}, Platform ${escapeXML(getPlatform())} ${escapeXML(process.arch)}, Distribution ${escapeXML(getDist())}</pre>
  </body>
</html>`;

const errorPageHeaders = {
  'content-type': 'text/html',
  'content-security-policy': 'default-src \'none\''
};

/**
 * @param {Metadata} metadata
 * @returns {Record<string, string>}
 */
const getBaseProtocolHeaders = metadata => {
  const result = {
    // Make sure Chromium always trusts our content-type and doesn't try anything clever
    'x-content-type-options': 'nosniff'
  };

  // Optional Content-Security-Policy
  if (metadata.csp) {
    result['content-security-policy'] = metadata.csp;
  }

  // Don't allow things like extensions to embed custom protocols
  if (!metadata.embeddable) {
    result['x-frame-options'] = 'DENY';
  }

  return result;
};

/** @param {Metadata} metadata */
const createModernProtocolHandler = (metadata) => {
  const root = path.join(metadata.root, '/');
  const baseHeaders = getBaseProtocolHeaders(metadata);

  /**
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  return async (request) => {
    const createErrorResponse = (error) => {
      console.error(error);
      return new Response(createErrorPageHTML(request, error), {
        status: 400,
        headers: {
          ...baseHeaders,
          ...errorPageHeaders
        }
      });
    };

    try {
      let parsedURL = new URL(request.url);
      if (parsedURL.pathname.endsWith('/') && metadata.directoryIndex) {
        parsedURL = new URL(metadata.directoryIndex, parsedURL);
      }

      let resolved = path.join(root, parsedURL.pathname);
      if (!resolved.startsWith(root)) {
        return createErrorResponse(new Error('Path traversal blocked'));
      }

      let fileExtension = path.extname(resolved);
      if (!fileExtension && metadata.defaultExtension) {
        fileExtension = metadata.defaultExtension;
        resolved = `${resolved}${fileExtension}`;
      }

      const mimeType = MIME_TYPES.get(fileExtension);
      if (!mimeType) {
        return createErrorResponse(new Error(`Invalid file extension: ${fileExtension}`));
      }

      const headers = {
        ...baseHeaders,
        'content-type': mimeType
      };

      if (metadata.brotli) {
        // Reading it all into memory is not ideal, but we've had so many problems with streaming
        // files from the asar that I can settle with this.
        const brotliResponse = await net.fetch(nodeURL.pathToFileURL(`${resolved}.br`));
        const brotliData = await brotliResponse.arrayBuffer();
        const decompressed = await brotliDecompress(brotliData);
        return new Response(decompressed, {
          headers
        });
      }

      const response = await net.fetch(nodeURL.pathToFileURL(resolved));
      return new Response(response.body, {
        headers
      });
    } catch (error) {
      return createErrorResponse(error);
    }
  };
};

/** @param {Metadata} metadata */
const createLegacyBrotliProtocolHandler = (metadata) => {
  const root = path.join(metadata.root, '/');
  const baseHeaders = getBaseProtocolHeaders(metadata);

  /**
   * @param {Electron.ProtocolRequest} request
   * @param {(result: {data: Buffer; statusCode?: number; headers?: Record<string, string>;}) => void} callback
   */
  return async (request, callback) => {
    const fsPromises = require('fs/promises');

    const returnErrorPage = (error) => {
      console.error(error);
      callback({
        data: Buffer.from(createErrorPageHTML(request, error)),
        statusCode: 400,
        headers: {
          ...baseHeaders,
          ...errorPageHeaders
        }
      });
    };

    try {
      let parsedURL = new URL(request.url);
      if (parsedURL.pathname.endsWith('/') && metadata.directoryIndex) {
        parsedURL = new URL(metadata.directoryIndex, parsedURL);
      }

      let resolved = path.join(root, parsedURL.pathname);
      if (!resolved.startsWith(root)) {
        returnErrorPage(new Error('Path traversal blocked'));
        return;
      }

      let fileExtension = path.extname(resolved);
      if (!fileExtension && metadata.defaultExtension) {
        fileExtension = metadata.defaultExtension;
        resolved = `${resolved}${fileExtension}`;
      }

      const mimeType = MIME_TYPES.get(fileExtension);
      if (!mimeType) {
        returnErrorPage(new Error(`Invalid file extension: ${fileExtension}`));
        return;
      }

      // Reading it all into memory is not ideal, but we've had so many problems with streaming
      // files from the asar that I can settle with this.
      const brotliData = await fsPromises.readFile(`${resolved}.br`);
      const decompressed = await brotliDecompress(brotliData);

      callback({
        data: decompressed,
        headers: {
          ...baseHeaders,
          'content-type': mimeType
        }
      });
    } catch (error) {
      returnErrorPage(error);
    }
  };
};

/** @param {Metadata} metadata */
const createLegacyFileProtocolHandler = (metadata) => {
  const root = path.join(metadata.root, '/');
  const baseHeaders = getBaseProtocolHeaders(metadata);

  /**
   * @param {Electron.ProtocolRequest} request
   * @param {(result: {path: string; statusCode?: number; headers?: Record<string, string>;}) => void} callback
   */
  return (request, callback) => {
    const returnErrorResponse = (error, errorPage) => {
      console.error(error);
      callback({
        status: 400,
        // All we can return is a file path, so we just have a few different ones baked in
        // for each error that we expect.
        path: path.join(__dirname, `../src-protocol-error/legacy-file/${errorPage}.html`),
        headers: {
          ...baseHeaders,
          ...errorPageHeaders
        }
      });
    };

    try {
      let parsedURL = new URL(request.url);
      if (parsedURL.pathname.endsWith('/') && metadata.directoryIndex) {
        parsedURL = new URL(metadata.directoryIndex, parsedURL);
      }

      let resolved = path.join(root, parsedURL.pathname);
      if (!resolved.startsWith(root)) {
        returnErrorResponse(new Error('Path traversal blocked'), 'path-traversal');
        return;
      }

      let fileExtension = path.extname(resolved);
      if (!fileExtension && metadata.defaultExtension) {
        fileExtension = metadata.defaultExtension;
        resolved = `${resolved}${fileExtension}`;
      }

      const mimeType = MIME_TYPES.get(fileExtension);
      if (!mimeType) {
        returnErrorResponse(new Error(`Invalid file extension: ${fileExtension}`), 'invalid-extension');
        return;
      }

      callback({
        path: resolved,
        headers: {
          ...baseHeaders,
          'content-type': mimeType
        }
      });
    } catch (error) {
      returnErrorResponse(error, 'unknown');
    }
  };
};

const createTurboRustAssetHandler = () => async (request) => {
  const baseHeaders = {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'x-tr-width, x-tr-height, x-tr-viewbox, x-tr-samplerate, x-tr-channels, x-tr-frames',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store'
  };
  try {
    const parsed = new URL(request.url);
    const kind = parsed.hostname;
    const parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts.length < 1) {
      return new Response('Missing session', {status: 400, headers: baseHeaders});
    }
    const sessionId = parts[0];

    if (kind === 'json') {
      const session = assetStore.getSession(sessionId);
      if (!session || !session.projectJson) {
        return new Response('Project JSON not found', {status: 404, headers: baseHeaders});
      }
      return new Response(session.projectJson, {
        status: 200,
        headers: {
          ...baseHeaders,
          'content-type': 'application/json; charset=utf-8'
        }
      });
    }

    if (parts.length < 2) {
      return new Response('Missing asset key', {status: 400, headers: baseHeaders});
    }
    const key = parts.slice(1).join('/');
    const entry = assetStore.getAsset(sessionId, key);
    if (!entry) {
      return new Response('Asset not found', {status: 404, headers: baseHeaders});
    }

    if (kind === 'raw') {
      return new Response(entry.data, {
        status: 200,
        headers: {
          ...baseHeaders,
          'content-type': 'application/octet-stream',
          'x-tr-width': String(entry.width || 0),
          'x-tr-height': String(entry.height || 0)
        }
      });
    }

    if (kind === 'thumb') {
      const cachedThumb = assetStore.getThumb(sessionId, key);
      if (cachedThumb) {
        return new Response(cachedThumb, {
          status: 200,
          headers: {
            ...baseHeaders,
            'content-type': 'image/png',
            'cache-control': 'public, max-age=3600'
          }
        });
      }
      if (nativeCore.isThumbnailAvailable()) {
        const fmt = parsed.searchParams.get('fmt') || entry.format || 'png';
        const thumbPng = await nativeCore.generateThumbnailPngFast(entry.data, fmt, 96, 72);
        if (thumbPng && thumbPng.byteLength > 0) {
          assetStore.setThumb(sessionId, key, thumbPng);
          return new Response(thumbPng, {
            status: 200,
            headers: {
              ...baseHeaders,
              'content-type': 'image/png',
              'cache-control': 'public, max-age=3600'
            }
          });
        }
      }
      const fallbackMime = MIME_TYPES.get(`.${entry.format}`) || 'application/octet-stream';
      return new Response(entry.data, {
        status: 200,
        headers: {
          ...baseHeaders,
          'content-type': fallbackMime
        }
      });
    }

    if (kind === 'rgba') {
      if (!nativeCore.isCostumeDecodeAvailable()) {
        return new Response('Native costume decode unavailable', {status: 503, headers: baseHeaders});
      }
      const fmt = parsed.searchParams.get('fmt') || entry.format || 'png';
      const scaleParam = Number(parsed.searchParams.get('scale'));
      const scale = Number.isFinite(scaleParam) && scaleParam > 0 ? scaleParam : 1;
      const decodedList = await nativeCore.decodeCostumesFast([{
        assetId: key,
        format: fmt,
        data: entry.data,
        scale
      }]);
      const item = Array.isArray(decodedList) ? decodedList[0] : null;
      if (!item || item.error || !item.rgba || !item.width || !item.height) {
        return new Response(item && item.error ? item.error : 'Decode failed', {
          status: 422,
          headers: baseHeaders
        });
      }
      const headers = {
        ...baseHeaders,
        'content-type': 'application/octet-stream',
        'x-tr-width': String(item.width),
        'x-tr-height': String(item.height)
      };
      if (item.hasViewBox) {
        headers['x-tr-viewbox'] = `${item.viewBoxX},${item.viewBoxY},${item.viewBoxWidth},${item.viewBoxHeight}`;
      }
      return new Response(item.rgba, {status: 200, headers});
    }

    if (kind === 'pcm') {
      if (!nativeCore.isSoundDecodeAvailable()) {
        return new Response('Native sound decode unavailable', {status: 503, headers: baseHeaders});
      }
      const fmt = parsed.searchParams.get('fmt') || entry.format || 'mp3';
      const decoded = await nativeCore.decodeSoundStreamFast({
        assetId: key,
        format: fmt,
        data: entry.data
      });
      if (!decoded || decoded.error || !decoded.pcm || !decoded.frames) {
        return new Response(decoded && decoded.error ? decoded.error : 'Sound decode failed', {
          status: 422,
          headers: baseHeaders
        });
      }
      return new Response(decoded.pcm, {
        status: 200,
        headers: {
          ...baseHeaders,
          'content-type': 'application/octet-stream',
          'x-tr-samplerate': String(decoded.sampleRate),
          'x-tr-channels': String(decoded.channels),
          'x-tr-frames': String(decoded.frames)
        }
      });
    }

    return new Response('Unknown asset endpoint', {status: 404, headers: baseHeaders});
  } catch (error) {
    return new Response(String(error), {status: 500, headers: baseHeaders});
  }
};

const createLibraryProtocolHandler = (metadata) => {
  const baseHeaders = getBaseProtocolHeaders(metadata);
  return async (request) => {
    try {
      const parsedURL = new URL(request.url);
      const md5ext = path.basename(decodeURIComponent(parsedURL.pathname));
      const fileExtension = path.extname(md5ext);
      const mimeType = MIME_TYPES.get(fileExtension);
      if (!mimeType) {
        return new Response('Invalid file extension', {status: 400, headers: baseHeaders});
      }
      await offlineLibrary.ensureIndexed();
      const brotliPath = offlineLibrary.resolveLocalAssetBrotliPath(md5ext);
      if (!brotliPath) {
        return new Response('Library asset not found locally', {status: 404, headers: baseHeaders});
      }
      const brotliResponse = await net.fetch(nodeURL.pathToFileURL(brotliPath));
      const brotliData = await brotliResponse.arrayBuffer();
      const decompressed = await brotliDecompress(brotliData);
      return new Response(decompressed, {
        headers: {
          ...baseHeaders,
          'content-type': mimeType
        }
      });
    } catch (error) {
      console.error(error);
      return new Response(createErrorPageHTML(request, error), {
        status: 400,
        headers: {
          ...baseHeaders,
          ...errorPageHeaders
        }
      });
    }
  };
};

app.whenReady().then(() => {
  offlineLibrary.ensureIndexed();
  if (protocol.handle) {
    protocol.handle('turborust-asset', createTurboRustAssetHandler());
  }
  for (const [scheme, metadata] of Object.entries(FILE_SCHEMES)) {
    // Electron 22 (used by Windows 7/8/8.1 build) does not support protocol.handle() or new Response()
    if (protocol.handle) {
      if (scheme === 'tw-library') {
        protocol.handle(scheme, createLibraryProtocolHandler(metadata));
      } else {
        protocol.handle(scheme, createModernProtocolHandler(metadata));
      }
    } else {
      if (metadata.brotli) {
        protocol.registerBufferProtocol(scheme, createLegacyBrotliProtocolHandler(metadata));
      } else {
        protocol.registerFileProtocol(scheme, createLegacyFileProtocolHandler(metadata));
      }
    }
  }
});
