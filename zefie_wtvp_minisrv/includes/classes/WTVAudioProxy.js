'use strict';
const { spawn } = require('child_process');

class WTVAudioProxy {
    constructor(minisrv_config) {
        this.minisrv_config = minisrv_config || {};
        const audioProxyConfig = (minisrv_config && minisrv_config.config && minisrv_config.config.audio_proxy) ? minisrv_config.config.audio_proxy : {};
        this.config = Object.assign({
            enabled: false,
            types: [
                'audio/mpeg',
                'audio/mp3',
                'audio/wav',
                'audio/ogg',
                'audio/x-wav',
                'audio/flac',
                'audio/x-flac',
                'audio/aac',
                'audio/mp4',
                'audio/x-m4a',
                'audio/x-ms-wma'
            ],
            bitrate: '20k',
            sampleRate: 16000,
            channels: 1,
            maxDurationSeconds: 480,
            ffmpegPath: 'ffmpeg'
        }, audioProxyConfig);

        if (!Array.isArray(this.config.types)) {
            this.config.types = [];
        }
        this.config.types = this.config.types.map((t) => String(t).toLowerCase().trim()).filter(Boolean);
        this.config.bitrate = String(this.config.bitrate || '20k');
        this.config.sampleRate = parseInt(this.config.sampleRate, 10) || 16000;
        this.config.channels = parseInt(this.config.channels, 10) || 1;
        this.config.maxDurationSeconds = parseInt(this.config.maxDurationSeconds, 10) || 480;
        this.config.ffmpegPath = String(this.config.ffmpegPath || 'ffmpeg');
    }

    isEnabled() {
        return this.config.enabled === true;
    }

    normalizeContentType(contentType) {
        if (!contentType) return '';
        return contentType.split(';')[0].trim().toLowerCase();
    }

    // Maps content types to the client capability flags that indicate native playback support.
    // MP3/WAV have no dedicated flag; only NXT builds are trusted to handle them as-is,
    // everything else gets transcoded (bitrate reduction).
    static NATIVE_CAPS = {
        'audio/mpeg': ['client-is-nxt-rom'],
        'audio/mp3': ['client-is-nxt-rom'],
        'audio/wav': ['client-is-nxt-rom'],
        'audio/x-wav': ['client-is-nxt-rom'],
        'audio/ogg': ['client-has-vorbis', 'client-has-opus'],
        'audio/flac': ['client-has-flac'],
        'audio/x-flac': ['client-has-flac'],
        'audio/aac': ['client-has-aac'],
        'audio/mp4': ['client-has-aac'],
        'audio/x-m4a': ['client-has-aac'],
        'audio/x-ms-wma': ['client-has-wma']
    };

    // Ogg is a container: the codec comes from the first (BOS) packet.
    static OGG_CODEC_CAPS = [
        { magic: Buffer.from('\x01vorbis', 'latin1'), caps: ['client-has-vorbis'] },
        { magic: Buffer.from('OpusHead', 'latin1'), caps: ['client-has-opus'] },
        { magic: Buffer.from('\x7fFLAC', 'latin1'), caps: ['client-has-flac'] }
    ];

    // Returns the caps needed for an Ogg stream, or null if the codec is unknown.
    static oggCodecCaps(data) {
        if (!Buffer.isBuffer(data) || data.length < 36) return null;
        if (data.toString('latin1', 0, 4) !== 'OggS') return null;
        // First page: 27-byte header + segment table, then the BOS packet
        const start = 27 + data[26];
        const head = data.subarray(start, start + 16);
        for (const entry of WTVAudioProxy.OGG_CODEC_CAPS) {
            if (head.subarray(0, entry.magic.length).equals(entry.magic)) return entry.caps;
        }
        return null;
    }

    clientSupportsNatively(normalizedType, capabilities, data = null) {
        if (!capabilities || typeof capabilities.get !== 'function') return false;
        let caps = WTVAudioProxy.NATIVE_CAPS[normalizedType];
        if (!caps) return false;
        if (normalizedType === 'audio/ogg') {
            // Check the codec actually in the stream; if it can't be
            // identified, require every Ogg codec we know of.
            const oggCaps = WTVAudioProxy.oggCodecCaps(data);
            if (oggCaps) caps = oggCaps;
        }
        return caps.every((c) => capabilities.get(c) === true);
    }

