const StringUtil = require('scratch-vm/src/util/string-util');
const log = require('scratch-vm/src/util/log');
const SoundPlayer = require('scratch-audio/src/SoundPlayer');
const {
    isMainCachedAsset,
    getAssetSessionId,
    decodeSoundViaProtocol
} = require('../editor/gui/turborust-costume-cache.js');

let fastSoundIdCounter = 1;

// Byte-budgeted parallel Rust `symphonia` sound batcher:
// - Keeps every Electron Mojo IPC response well under ~32 MiB (never crashes on giant music tracks!)
// - Large compressed audio (>768 KiB) decodes in-process via Web Audio without IPC copying.
const SOUND_BATCH_SIZE = 8;
const MAX_RUST_SOUND_INPUT_BYTES = 768 * 1024;
const MAX_SOUND_BATCH_INPUT_BYTES = 768 * 1024;
const MAX_IN_FLIGHT_SOUND_BATCHES = 2;
let pendingSoundBatch = [];
let inFlightSoundBatches = 0;
let soundBatchTimer = null;

const pcmBytesToAudioBuffer = (audioContext, sampleRate, channels, frames, pcmBytes) => {
    if (!audioContext || !sampleRate || !channels || !frames || !pcmBytes) {
        return null;
    }
    const expectedBytes = channels * frames * 4;
    if (pcmBytes.byteLength < expectedBytes) {
        return null;
    }
    try {
        const audioBuffer = audioContext.createBuffer(channels, frames, sampleRate);
        const aligned = (pcmBytes.byteOffset % 4 === 0)
            ? new Float32Array(pcmBytes.buffer, pcmBytes.byteOffset, channels * frames)
            : new Float32Array(pcmBytes.slice(0, expectedBytes).buffer);
        for (let c = 0; c < channels; c++) {
            const start = c * frames;
            audioBuffer.copyToChannel(aligned.subarray(start, start + frames), c);
        }
        return audioBuffer;
    } catch (_) {
        return null;
    }
};

const flushRustSoundBatch = () => {
    soundBatchTimer = null;
    while (inFlightSoundBatches < MAX_IN_FLIGHT_SOUND_BATCHES && pendingSoundBatch.length > 0) {
        const batch = [];
        let batchBytes = 0;
        while (pendingSoundBatch.length > 0 && batch.length < SOUND_BATCH_SIZE) {
            const next = pendingSoundBatch[0];
            if (batch.length > 0 && batchBytes + next.inputBytes > MAX_SOUND_BATCH_INPUT_BYTES) {
                break;
            }
            batch.push(pendingSoundBatch.shift());
            batchBytes += next.inputBytes;
        }
        inFlightSoundBatches++;
        runSoundBatch(batch);
    }
};

const runSoundBatch = (batch) => {
    const requests = batch.map(entry => ({
        assetId: entry.assetId,
        format: entry.format,
        cacheKey: entry.useMainCache ? entry.cacheKey : null,
        data: entry.useMainCache ? null : entry.data
    }));

    window.EditorPreload.decodeCachedSoundsFast(requests)
        .then(results => {
            if (!Array.isArray(results)) {
                batch.forEach(entry => entry.resolve(null));
                return;
            }
            const byId = new Map();
            for (let i = 0; i < results.length; i++) {
                byId.set(results[i].assetId, results[i]);
            }
            for (let i = 0; i < batch.length; i++) {
                const entry = batch[i];
                const decoded = byId.get(entry.assetId);
                if (decoded && !decoded.error && decoded.frames > 0) {
                    const buf = pcmBytesToAudioBuffer(
                        entry.audioContext,
                        decoded.sampleRate,
                        decoded.channels,
                        decoded.frames,
                        decoded.pcm
                    );
                    entry.resolve(buf);
                } else {
                    entry.resolve(null);
                }
            }
        })
        .catch(() => {
            batch.forEach(entry => entry.resolve(null));
        })
        .finally(() => {
            inFlightSoundBatches--;
            if (pendingSoundBatch.length > 0 && soundBatchTimer === null) {
                soundBatchTimer = setTimeout(flushRustSoundBatch, 0);
            }
        });
};

