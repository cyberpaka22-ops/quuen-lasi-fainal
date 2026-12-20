'use strict';
require('./licenseGuard').guardFile('bot/lib/mediaDelivery.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const { getContentType } = require('@rexxhayanasi/elaina-baileys');

const execFileAsync = promisify(execFile);

const TMP_DIR = '/tmp/queen-lasii-mini-media';
const VIDEO_DOC_THRESHOLD_BYTES = 42 * 1024 * 1024; // <= 42 MB Video, > 42 MB Document
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 24 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 24 });

function ensureTmpDir() {
  try {
    fs.mkdirSync(TMP_DIR, { recursive: true });
  } catch {
    // Ignore
  }
}

function sanitizeFileName(name = 'media') {
  return (
    String(name || 'media')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'media'
  );
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return 'Unknown';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function extractHttpError(err) {
  const status = err?.response?.status;
  const data = err?.response?.data;
  if (data && typeof data === 'object') {
    const msg = data.message || data.error || data.code || err.message;
    return status ? `[${status}] ${msg}` : String(msg);
  }
  return status ? `[${status}] ${err.message}` : err?.message || 'Request failed';
}

async function fetchSmallBuffer(url, headers = {}, timeout = 9000, maxBytes = 5 * 1024 * 1024) {
  if (!url) return null;
  try {
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout,
      maxContentLength: maxBytes,
      httpAgent,
      httpsAgent,
      headers: { 'User-Agent': DEFAULT_UA, ...headers }
    });
    return Buffer.from(res.data);
  } catch {
    return null;
  }
}

let _fileTypeMod = null;
async function getFileTypeMod() {
  if (!_fileTypeMod) {
    _fileTypeMod = await import('file-type');
  }
  return _fileTypeMod;
}

async function validateImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 256) return null;
  const headText = buf.toString('utf8', 0, Math.min(256, buf.length)).trimStart();
  if (
    /^<!doctype\s+html/i.test(headText) ||
    /^<html\b/i.test(headText) ||
    /^<svg\b/i.test(headText) ||
    /^<\?xml\b/i.test(headText) ||
    /^<script\b/i.test(headText) ||
    headText.startsWith('{')
  ) {
    return null;
  }

  try {
    const { fileTypeFromBuffer } = await getFileTypeMod();
    const detected = await fileTypeFromBuffer(buf);
    if (!detected || !detected.mime.startsWith('image/')) return null;
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(detected.mime)) return null;
    return detected;
  } catch {
    // Fallback to raw JPEG/PNG magic bytes
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { ext: 'jpg', mime: 'image/jpeg' };
    }
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { ext: 'png', mime: 'image/png' };
    }
    return null;
  }
}

async function normalizeImageToJpegBuffer(buf, { maxWidth = 960, maxBytes = 1500 * 1024 } = {}) {
  const detected = await validateImageBuffer(buf);
  if (!detected) return null;
  if (detected.mime === 'image/jpeg' && buf.length <= maxBytes) {
    return buf;
  }

  ensureTmpDir();
  const inPath = path.join(TMP_DIR, `imgnorm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${detected.ext || 'bin'}`);
  try {
    await fs.promises.writeFile(inPath, buf);
    const { stdout } = await execFileAsync(
      resolveFfmpegBin(),
      [
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-an',
        '-sn',
        '-dn',
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${maxWidth},iw)':-2`,
        '-c:v',
        'mjpeg',
        '-q:v',
        '3',
        '-f',
        'image2pipe',
        'pipe:1'
      ],
      { encoding: 'buffer', timeout: 12000, maxBuffer: 4 * 1024 * 1024 }
    );
    if (Buffer.isBuffer(stdout) && stdout.length > 256 && stdout[0] === 0xff && stdout[1] === 0xd8) {
      return stdout;
    }
  } catch {
    // Fallback below if already JPEG/PNG
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
  }
  return detected.mime === 'image/jpeg' || detected.mime === 'image/png' ? buf : null;
}

async function fetchVerifiedImageBuffer(url, headers = {}, timeout = 9000, maxBytes = 5 * 1024 * 1024) {
  if (!url) return null;
  try {
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout,
      maxContentLength: maxBytes,
      httpAgent,
      httpsAgent,
      headers: {
        'User-Agent': DEFAULT_UA,
        Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8',
        ...headers
      }
    });
    const ct = String(res.headers?.['content-type'] || '').toLowerCase();
    if (ct && (ct.includes('text/') || ct.includes('json') || ct.includes('svg') || ct.includes('xml'))) {
      return null;
    }
    return await normalizeImageToJpegBuffer(Buffer.from(res.data));
  } catch {
    return null;
  }
}