    shouldProxy(contentType, capabilities = null, data = null) {
        if (!this.isEnabled()) return false;
        const normalized = this.normalizeContentType(contentType);
        if (!normalized || !this.config.types.includes(normalized)) return false;
        return !this.clientSupportsNatively(normalized, capabilities, data);
    }

    async inspectDuration(sourceData) {
        return new Promise((resolve, reject) => {
            const args = [
                '-hide_banner',
                '-nostdin',
                '-i',
                'pipe:0',
                '-f',
                'null',
                '-'
            ];
            const ffprobe = spawn(this.config.ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
            let stderr = '';

            ffprobe.stderr.on('data', (chunk) => {
                stderr += chunk.toString();
            });

            ffprobe.on('error', (err) => reject(err));
            ffprobe.on('close', (code) => {
                const matches = stderr.match(/Duration:\s*([0-9]{2}):([0-9]{2}):([0-9]{2}\.[0-9]+)/);
                if (matches) {
                    const hours = parseInt(matches[1], 10);
                    const minutes = parseInt(matches[2], 10);
                    const seconds = parseFloat(matches[3]);
                    return resolve(hours * 3600 + minutes * 60 + seconds);
                }
                if (code === 0) {
                    return resolve(0);
                }
                return reject(new Error(`ffmpeg failed to inspect media: ${stderr.trim()}`));
            });

            ffprobe.stdin.end(sourceData);
        });
    }

    async transcode(sourceData) {
        return new Promise((resolve, reject) => {
            const args = [
                '-hide_banner',
                '-nostdin',
                '-y',
                '-i',
                'pipe:0',
                '-vn',
                '-acodec',
                'libmp3lame',
                '-b:a',
                this.config.bitrate,
                '-ar',
                String(this.config.sampleRate),
                '-ac',
                String(this.config.channels),
                '-f',
                'mp3',
                'pipe:1'
            ];
            const ffmpeg = spawn(this.config.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
            const outputChunks = [];
            let stderr = '';

            ffmpeg.stdout.on('data', (chunk) => outputChunks.push(chunk));
            ffmpeg.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
            ffmpeg.on('error', (err) => reject(err));
            ffmpeg.on('close', (code) => {
                if (code !== 0) {
                    return reject(new Error(`ffmpeg transcode failed (${code}): ${stderr.trim()}`));
                }
                resolve(Buffer.concat(outputChunks));
            });

            ffmpeg.stdin.end(sourceData);
        });
    }

    async transformIfNeeded(headers, data, capabilities = null) {
        if (!headers || !this.shouldProxy(headers['Content-type'], capabilities, data)) {
            return { headers, data };
        }

        if (headers['Content-Encoding'] && headers['Content-Encoding'].toLowerCase() !== 'identity') {
            return { headers, data };
        }

        const sourceBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
        if (sourceBuffer.length === 0) {
            return { headers, data: sourceBuffer };
        }

        const duration = await this.inspectDuration(sourceBuffer);
        if (duration > this.config.maxDurationSeconds) {
            const error = new Error(`Audio duration ${duration.toFixed(1)}s exceeds maximum of ${this.config.maxDurationSeconds}s`);
            error.code = 'AUDIO_TOO_LONG';
            throw error;
        }

        const converted = await this.transcode(sourceBuffer);
        const originalType = this.normalizeContentType(headers['Content-type']);
        if (converted.length >= sourceBuffer.length && (originalType === 'audio/wav' || originalType === 'audio/mpeg')) {
            return { headers, data: sourceBuffer };
        }

        const newHeaders = Object.assign({}, headers);
        newHeaders['Content-type'] = 'audio/mpeg';
        delete newHeaders['Content-Encoding'];
        delete newHeaders['Content-Length'];
        return { headers: newHeaders, data: converted };
    }
}

module.exports = WTVAudioProxy;
