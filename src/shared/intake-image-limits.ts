export const MAX_PROBLEM_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_PROBLEM_IMAGE_SIDE = 16384;
export const MAX_PROBLEM_IMAGE_PIXELS = 24 * 1024 * 1024;
export const MAX_PROBLEM_IMAGE_SET_PIXELS = 48 * 1024 * 1024;

export function assertProblemImageDimensions(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width > MAX_PROBLEM_IMAGE_SIDE || height > MAX_PROBLEM_IMAGE_SIDE || width * height > MAX_PROBLEM_IMAGE_PIXELS) {
    throw new Error('截图尺寸超限。单边最多 16,384 像素，单张最多 24 Mi 像素。');
  }
}

export function assertProblemImageSetPixels(images: ReadonlyArray<{ width: number; height: number }>) {
  if (images.reduce((pixels, image) => pixels + image.width * image.height, 0) > MAX_PROBLEM_IMAGE_SET_PIXELS) {
    throw new Error('三张截图合计最多 48 Mi 像素，请缩小或替换其中一张。');
  }
}