const queueRustSoundDecode = (audioContext, assetId, format, cacheKey, data) => new Promise(resolve => {
    const id = assetId || `anon_snd_${fastSoundIdCounter++}`;
    const u8 = data instanceof Uint8Array ? data : (data ? new Uint8Array(data) : null);
    const inputBytes = u8 ? u8.byteLength : 0;
    const useMainCache = Boolean(cacheKey && isMainCachedAsset(cacheKey));
    pendingSoundBatch.push({
        audioContext,
        assetId: id,
        format,
        cacheKey,
        useMainCache,
        inputBytes,
        data: useMainCache ? null : u8,
        resolve
    });
    if (pendingSoundBatch.length >= SOUND_BATCH_SIZE) {
        if (soundBatchTimer !== null) {
            clearTimeout(soundBatchTimer);
            soundBatchTimer = null;
        }
        flushRustSoundBatch();
    } else if (soundBatchTimer === null) {
        soundBatchTimer = setTimeout(flushRustSoundBatch, 0);
    }
});

/**
 * Byte-bounded AudioBuffer cache keyed by assetId so duplicate sounds shared across
 * sprites only decode once without pinning hundreds of megabytes of music tracks
 * across project loads.
 * @type {Map<string, {promise: Promise<AudioBuffer>, bytes: number}>}
 */
const decodedAudioBufferCache = new Map();
const MAX_AUDIO_CACHE = 256;
const MAX_AUDIO_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_CACHED_AUDIO_BYTES = 8 * 1024 * 1024;
let cachedAudioBytesTotal = 0;

const evictAudioCacheIfNeeded = () => {
    while (
        decodedAudioBufferCache.size > MAX_AUDIO_CACHE ||
        cachedAudioBytesTotal > MAX_AUDIO_CACHE_BYTES
    ) {
        const oldestKey = decodedAudioBufferCache.keys().next().value;
        if (oldestKey === undefined) {
            break;
        }
        const oldest = decodedAudioBufferCache.get(oldestKey);
        cachedAudioBytesTotal = Math.max(0, cachedAudioBytesTotal - (oldest ? oldest.bytes : 0));
        decodedAudioBufferCache.delete(oldestKey);
    }
};

const cacheAudioBufferPromise = (assetId, promise) => {
    if (!assetId) {
        return;
    }
    const existing = decodedAudioBufferCache.get(assetId);
    if (existing) {
        cachedAudioBytesTotal = Math.max(0, cachedAudioBytesTotal - existing.bytes);
        decodedAudioBufferCache.delete(assetId);
    }
    const entry = {promise, bytes: 0};
    decodedAudioBufferCache.set(assetId, entry);
    evictAudioCacheIfNeeded();

    promise.then(buffer => {
        if (decodedAudioBufferCache.get(assetId) !== entry) {
            return;
        }
        const pcmBytes = buffer ? (buffer.length * buffer.numberOfChannels * 4) : 0;
        if (pcmBytes <= 0 || pcmBytes > MAX_SINGLE_CACHED_AUDIO_BYTES) {
            // Keep large music tracks deduplicated only while in-flight, never pinned permanently.
            decodedAudioBufferCache.delete(assetId);
            return;
        }
        entry.bytes = pcmBytes;
        cachedAudioBytesTotal += pcmBytes;
        evictAudioCacheIfNeeded();
    }, () => {
        if (decodedAudioBufferCache.get(assetId) === entry) {
            cachedAudioBytesTotal = Math.max(0, cachedAudioBytesTotal - entry.bytes);
            decodedAudioBufferCache.delete(assetId);
        }
    });
};

/**
 * Ultra-fast direct PCM WAV decoder into WebAudio `AudioBuffer` (supports 8/16/24/32-bit
 * integer PCM and 32-bit IEEE float WAV). Bypasses Chromium's single-threaded FFmpeg
 * `decodeAudioData` pipeline. Returns `null` for non-PCM (ADPCM, MP3, etc.) so caller
 * falls back automatically to `audioEngine.decodeSoundPlayer`.
 *
 * @param {AudioContext} audioContext
 * @param {Uint8Array} bytes
 * @returns {AudioBuffer|null}
 */
