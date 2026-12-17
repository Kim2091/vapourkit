/**
 * The small cached pictures shown while the scrubber is dragged
 * (electron/scrubCache.ts makes them, one JPEG per frame).
 *
 * Two shapes, for the two stages: a data URL for the source picture shown
 * while the preview is closed, and packed RGB for the preview canvas, which
 * takes the same bytes the preview session sends.
 */

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

/** The cached picture nearest to `frame` as a data URL, or null if it has not been made. */
export async function scrubPictureUrl(path: string, frame: number): Promise<string | null> {
  const picture = await window.electronAPI.scrubPicture(path, Math.max(0, Math.round(frame))).catch(() => null);
  return picture ? `data:image/jpeg;base64,${toBase64(picture.data)}` : null;
}

export interface ScrubPictureFrame {
  pixels: Uint8Array;
  width: number;
  height: number;
  /** The source frame the picture is of, which can be a few frames off on long videos. */
  n: number;
}

/** The cached picture nearest to `frame` as packed RGB, or null if it has not been made. */
export async function scrubPictureFrame(path: string, frame: number): Promise<ScrubPictureFrame | null> {
  const picture = await window.electronAPI.scrubPicture(path, Math.max(0, Math.round(frame))).catch(() => null);
  if (!picture) return null;
  const bitmap = await createImageBitmap(new Blob([picture.data as BlobPart], { type: 'image/jpeg' }));
  try {
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(bitmap, 0, 0);
    const rgba = context.getImageData(0, 0, width, height).data;
    const pixels = new Uint8Array(width * height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      pixels[j] = rgba[i];
      pixels[j + 1] = rgba[i + 1];
      pixels[j + 2] = rgba[i + 2];
    }
    return { pixels, width, height, n: picture.n };
  } finally {
    bitmap.close();
  }
}