async function validateDownloadedMedia(filePath, expectedType = 'any') {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const probeBuf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(probeBuf, 0, probeBuf.length, 0);
    const slice = probeBuf.subarray(0, bytesRead);
    const headText = slice.toString('utf8', 0, Math.min(512, bytesRead)).trimStart();

    if (
      /^<!doctype\s+html/i.test(headText) ||
      /^<html\b/i.test(headText) ||
      /^<script\b/i.test(headText) ||
      headText.includes('cf-turnstile') ||
      headText.includes('challenges.cloudflare.com')
    ) {
      throw new Error('Upstream returned an HTML/challenge page instead of media');
    }

    const { fileTypeFromFile } = await getFileTypeMod();
    const detected = await fileTypeFromFile(filePath).catch(() => null);

    if (expectedType === 'video') {
      if (detected) {
        if (detected.mime === 'application/zip' || detected.mime.startsWith('text/')) {
          throw new Error(`Invalid video file type (${detected.mime})`);
        }
        if (!detected.mime.startsWith('video/') && detected.ext !== 'mp4' && detected.ext !== 'mkv' && detected.ext !== 'webm' && detected.ext !== 'mov') {
          throw new Error(`Unexpected file format for video (${detected.mime})`);
        }
      } else if (!slice.includes('ftyp')) {
        throw new Error('Downloaded video file has an invalid or corrupt container header');
      }
    } else if (expectedType === 'audio') {
      if (detected) {
        if (detected.mime === 'application/zip' || detected.mime.startsWith('text/')) {
          throw new Error(`Invalid audio file type (${detected.mime})`);
        }
        if (!detected.mime.startsWith('audio/') && !['mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'mp4'].includes(detected.ext)) {
          throw new Error(`Unexpected file format for audio (${detected.mime})`);
        }
      }
    } else if (expectedType === 'image') {
      if (detected && !detected.mime.startsWith('image/')) {
        throw new Error(`Unexpected file format for image (${detected.mime})`);
      }
    }

    return detected;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Streams a remote media URL directly to /tmp with an INACTIVITY timeout (default 45s)
 * rather than a fixed total timeout, so throttled CDNs (e.g. 66 KB/s) never abort mid-transfer,
 * and Railway 512MB RAM stays flat (~2MB heap).
 */
async function streamToTempFile(
  url,
  { ext = 'mp4', expectedType = 'any', headers = {}, stallTimeoutMs = 45000, maxTotalMs = 15 * 60 * 1000, maxBytes = 400 * 1024 * 1024 } = {}
) {
  ensureTmpDir();
  const tmpPath = path.join(TMP_DIR, `dl_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`);
  const controller = new AbortController();

  let stallTimer = null;
  let maxTimer = null;
  let abortedReason = '';

  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      abortedReason = 'Download stalled (no data received for 45s)';
      controller.abort();
    }, stallTimeoutMs);
  };

  maxTimer = setTimeout(() => {
    abortedReason = 'Download exceeded max time limit';
    controller.abort();
  }, maxTotalMs);

  resetStall();

  try {
    const res = await axios.get(url, {
      responseType: 'stream',
      timeout: 30000,
      signal: controller.signal,
      httpAgent,
      httpsAgent,
      maxRedirects: 8,
      headers: {
        'User-Agent': DEFAULT_UA,
        ...headers
      }
    });

    const contentType = String(res.headers['content-type'] || 'application/octet-stream');
    if (contentType.includes('text/html')) {
      res.data.destroy();
      throw new Error('Upstream returned HTML instead of media stream');
    }

    const declaredLen = Number(res.headers['content-length'] || 0);
    if (declaredLen > maxBytes) {
      res.data.destroy();
      throw new Error(`File too large (${formatBytes(declaredLen)})`);
    }

    let totalBytes = 0;
    const writeStream = fs.createWriteStream(tmpPath);

    await new Promise((resolve, reject) => {
      res.data.on('data', (chunk) => {
        resetStall();
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          abortedReason = `File exceeded ${formatBytes(maxBytes)} safety limit`;
          res.data.destroy();
          controller.abort();
        }
      });

      res.data.on('error', (err) => {
        writeStream.destroy();
        reject(abortedReason ? new Error(abortedReason) : err);
      });

      writeStream.on('error', (err) => {
        res.data.destroy();
        reject(err);
      });

      writeStream.on('finish', resolve);
      res.data.pipe(writeStream);
    });

    if (totalBytes < 512) {
      throw new Error('Downloaded media file was empty');
    }

    const detected = await validateDownloadedMedia(tmpPath, expectedType);
    return {
      filePath: tmpPath,
      totalBytes,
      contentType: detected?.mime || contentType,
      detected
    };
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    if (abortedReason) throw new Error(abortedReason);
    throw err;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (maxTimer) clearTimeout(maxTimer);
  }
}