const tryDecodePcmWavFast = (audioContext, bytes) => {
    if (!audioContext || !bytes || bytes.byteLength < 44) {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // 'RIFF' (0x52494646) and 'WAVE' (0x57415645)
    if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) {
        return null;
    }

    let audioFormat = 0;
    let numChannels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataSize = 0;

    let offset = 12;
    while (offset + 8 <= bytes.byteLength) {
        const chunkId = view.getUint32(offset, false);
        const chunkSize = view.getUint32(offset + 4, true);
        const chunkDataStart = offset + 8;
        if (chunkId === 0x666d7420 /* 'fmt ' */ && chunkSize >= 16 && chunkDataStart + 16 <= bytes.byteLength) {
            audioFormat = view.getUint16(chunkDataStart, true);
            numChannels = view.getUint16(chunkDataStart + 2, true);
            sampleRate = view.getUint32(chunkDataStart + 4, true);
            bitsPerSample = view.getUint16(chunkDataStart + 14, true);
        } else if (chunkId === 0x64617461 /* 'data' */) {
            dataOffset = chunkDataStart;
            dataSize = Math.min(chunkSize, bytes.byteLength - chunkDataStart);
            break;
        }
        offset = chunkDataStart + chunkSize + (chunkSize & 1);
    }

    // Only handle standard uncompressed PCM (1) or IEEE float (3)
    if (
        dataOffset < 0 ||
        dataSize <= 0 ||
        (audioFormat !== 1 && audioFormat !== 3) ||
        numChannels < 1 ||
        numChannels > 8 ||
        sampleRate < 3000 ||
        sampleRate > 384000
    ) {
        return null;
    }

    const bytesPerSample = bitsPerSample >> 3;
    const blockAlign = numChannels * bytesPerSample;
    if (blockAlign === 0) {
        return null;
    }
    if (
        (audioFormat === 1 && bitsPerSample !== 8 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) ||
        (audioFormat === 3 && bitsPerSample !== 32)
    ) {
        return null;
    }

    const frameCount = Math.floor(dataSize / blockAlign);
    if (frameCount <= 0) {
        return null;
    }

    let audioBuffer;
    try {
        audioBuffer = audioContext.createBuffer(numChannels, frameCount, sampleRate);
    } catch (e) {
        return null;
    }

    const channels = new Array(numChannels);
    for (let c = 0; c < numChannels; c++) {
        channels[c] = audioBuffer.getChannelData(c);
    }

    if (audioFormat === 1 && bitsPerSample === 16) {
        const inv = 1 / 32768;
        if (numChannels === 1) {
            const ch0 = channels[0];
            let pos = dataOffset;
            for (let i = 0; i < frameCount; i++, pos += 2) {
                ch0[i] = view.getInt16(pos, true) * inv;
            }
        } else {
            let pos = dataOffset;
            for (let i = 0; i < frameCount; i++) {
                for (let c = 0; c < numChannels; c++, pos += 2) {
                    channels[c][i] = view.getInt16(pos, true) * inv;
                }
            }
        }
    } else if (audioFormat === 1 && bitsPerSample === 8) {
        let pos = dataOffset;
        for (let i = 0; i < frameCount; i++) {
            for (let c = 0; c < numChannels; c++, pos++) {
                channels[c][i] = (bytes[pos] - 128) / 128;
            }
        }
    } else if (audioFormat === 1 && bitsPerSample === 24) {
        const inv = 1 / 8388608;
        let pos = dataOffset;
        for (let i = 0; i < frameCount; i++) {
            for (let c = 0; c < numChannels; c++, pos += 3) {
                let val = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
                if (val & 0x800000) val |= ~0xffffff;
                channels[c][i] = val * inv;
            }
        }
    } else if (audioFormat === 1 && bitsPerSample === 32) {
        const inv = 1 / 2147483648;
        let pos = dataOffset;
        for (let i = 0; i < frameCount; i++) {
            for (let c = 0; c < numChannels; c++, pos += 4) {
                channels[c][i] = view.getInt32(pos, true) * inv;
            }
        }
    } else if (audioFormat === 3 && bitsPerSample === 32) {
        let pos = dataOffset;
        for (let i = 0; i < frameCount; i++) {
            for (let c = 0; c < numChannels; c++, pos += 4) {
                channels[c][i] = view.getFloat32(pos, true);
            }
        }
    }

    return audioBuffer;
};

