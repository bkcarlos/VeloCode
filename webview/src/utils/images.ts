import type { ImageAttachment } from '@shared/types';

/** Images larger than this (either side) are downscaled before sending (keeps payload + history small). */
const MAX_SIDE = 2048;
/** Re-encode when the original exceeds this size. */
const MAX_BYTES_BEFORE_REENCODE = 1.5 * 1024 * 1024;
export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode image'));
    img.src = src;
  });
}

/**
 * Converts a pasted / dropped / picked image file into an ImageAttachment, downscaling large
 * screenshots (max 2048px side) and re-encoding oversized files to keep requests within limits.
 */
export async function fileToAttachment(file: File): Promise<ImageAttachment> {
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
    throw new Error(`Unsupported image type: ${file.type || 'unknown'}`);
  }
  let dataUrl = await readAsDataUrl(file);
  let mimeType = file.type;
  const img = await loadImage(dataUrl);
  let width = img.naturalWidth;
  let height = img.naturalHeight;

  const needsResize = Math.max(width, height) > MAX_SIDE;
  if ((needsResize || file.size > MAX_BYTES_BEFORE_REENCODE) && file.type !== 'image/gif') {
    const scale = needsResize ? MAX_SIDE / Math.max(width, height) : 1;
    width = Math.round(width * scale);
    height = Math.round(height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(img, 0, 0, width, height);
      // PNG keeps screenshots crisp; fall back to WebP when PNG is still too large
      let out = canvas.toDataURL('image/png');
      mimeType = 'image/png';
      if (out.length * 0.75 > MAX_BYTES_BEFORE_REENCODE) {
        out = canvas.toDataURL('image/webp', 0.9);
        mimeType = out.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg';
        if (mimeType === 'image/jpeg') out = canvas.toDataURL('image/jpeg', 0.9);
      }
      dataUrl = out;
    }
  }

  const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
  return {
    id: `img_${Math.random().toString(36).slice(2, 10)}`,
    name: file.name || 'pasted-image.png',
    mimeType,
    data,
    width,
    height,
    bytes: Math.floor((data.length * 3) / 4),
  };
}

export function attachmentSrc(img: ImageAttachment): string {
  return `data:${img.mimeType};base64,${img.data}`;
}

/** REQ-10: an image shown in the lightbox gallery (either inline src or lazily loaded from disk). */
export interface LightboxImage {
  src?: string;
  load?: () => Promise<string | undefined>;
  name: string;
  path?: string;
  width?: number;
  height?: number;
}