function resolveFfmpegBin() {
  try {
    const bin = require('ffmpeg-static');
    if (bin && fs.existsSync(bin)) return bin;
  } catch {
    // Fallback to system ffmpeg
  }
  return 'ffmpeg';
}

function parseHlsPlaylist(text = '', baseUrl = '') {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Master playlist check
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
      const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/i);
      const resMatch = lines[i].match(/RESOLUTION=\d+x(\d+)/i);
      const nextUrl = lines.slice(i + 1).find((l) => !l.startsWith('#'));
      if (nextUrl) {
        variants.push({
          bandwidth: Number(bwMatch?.[1] || 0),
          height: Number(resMatch?.[1] || 0),
          url: new URL(nextUrl, baseUrl).toString()
        });
      }
    }
  }
  if (variants.length > 0) {
    return { isMaster: true, variants };
  }

  let mapUrl = '';
  const segments = [];
  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:') && !/METHOD=NONE/i.test(line)) {
      throw new Error('Encrypted HLS streams are not supported');
    }
    const mapM = line.match(/^#EXT-X-MAP:URI="([^"]+)"/i);
    if (mapM?.[1]) {
      mapUrl = new URL(mapM[1], baseUrl).toString();
      continue;
    }
    if (!line.startsWith('#')) {
      segments.push(new URL(line, baseUrl).toString());
    }
  }
  return { isMaster: false, mapUrl, segments };
}