const loadSoundFromAsset = function (sound, soundAsset, runtime, soundBank) {
    sound.assetId = soundAsset.assetId;
    if (!runtime.audioEngine) {
        log.warn('No audio engine present; cannot load sound asset: ', sound.md5);
        return Promise.resolve(sound);
    }

    const audioEngine = runtime.audioEngine;
    const assetId = soundAsset.assetId;

    const finishWithPlayer = soundPlayer => {
        sound.soundId = soundPlayer.id;
        const soundBuffer = soundPlayer.buffer;
        sound.rate = soundBuffer.sampleRate;
        sound.sampleCount = soundBuffer.length;

        if (soundBank !== null) {
            soundBank.addSoundPlayer(soundPlayer);
        }

        if (runtime.isPackaged) {
            sound.asset = null;
        }

        return sound;
    };

    // 1. Deduplicate identical sound assets already decoded / in-flight
    if (assetId && decodedAudioBufferCache.has(assetId)) {
        const cachedEntry = decodedAudioBufferCache.get(assetId);
        return cachedEntry.promise.then(buffer => {
            const id = `tr_snd_${fastSoundIdCounter++}`;
            return finishWithPlayer(new SoundPlayer(audioEngine, {id, buffer}));
        });
    }

    // 2. Fast direct PCM WAV decode (skips Chromium FFmpeg decodeAudioData queue)
    const dataFormat = String(sound.dataFormat || soundAsset.dataFormat || '').toLowerCase();
    if (dataFormat === 'wav' && audioEngine.audioContext && soundAsset.data) {
        const bytes = soundAsset.data instanceof Uint8Array
            ? soundAsset.data
            : new Uint8Array(soundAsset.data);
        const fastBuffer = tryDecodePcmWavFast(audioEngine.audioContext, bytes);
        if (fastBuffer) {
            const resolvedPromise = Promise.resolve(fastBuffer);
            cacheAudioBufferPromise(assetId, resolvedPromise);
            const id = `tr_snd_${fastSoundIdCounter++}`;
            return Promise.resolve(finishWithPlayer(new SoundPlayer(audioEngine, {id, buffer: fastBuffer})));
        }
    }

    // 3. Zero-copy `turborust-asset://pcm/...` streaming Rust `symphonia` decode:
    // Bypasses Mojo IPC completely so even 100+ MiB multi-minute MP3s decode in Rust
    // at native multi-core speed without queuing in Chromium's single-threaded FFmpeg decoder.
    const soundCacheKey = sound.md5 || (assetId ? `${assetId}.${dataFormat}` : '');
    const rawSoundBytes = soundAsset.data ? soundAsset.data.byteLength : 0;
    if (
        audioEngine.audioContext &&
        getAssetSessionId() &&
        soundCacheKey &&
        rawSoundBytes > 0 &&
        (dataFormat === 'mp3' || dataFormat === 'wav' || dataFormat === 'ogg')
    ) {
        const streamPromise = decodeSoundViaProtocol(assetId || soundCacheKey, dataFormat)
            .then(decoded => {
                if (decoded && decoded.frames > 0) {
                    const buf = pcmBytesToAudioBuffer(
                        audioEngine.audioContext,
                        decoded.sampleRate,
                        decoded.channels,
                        decoded.frames,
                        decoded.pcm
                    );
                    if (buf) {
                        return buf;
                    }
                }
                return audioEngine.decodeSoundPlayer(Object.assign(
                    {},
                    sound,
                    {data: soundAsset.data}
                )).then(player => player.buffer);
            });
        if (assetId) {
            cacheAudioBufferPromise(assetId, streamPromise);
        }
        return streamPromise.then(buffer => {
            const id = `tr_snd_${fastSoundIdCounter++}`;
            return finishWithPlayer(new SoundPlayer(audioEngine, {id, buffer}));
        });
    }

    // 4. Parallel Rust `symphonia` + `rayon` IPC batch decode (for non-session / small sounds <= 768 KiB)
    if (
        audioEngine.audioContext &&
        typeof window !== 'undefined' &&
        window.EditorPreload &&
        typeof window.EditorPreload.decodeCachedSoundsFast === 'function' &&
        rawSoundBytes > 0 &&
        rawSoundBytes <= MAX_RUST_SOUND_INPUT_BYTES &&
        (dataFormat === 'mp3' || dataFormat === 'wav' || dataFormat === 'ogg')
    ) {
        const rustPromise = queueRustSoundDecode(
            audioEngine.audioContext,
            assetId,
            dataFormat,
            sound.md5 || (assetId ? `${assetId}.${dataFormat}` : ''),
            soundAsset.data
        ).then(buffer => {
            if (buffer) {
                return buffer;
            }
            return audioEngine.decodeSoundPlayer(Object.assign(
                {},
                sound,
                {data: soundAsset.data}
            )).then(player => player.buffer);
        });
        if (assetId) {
            cacheAudioBufferPromise(assetId, rustPromise);
        }
        return rustPromise.then(buffer => {
            const id = `tr_snd_${fastSoundIdCounter++}`;
            return finishWithPlayer(new SoundPlayer(audioEngine, {id, buffer}));
        });
    }

    // 4. Standard AudioEngine decode fallback with deduplication cache
    const decodePromise = audioEngine.decodeSoundPlayer(Object.assign(
        {},
        sound,
        {data: soundAsset.data}
    ));
    if (assetId) {
        cacheAudioBufferPromise(assetId, decodePromise.then(player => player.buffer));
    }
    return decodePromise.then(finishWithPlayer);
};

