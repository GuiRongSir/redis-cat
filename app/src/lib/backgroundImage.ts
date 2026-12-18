import { fitWithin } from './iconImage';

/** Longest edge kept for a console backdrop: enough for a wide pane, small
 *  enough to survive localStorage without pushing other preferences out. */
export const BACKGROUND_BOX = 1920;

/** The only shape this feature stores: a flattened picture, never a file path. */
export function isBackgroundImage(value: string | null): value is string {
  return !!value && /^data:image\/[a-z]+;base64,/i.test(value);
}

function loadPicture(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('unreadable image'));
    image.src = url;
  });
}

/**
 * Flatten a chosen picture into a compressed data URL. The canvas scales long
 * edges down and drops transparency onto the terminal's own dark surface, so a
 * screenshot or a PNG with alpha cannot turn into an unreadable white sheet.
 */
export async function prepareBackgroundImage(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('not an image');
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await loadPicture(url);
    const size = fitWithin(image.naturalWidth, image.naturalHeight, BACKGROUND_BOX);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('no canvas');
    }
    context.fillStyle = '#0E0F11';
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(image, 0, 0, size.width, size.height);
    return canvas.toDataURL('image/jpeg', 0.72);
  } finally {
    URL.revokeObjectURL(url);
  }
}