async function streamHlsToTempFile(
  m3u8Url,
  { headers = {}, maxTotalMs = 12 * 60 * 1000, maxBytes = 260 * 1024 * 1024 } = {}
) {
  ensureTmpDir();
  const reqHeaders = { 'User-Agent': DEFAULT_UA, ...headers };
  const startedAt = Date.now();

  const fetchText = async (url) => {
    const r = await axios.get(url, {
      responseType: 'text',
      timeout: 15000,
      httpAgent,
      httpsAgent,
      headers: reqHeaders
    });
    return String(r.data || '');
  };

  let mediaUrl = m3u8Url;
  let parsed = parseHlsPlaylist(await fetchText(mediaUrl), mediaUrl);
  if (parsed.isMaster) {
    // Pick lowest/medium variant within master if multiple exist (usually single quality per PornHub master.m3u8)
    const sorted = [...parsed.variants].sort((a, b) => (a.height || a.bandwidth) - (b.height || b.bandwidth));
    const preferred =
      sorted.find((v) => v.height >= 360 && v.height <= 480) ||
      sorted.find((v) => v.height >= 240) ||
      sorted[0];
    if (!preferred?.url) throw new Error('No playable HLS variant found');
    mediaUrl = preferred.url;
    parsed = parseHlsPlaylist(await fetchText(mediaUrl), mediaUrl);
  }

  if (!parsed.segments.length) {
    throw new Error('HLS playlist contains zero media segments');
  }

  const isFmp4 = Boolean(parsed.mapUrl) || parsed.segments[0].includes('.m4s');
  const rawExt = isFmp4 ? 'fmp4.mp4' : 'ts';
  const rawPath = path.join(TMP_DIR, `hls_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${rawExt}`);
  const outPath = path.join(TMP_DIR, `dl_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`);

  const fetchSegBuf = async (url, attempt = 0) => {
    try {
      const r = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 25000,
        maxContentLength: 32 * 1024 * 1024,
        httpAgent,
        httpsAgent,
        headers: reqHeaders
      });
      return Buffer.from(r.data);
    } catch (err) {
      if (attempt < 2) {
        await new Promise((res) => setTimeout(res, 400 * (attempt + 1)));
        return fetchSegBuf(url, attempt + 1);
      }
      throw err;
    }
  };

  let totalBytes = 0;
  let muxSucceeded = false;

  try {
    const ws = fs.createWriteStream(rawPath);
    const writeBuf = (buf) =>
      new Promise((resolve, reject) => {
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          return reject(new Error(`HLS video exceeded ${formatBytes(maxBytes)} limit — choose a lower quality (240p/480p)`));
        }
        if (!ws.write(buf)) {
          ws.once('drain', resolve);
        } else {
          resolve();
        }
      });

    if (parsed.mapUrl) {
      const initBuf = await fetchSegBuf(parsed.mapUrl);
      await writeBuf(initBuf);
    }

    const BATCH = 4;
    for (let i = 0; i < parsed.segments.length; i += BATCH) {
      if (Date.now() - startedAt > maxTotalMs) {
        throw new Error('HLS download exceeded time limit');
      }
      const slice = parsed.segments.slice(i, i + BATCH);
      const buffers = await Promise.all(slice.map((u) => fetchSegBuf(u)));
      for (const b of buffers) {
        await writeBuf(b);
      }
    }

    await new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.on('finish', resolve);
      ws.end();
    });

    if (totalBytes < 1024) {
      throw new Error('Downloaded HLS stream was empty');
    }

    const ffmpegBin = resolveFfmpegBin();
    const args = isFmp4
      ? ['-y', '-loglevel', 'error', '-i', rawPath, '-c', 'copy', '-movflags', '+faststart', outPath]
      : ['-y', '-loglevel', 'error', '-i', rawPath, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', outPath];

    try {
      await execFileAsync(ffmpegBin, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
      const st = await fs.promises.stat(outPath).catch(() => null);
      if (st && st.size > 1024) {
        muxSucceeded = true;
        await fs.promises.unlink(rawPath).catch(() => {});
        const detected = await validateDownloadedMedia(outPath, 'video');
        return {
          filePath: outPath,
          totalBytes: st.size,
          contentType: detected?.mime || 'video/mp4',
          detected
        };
      }
    } catch (ffErr) {
      await fs.promises.unlink(outPath).catch(() => {});
      if (!isFmp4) {
        throw new Error(`HLS muxing failed: ${ffErr.message}`);
      }
      // fMP4 already contains ftyp+moov+moof+mdat, fall back to rawPath if ffmpeg is unavailable
      const detected = await validateDownloadedMedia(rawPath, 'video');
      muxSucceeded = true;
      return {
        filePath: rawPath,
        totalBytes,
        contentType: detected?.mime || 'video/mp4',
        detected
      };
    }

    throw new Error('Failed to produce valid MP4 from HLS stream');
  } catch (err) {
    await fs.promises.unlink(rawPath).catch(() => {});
    if (!muxSucceeded) await fs.promises.unlink(outPath).catch(() => {});
    throw err;
  }
}

async function probeVideoMetadata(filePath) {
  const ff = resolveFfmpegBin();
  let stderr = '';
  try {
    await execFileAsync(ff, ['-hide_banner', '-i', filePath], { timeout: 10000, maxBuffer: 1024 * 1024 });
  } catch (err) {
    stderr = String(err?.stderr || err?.message || '');
  }

  const durM = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d+(?:\.\d+)?)/i);
  const seconds = durM
    ? Math.max(1, Math.round(Number(durM[1]) * 3600 + Number(durM[2]) * 60 + Number(durM[3])))
    : 0;

  const videoLines = stderr.split(/\r?\n/).filter((l) => /Stream #\d+:\d+.*Video:/i.test(l));
  const vLine = videoLines[0] || '';
  const vCodecM = vLine.match(/Video:\s*([a-z0-9_]+)/i);
  const vCodec = (vCodecM?.[1] || '').toLowerCase();
  const vProfM = vLine.match(/Video:\s*[a-z0-9_]+\s*\(([^)]+)\)/i);
  const vProfile = (vProfM?.[1] || '').toLowerCase();
  const dimM = vLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
  const width = dimM ? Number(dimM[1]) : 0;
  const height = dimM ? Number(dimM[2]) : 0;
  const pixM = vLine.match(/,\s*(yuv[a-z0-9]+|nv12|rgb[a-z0-9]*)/i);
  const pixFmt = (pixM?.[1] || '').toLowerCase();
  const fpsM = vLine.match(/,\s*(\d+(?:\.\d+)?)\s*fps\b/i);
  const fps = fpsM ? Number(fpsM[1]) : 0;
  const brM = vLine.match(/,\s*(\d+)\s*kb\/s\b/i);
  const bitrateKbps = brM ? Number(brM[1]) : 0;

  const aLine = stderr.split(/\r?\n/).find((l) => /Stream #\d+:\d+.*Audio:/i.test(l)) || '';
  const aCodecM = aLine.match(/Audio:\s*([a-z0-9_]+)/i);
  const aCodec = (aCodecM?.[1] || '').toLowerCase();
  const isHeAac = /he-aac/i.test(aLine);

  return {
    seconds,
    width,
    height,
    vCodec,
    vProfile,
    pixFmt,
    fps,
    bitrateKbps,
    aCodec,
    isHeAac,
    hasAudio: Boolean(aLine),
    videoStreams: videoLines.length,
    hasTimescaleIssue: /timescale not set/i.test(stderr)
  };
}