const handleSoundLoadError = function (sound, runtime, soundBank) {
    const oldAsset = sound.asset;
    const oldAssetId = sound.assetId;
    const oldSample = sound.sampleCount;
    const oldRate = sound.rate;
    const oldFormat = sound.format;
    const oldDataFormat = sound.dataFormat;

    sound.assetId = runtime.storage.defaultAssetId.Sound;
    sound.asset = runtime.storage.get(sound.assetId);
    sound.md5 = `${sound.assetId}.${sound.asset.dataFormat}`;

    return loadSoundFromAsset(sound, sound.asset, runtime, soundBank).then(loadedSound => {
        loadedSound.broken = {};
        loadedSound.broken.assetId = oldAssetId;
        loadedSound.broken.md5 = `${oldAssetId}.${oldDataFormat}`;

        loadedSound.broken.asset = oldAsset;

        loadedSound.broken.sampleCount = oldSample;
        loadedSound.broken.rate = oldRate;
        loadedSound.broken.format = oldFormat;
        loadedSound.broken.dataFormat = oldDataFormat;

        return loadedSound;
    });
};

const loadSound = function (sound, runtime, soundBank) {
    if (!runtime.storage) {
        log.warn('No storage module present; cannot load sound asset: ', sound.md5);
        return Promise.resolve(sound);
    }
    const idParts = StringUtil.splitFirst(sound.md5, '.');
    const md5 = idParts[0];
    const ext = idParts[1].toLowerCase();
    sound.dataFormat = ext;
    return (
        (sound.asset && Promise.resolve(sound.asset)) ||
        runtime.storage.load(runtime.storage.AssetType.Sound, md5, ext)
    )
        .then(soundAsset => {
            sound.asset = soundAsset;

            if (!soundAsset) {
                log.warn('Failed to find sound data: ', sound.md5);
                return handleSoundLoadError(sound, runtime, soundBank);
            }

            return loadSoundFromAsset(sound, soundAsset, runtime, soundBank);
        })
        .catch(e => {
            log.warn(`Failed to load sound: ${sound.md5} with error: ${e}`);
            return handleSoundLoadError(sound, runtime, soundBank);
        });
};

module.exports = {
    loadSound,
    loadSoundFromAsset
};
