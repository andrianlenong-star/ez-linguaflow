export interface TargetDimensions {
  width: number;
  height: number;
  resized: boolean;
}

/**
 * Pure helper to calculate aspect-ratio-preserving dimensions capped at maxDimension.
 */
export function computeTargetImageSize(
  width: number,
  height: number,
  maxDimension = 1600,
): TargetDimensions {
  const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : 0;
  const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : 0;
  if (safeW === 0 || safeH === 0 || maxDimension <= 0) {
    return { width: safeW, height: safeH, resized: false };
  }
  const longest = Math.max(safeW, safeH);
  if (longest <= maxDimension) {
    return { width: safeW, height: safeH, resized: false };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
    resized: true,
  };
}

function canvasToJpegFile(
  canvas: HTMLCanvasElement,
  filename: string,
  quality: number,
): Promise<File | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        resolve(new File([blob], filename, { type: 'image/jpeg' }));
      },
      'image/jpeg',
      quality,
    );
  });
}

function replaceWithJpegExtension(name: string): string {
  const base = (name || 'photo').replace(/\.[^.]+$/, '');
  return `${base || 'photo'}.jpg`;
}

/**
 * Resizes and compresses large phone photos in the browser before OCR upload
 * to significantly speed up upload time and multimodal AI processing.
 */
export async function compressImageFile(
  file: File,
  maxDimension = 1600,
  quality = 0.85,
): Promise<File> {
  // Skip re-encoding for already compact files (< 350 KB)
  if (file.size > 0 && file.size < 350 * 1024) {
    return file;
  }
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return file;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image for optimization.'));
      el.src = objectUrl;
    });

    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    const target = computeTargetImageSize(naturalW, naturalH, maxDimension);

    // If image dimensions are already small and file is modest (< 900 KB), keep original
    if (!target.resized && file.size < 900 * 1024) {
      return file;
    }

    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, target.width, target.height);

    const compressed = await canvasToJpegFile(
      canvas,
      replaceWithJpegExtension(file.name),
      quality,
    );
    if (!compressed || compressed.size >= file.size) {
      return file;
    }
    return compressed;
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Captures the current frame from a live video element into a compressed JPEG File.
 */
export async function captureVideoFrameToFile(
  video: HTMLVideoElement,
  maxDimension = 1600,
  quality = 0.85,
): Promise<File> {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const target = computeTargetImageSize(vw, vh, maxDimension);

  const canvas = document.createElement('canvas');
  canvas.width = target.width || vw;
  canvas.height = target.height || vh;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Gagal memproses gambar dari kamera.');
  }
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

  const file = await canvasToJpegFile(canvas, `camera-photo-${Date.now()}.jpg`, quality);
  if (!file) {
    throw new Error('Gagal mengambil foto dari kamera.');
  }
  return file;
}