async function extractVideoThumbBuffer(filePath, seekSeconds = 0.5) {
  const ff = resolveFfmpegBin();
  const trySeek = async (ss) => {
    try {
      const { stdout } = await execFileAsync(
        ff,
        [
          '-loglevel',
          'error',
          '-ss',
          String(ss),
          '-i',
          filePath,
          '-an',
          '-sn',
          '-dn',
          '-frames:v',
          '1',
          '-vf',
          'scale=320:-1',
          '-c:v',
          'mjpeg',
          '-q:v',
          '5',
          '-f',
          'image2pipe',
          'pipe:1'
        ],
        { encoding: 'buffer', timeout: 10000, maxBuffer: 2 * 1024 * 1024 }
      );
      return Buffer.isBuffer(stdout) && stdout.length > 100 ? stdout : null;
    } catch {
      return null;
    }
  };

  return (await trySeek(seekSeconds)) || (seekSeconds > 0 ? await trySeek(0) : null);
}

/**
 * Ensures an MP4 video is strictly WhatsApp/Status-playable:
 * - Fast copy-remuxes (~80ms) when already H.264 yuv420p <= 720p (strips attached cover-image streams & fixes moov faststart)
 * - Safely transcodes with -threads 2 (low RAM for 512MB Railway) + Baseline/Main profile when HEVC/AV1/VP9/60fps/1080p+
 * - Extracts exact seconds, width, height, and jpegThumbnail buffer
 */
