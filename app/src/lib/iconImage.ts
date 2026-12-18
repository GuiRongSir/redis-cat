/** The square a mark's picture is kept inside. Marks are drawn at 14–28px, so
 *  96px covers a 3x window without carrying a photograph's worth of bytes into
 *  the preference store. */
export const ICON_BOX = 96;

/** Fit a picture inside a square box without changing its shape. Never scales
 *  up: a small picture keeps its own size rather than turning soft. */
export function fitWithin(
  width: number,
  height: number,
  box = ICON_BOX,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (!Number.isFinite(longest) || longest <= 0) {
    return { width: box, height: box };
  }
  const scale = Math.min(1, box / longest);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function loadPicture(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('unreadable image'));
    image.src = url;
  });
}

/** Read the picture a user picked into a small PNG data URL. Everything is
 *  drawn through a canvas — an SVG included — so whatever the file carries is
 *  flattened to pixels before it reaches the store, and the mark never depends
 *  on a file still being where it was chosen from. Both marks the settings let a
 *  reader replace — the database's and the folder's — come through here. */
export async function prepareIcon(file: File, box = ICON_BOX): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('not an image');
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await loadPicture(url);
    const size = fitWithin(image.naturalWidth, image.naturalHeight, box);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('no canvas');
    }
    context.drawImage(image, 0, 0, size.width, size.height);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}
