import * as path from 'node:path';

export const MAX_INLINE_ATTACHMENT_BYTES = 8 * 1024 * 1024;

export const SAFE_RASTER_IMAGE_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
};

export const SAFE_NON_IMAGE_INLINE_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/x-msvideo': '.avi',
  'video/ogg': '.ogv',
};

const SAFE_RASTER_EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

const DISALLOWED_VECTOR_EXTS = new Set(['.svg', '.svgz', '.eps', '.ai', '.wmf', '.emf']);
const DISALLOWED_VECTOR_MIME_RE = /^(?:image\/svg\+xml|image\/svg|image\/x-eps|application\/postscript|image\/x-wmf|image\/x-emf)$/i;
const MARKUP_PREFIX_RE = /^(?:<\?xml\b|<!doctype\b|<svg\b|<html\b|<script\b)/i;
const DATA_URL_RE = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)$/;

export function detectSafeRasterImageFormat(buf: Buffer): { mediaType: string; ext: string } | null {
  if (!Buffer.isBuffer(buf) || buf.byteLength === 0) return null;

  const headText = buf
    .subarray(0, Math.min(512, buf.byteLength))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (MARKUP_PREFIX_RE.test(headText) || /<svg[\s>]/i.test(headText)) {
    return null;
  }

  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mediaType: 'image/png', ext: '.png' };
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mediaType: 'image/jpeg', ext: '.jpg' };
  }
  if (buf.byteLength >= 6) {
    const gifSig = buf.subarray(0, 6).toString('ascii');
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
      return { mediaType: 'image/gif', ext: '.gif' };
    }
  }
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mediaType: 'image/webp', ext: '.webp' };
  }
  if (buf.byteLength >= 14 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mediaType: 'image/bmp', ext: '.bmp' };
  }
  if (buf.byteLength >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') {
      return { mediaType: 'image/avif', ext: '.avif' };
    }
  }
  return null;
}

export type InlineAttachmentValidationResult =
  | {
      ok: true;
      buffer: Buffer;
      safeName: string;
      effectiveMime: string;
      isImage: boolean;
      isVideo: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Validates inline attachment payloads before writing to disk.
 * Strictly blocks raw vector formats (SVG/SVGZ/etc.), XML/HTML spoofing, unknown image MIMEs,
 * and raster magic-byte mismatches while permitting validated safe raster images and supported inline files.
 */
export function validateInlineAttachmentPayload(params: {
  name: string;
  mimeType: string;
  dataUrl: string;
  maxBytes?: number | undefined;
}): InlineAttachmentValidationResult {
  const maxBytes = params.maxBytes ?? MAX_INLINE_ATTACHMENT_BYTES;
  const match = DATA_URL_RE.exec(params.dataUrl);
  if (!match) {
    return { ok: false, reason: 'Unsupported file format.' };
  }

  const buf = Buffer.from(match[2]!, 'base64');
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
    return {
      ok: false,
      reason: 'Attachments must be 8 MB or smaller. For larger videos, use 📎 or drag from Explorer.',
    };
  }

  let safeName = path.basename(params.name.trim() || 'attachment').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  if (!safeName) safeName = 'attachment';

  const ext = path.extname(safeName).toLowerCase();
  const declaredMime = params.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  const dataUrlMime = (match[1] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const effectiveMime = declaredMime || dataUrlMime;

  if (
    DISALLOWED_VECTOR_EXTS.has(ext) ||
    DISALLOWED_VECTOR_MIME_RE.test(declaredMime) ||
    DISALLOWED_VECTOR_MIME_RE.test(dataUrlMime) ||
    declaredMime.includes('svg') ||
    dataUrlMime.includes('svg')
  ) {
    return { ok: false, reason: 'For security, vector images such as SVG cannot be stored inline. Use a raster image such as PNG, JPEG or WebP.' };
  }

  const isClaimedImage =
    effectiveMime.startsWith('image/') ||
    Object.prototype.hasOwnProperty.call(SAFE_RASTER_EXT_TO_MIME, ext);

  if (isClaimedImage) {
    if (effectiveMime && !Object.prototype.hasOwnProperty.call(SAFE_RASTER_IMAGE_MIME_TO_EXT, effectiveMime)) {
      return { ok: false, reason: `Unsupported image format (${effectiveMime}). Only PNG/JPEG/WebP/GIF/BMP/AVIF are allowed.` };
    }
    const detected = detectSafeRasterImageFormat(buf);
    if (!detected) {
      return { ok: false, reason: 'Could not validate as a safe raster image (PNG/JPEG/WebP/GIF/BMP/AVIF).' };
    }
    if (declaredMime && declaredMime !== detected.mediaType) {
      return { ok: false, reason: `Image MIME type (${declaredMime}) does not match the file data (${detected.mediaType}).` };
    }
    if (dataUrlMime && dataUrlMime !== detected.mediaType) {
      return { ok: false, reason: `Image MIME type (${dataUrlMime}) does not match the file data (${detected.mediaType}).` };
    }
    if (ext && SAFE_RASTER_EXT_TO_MIME[ext] !== detected.mediaType) {
      return { ok: false, reason: `Image extension (${ext}) does not match the file data (${detected.mediaType}).` };
    }
    if (!path.extname(safeName)) {
      safeName += detected.ext;
    }
    return {
      ok: true,
      buffer: buf,
      safeName,
      effectiveMime: detected.mediaType,
      isImage: true,
      isVideo: false,
    };
  }

  if (!Object.prototype.hasOwnProperty.call(SAFE_NON_IMAGE_INLINE_MIME_TO_EXT, effectiveMime)) {
    const headText = buf.subarray(0, Math.min(512, buf.byteLength)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (MARKUP_PREFIX_RE.test(headText) || /<svg[\s>]/i.test(headText)) {
      return { ok: false, reason: 'SVG/XML cannot be stored inline.' };
    }
  }

  const inferredExt = SAFE_NON_IMAGE_INLINE_MIME_TO_EXT[effectiveMime] ?? '';
  if (!path.extname(safeName) && inferredExt) {
    safeName += inferredExt;
  }

  return {
    ok: true,
    buffer: buf,
    safeName,
    effectiveMime,
    isImage: false,
    isVideo: effectiveMime.startsWith('video/'),
  };
}