async function normalizeVideoForWhatsApp(filePath, { forStatus = false, maxStatusSeconds = 60 } = {}) {
  const meta = await probeVideoMetadata(filePath);
  const ff = resolveFfmpegBin();
  const outPath = path.join(TMP_DIR, `wa_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`);

  const shortSide = meta.width && meta.height ? Math.min(meta.width, meta.height) : 0;
  const is8BitYuv420 = !meta.pixFmt || meta.pixFmt === 'yuv420p';
  const isCleanH264 =
    meta.vCodec === 'h264' &&
    is8BitYuv420 &&
    !meta.vProfile.includes('10') &&
    !meta.vProfile.includes('4:2:2') &&
    !meta.vProfile.includes('4:4:4');

  const needsTranscode =
    !isCleanH264 ||
    (forStatus && shortSide > 720) ||
    (forStatus && meta.fps > 35) ||
    (forStatus && meta.bitrateKbps > 3200);
  const needsTrim = forStatus && meta.seconds > maxStatusSeconds;

  const args = ['-y', '-loglevel', 'error', '-threads', '2', '-i', filePath, '-map', '0:v:0', '-map', '0:a:0?', '-dn', '-sn'];
  if (needsTrim) {
    args.push('-t', String(maxStatusSeconds));
  }

  if (!needsTranscode && !needsTrim) {
    args.push('-c:v', 'copy');
    if (meta.hasAudio) {
      if (meta.aCodec === 'aac' && !meta.isHeAac) {
        args.push('-c:a', 'copy');
      } else {
        args.push('-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '44100');
      }
    }
  } else {
    const scaleExpr = forStatus
      ? "scale='trunc(if(gte(iw,ih),min(960,iw),min(540,iw))/2)*2':-2"
      : "scale='trunc(if(gte(iw,ih),min(1280,iw),min(720,iw))/2)*2':-2";
    args.push(
      '-vf',
      scaleExpr,
      '-c:v',
      'libx264',
      '-preset',
      forStatus ? 'superfast' : 'veryfast',
      '-crf',
      forStatus ? '24' : '25',
      '-maxrate',
      forStatus ? '1500k' : '1800k',
      '-bufsize',
      forStatus ? '3000k' : '3600k',
      '-profile:v',
      forStatus ? 'baseline' : 'main',
      '-level',
      '3.1',
      '-pix_fmt',
      'yuv420p',
      '-r',
      '30'
    );
    if (meta.hasAudio) {
      args.push('-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '44100');
    }
  }

  args.push('-movflags', '+faststart', outPath);

  let finalPath = filePath;
  let finalMeta = meta;
  let totalBytes = (await fs.promises.stat(filePath).catch(() => null))?.size || 0;

  try {
    await execFileAsync(ff, args, { timeout: 90000, maxBuffer: 2 * 1024 * 1024 });
    const st = await fs.promises.stat(outPath).catch(() => null);
    if (st && st.size > 1024) {
      await fs.promises.unlink(filePath).catch(() => {});
      finalPath = outPath;
      totalBytes = st.size;
      if (needsTranscode || needsTrim) {
        finalMeta = await probeVideoMetadata(finalPath);
      }
    } else {
      await fs.promises.unlink(outPath).catch(() => {});
      if (forStatus && !isCleanH264) {
        throw new Error(`Unsupported video codec (${meta.vCodec || 'unknown'}) could not be converted`);
      }
    }
  } catch (ffErr) {
    await fs.promises.unlink(outPath).catch(() => {});
    if (forStatus && !isCleanH264) {
      throw new Error(`Video conversion failed (${meta.vCodec || 'unknown'}): ${ffErr.message}`);
    }
  }

  const jpegThumbnail = await extractVideoThumbBuffer(finalPath, finalMeta.seconds > 2 ? 1 : 0.2);

  return {
    filePath: finalPath,
    totalBytes,
    seconds: needsTrim ? Math.min(finalMeta.seconds || maxStatusSeconds, maxStatusSeconds) : finalMeta.seconds,
    width: finalMeta.width,
    height: finalMeta.height,
    jpegThumbnail
  };
}

async function sendMediaFromUrl(conn, mek, from, url, opts = {}) {
  const {
    type = 'video', // 'video' | 'audio' | 'document' | 'image'
    title = 'Media',
    fileName = '',
    ext: explicitExt = '',
    caption = '',
    mimetype = '',
    thumbnailUrl = '',
    headers = {},
    isHls = false,
    audioStreamUrl = '',
    convertToMp3 = false,
    botName = 'Queen Lasii Mini'
  } = opts;

  const inferredExtMatch = String(fileName || '').match(/\.([a-zA-Z0-9]{1,8})$/);
  const ext =
    explicitExt ||
    (type === 'audio' ? (convertToMp3 ? 'm4a' : 'mp3') : type === 'image' ? 'jpg' : type === 'video' ? 'mp4' : inferredExtMatch?.[1] || 'bin');
  const expectedType = type === 'audio' ? 'audio' : type === 'image' ? 'image' : type === 'video' ? 'video' : 'any';
  const thumbPromise = type === 'audio' ? Promise.resolve(null) : fetchSmallBuffer(thumbnailUrl, headers);
  const useHls = Boolean(isHls) || (type === 'video' && /\.m3u8(\?|$)/i.test(String(url || '')));

  const mainDownloadPromise = useHls
    ? streamHlsToTempFile(url, { headers })
    : streamToTempFile(url, { ext, expectedType, headers });

  const extraAudioPromise =
    type === 'video' && audioStreamUrl && !useHls
      ? streamToTempFile(audioStreamUrl, { ext: 'm4a', expectedType: 'audio', headers }).catch(() => null)
      : Promise.resolve(null);

  const [downloaded, extraAudio] = await Promise.all([mainDownloadPromise, extraAudioPromise]);
  let thumbBuf = await thumbPromise;
  let activePath = downloaded.filePath;
  let videoMeta = null;

  try {
    let size = downloaded.totalBytes;

    // Mux separate video + audio DASH streams cleanly with copy codec (~150ms)
    if (type === 'video' && extraAudio?.filePath) {
      const muxPath = path.join(TMP_DIR, `mux_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`);
      try {
        await execFileAsync(
          resolveFfmpegBin(),
          [
            '-y',
            '-loglevel',
            'error',
            '-i',
            activePath,
            '-i',
            extraAudio.filePath,
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-c:v',
            'copy',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-shortest',
            '-movflags',
            '+faststart',
            muxPath
          ],
          { timeout: 120000, maxBuffer: 2 * 1024 * 1024 }
        );
        const st = await fs.promises.stat(muxPath).catch(() => null);
        if (st && st.size > 1024) {
          await fs.promises.unlink(activePath).catch(() => {});
          activePath = muxPath;
          size = st.size;
        } else {
          await fs.promises.unlink(muxPath).catch(() => {});
        }
      } catch {
        await fs.promises.unlink(muxPath).catch(() => {});
      } finally {
        await fs.promises.unlink(extraAudio.filePath).catch(() => {});
      }
    }

    // Convert m4a/opus stream to standard MP3 if requested for audio compatibility
    if (type === 'audio' && convertToMp3 && downloaded.detected?.ext !== 'mp3') {
      const mp3Path = path.join(TMP_DIR, `aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp3`);
      try {
        await execFileAsync(
          resolveFfmpegBin(),
          ['-y', '-loglevel', 'error', '-threads', '2', '-i', activePath, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', mp3Path],
          { timeout: 90000, maxBuffer: 2 * 1024 * 1024 }
        );
        const st = await fs.promises.stat(mp3Path).catch(() => null);
        if (st && st.size > 1024) {
          await fs.promises.unlink(activePath).catch(() => {});
          activePath = mp3Path;
          size = st.size;
        } else {
          await fs.promises.unlink(mp3Path).catch(() => {});
        }
      } catch {
        await fs.promises.unlink(mp3Path).catch(() => {});
      }
    }

    const cleanName = sanitizeFileName(fileName || title);
    const detectedMime = downloaded.detected?.mime || downloaded.contentType || '';
    const resolvedExt = convertToMp3 && activePath.endsWith('.mp3') ? 'mp3' : downloaded.detected?.ext || ext;
    const hasExt = /\.[a-zA-Z0-9]{1,8}$/.test(cleanName);

    if (type === 'video' && size <= VIDEO_DOC_THRESHOLD_BYTES) {
      const norm = await normalizeVideoForWhatsApp(activePath, { forStatus: false }).catch(() => null);
      if (norm) {
        activePath = norm.filePath;
        size = norm.totalBytes || size;
        videoMeta = norm;
        if (!thumbBuf && norm.jpegThumbnail) thumbBuf = norm.jpegThumbnail;
      }
    } else if (type === 'video' && !thumbBuf) {
      thumbBuf = await extractVideoThumbBuffer(activePath, 1).catch(() => null);
    }

    if (type === 'image') {
      await conn.sendMessage(
        from,
        {
          image: { url: activePath },
          caption
        },
        { quoted: mek }
      );
      return { size, sentAs: 'image' };
    }

    if (type === 'audio') {
      if (size > VIDEO_DOC_THRESHOLD_BYTES) {
        await conn.sendMessage(
          from,
          {
            document: { url: activePath },
            mimetype: mimetype || 'audio/mpeg',
            fileName: hasExt ? cleanName : `${cleanName}.mp3`,
            caption: `${caption}\n📦 *Size:* ${formatBytes(size)} (Document > 42 MB)`
          },
          { quoted: mek }
        );
        return { size, sentAs: 'document' };
      }

      await conn.sendMessage(
        from,
        {
          audio: { url: activePath },
          mimetype: mimetype || 'audio/mpeg',
          ptt: false
        },
        { quoted: mek }
      );
      return { size, sentAs: 'audio' };
    }

    if (type === 'document' || size > VIDEO_DOC_THRESHOLD_BYTES) {
      const docMime = mimetype || (detectedMime && detectedMime !== 'application/octet-stream' ? detectedMime : 'application/octet-stream');
      const finalName = hasExt ? cleanName : `${cleanName}.${resolvedExt}`;
      await conn.sendMessage(
        from,
        {
          document: { url: activePath },
          mimetype: docMime,
          fileName: finalName,
          caption:
            `${caption}\n` +
            `📦 *Size:* ${formatBytes(size)}${size > VIDEO_DOC_THRESHOLD_BYTES ? ' (Document > 42 MB)' : ''}\n` +
            `_${botName}_`,
          ...(thumbBuf ? { jpegThumbnail: thumbBuf } : {})
        },
        { quoted: mek }
      );
      return { size, sentAs: 'document' };
    }

    // <= 42 MB MP4 Video
    await conn.sendMessage(
      from,
      {
        video: { url: activePath },
        mimetype: mimetype || 'video/mp4',
        ...(videoMeta?.seconds ? { seconds: videoMeta.seconds } : {}),
        ...(videoMeta?.width ? { width: videoMeta.width } : {}),
        ...(videoMeta?.height ? { height: videoMeta.height } : {}),
        caption: `${caption}\n📦 *Size:* ${formatBytes(size)}\n_${botName}_`,
        ...(thumbBuf ? { jpegThumbnail: thumbBuf } : {})
      },
      { quoted: mek }
    );
    return { size, sentAs: 'video' };
  } finally {
    await fs.promises.unlink(activePath).catch(() => {});
  }
}

function unwrapWhatsAppMediaMessage(rawMsg, allowed = ['imageMessage', 'stickerMessage', 'videoMessage', 'audioMessage', 'documentMessage'], depth = 0) {
  if (!rawMsg || typeof rawMsg !== 'object' || depth > 5) return null;

  const wrapperKeys = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'associatedChildMessage',
    'editedMessage'
  ];
  for (const wk of wrapperKeys) {
    const inner = rawMsg[wk]?.message;
    if (inner) {
      const found = unwrapWhatsAppMediaMessage(inner, allowed, depth + 1);
      if (found) return found;
    }
  }

  const mType = getContentType(rawMsg);
  if (mType && allowed.includes(mType) && rawMsg[mType]) {
    return {
      message: { [mType]: rawMsg[mType] },
      mediaType: mType,
      node: rawMsg[mType],
      mimetype: rawMsg[mType]?.mimetype || ''
    };
  }

  // Extract header media from Interactive Cards, Buttons, Carousel, or Hydrated Templates
  const candidateContainers = [
    rawMsg.interactiveMessage?.header,
    rawMsg.interactiveMessage?.carouselMessage?.cards?.[0]?.header,
    rawMsg.buttonsMessage,
    rawMsg.templateMessage?.hydratedTemplate,
    rawMsg.templateMessage?.hydratedFourRowTemplate
  ].filter(Boolean);

  for (const box of candidateContainers) {
    for (const k of allowed) {
      if (box[k] && typeof box[k] === 'object' && ('url' in box[k] || 'directPath' in box[k] || 'mediaKey' in box[k])) {
        return {
          message: { [k]: box[k] },
          mediaType: k,
          node: box[k],
          mimetype: box[k]?.mimetype || ''
        };
      }
    }
  }

  return null;
}

function extractVisualOrQuotedMedia(mek, m, allowed = ['imageMessage', 'stickerMessage', 'videoMessage', 'audioMessage', 'documentMessage']) {
  const ownMsg = mek?.message || {};
  const ownFound = unwrapWhatsAppMediaMessage(ownMsg, allowed);
  if (ownFound) {
    return { key: mek?.key, ...ownFound };
  }

  const qCandidates = [
    m?.quoted?.fakeObj?.message,
    m?.quoted?.message,
    ownMsg?.extendedTextMessage?.contextInfo?.quotedMessage,
    ownMsg?.imageMessage?.contextInfo?.quotedMessage,
    ownMsg?.videoMessage?.contextInfo?.quotedMessage
  ].filter(Boolean);

  for (const qMsg of qCandidates) {
    const qFound = unwrapWhatsAppMediaMessage(qMsg, allowed);
    if (qFound) {
      return {
        key: m?.quoted?.fakeObj?.key || m?.quoted?.key || mek?.key,
        ...qFound
      };
    }
  }

  return null;
}

module.exports = {
  TMP_DIR,
  DEFAULT_UA,
  httpAgent,
  httpsAgent,
  VIDEO_DOC_THRESHOLD_BYTES,
  ensureTmpDir,
  sanitizeFileName,
  formatBytes,
  extractHttpError,
  fetchSmallBuffer,
  validateImageBuffer,
  normalizeImageToJpegBuffer,
  fetchVerifiedImageBuffer,
  unwrapWhatsAppMediaMessage,
  extractVisualOrQuotedMedia,
  streamToTempFile,
  streamHlsToTempFile,
  resolveFfmpegBin,
  probeVideoMetadata,
  extractVideoThumbBuffer,
  normalizeVideoForWhatsApp,
  sendMediaFromUrl
};
