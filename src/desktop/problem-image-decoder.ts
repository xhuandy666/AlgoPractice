import { WebContentsView } from 'electron';
import { MAX_PROBLEM_IMAGE_BYTES, stripPngMetadata } from './problem-image-format';
import type { ImageNormalizer } from './problem-assets';

export const normalizeProblemImage: ImageNormalizer = async (bytes, header) => {
  const input = header.format === 'png' ? stripPngMetadata(bytes) : bytes;
  const decoder = new WebContentsView({ webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false, partition: 'intake-image-decoder',
  } });
  const contents = decoder.webContents;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = async () => {
      await contents.loadURL('about:blank');
      const decoded: unknown = await contents.executeJavaScript(`(async () => {
        const bytes = Uint8Array.fromBase64(${JSON.stringify(input.toString('base64'))});
        const bitmap = await createImageBitmap(new Blob([bytes], { type: ${JSON.stringify(`image/${header.format}`)} }), { imageOrientation: 'none' });
        try {
          if (bitmap.width !== ${header.width} || bitmap.height !== ${header.height}) throw new Error('Unexpected dimensions');
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          canvas.getContext('2d').drawImage(bitmap, 0, 0);
          const png = await canvas.convertToBlob({ type: 'image/png' });
          if (png.size > ${MAX_PROBLEM_IMAGE_BYTES}) return null;
          return new Uint8Array(await png.arrayBuffer()).toBase64();
        } finally { bitmap.close(); }
      })()`);
      if (decoded === null) throw new Error('压缩后的单张截图超过 8 MiB，请缩小后重试。');
      if (typeof decoded !== 'string' || decoded.length > Math.ceil(MAX_PROBLEM_IMAGE_BYTES / 3) * 4) throw new Error('图片解码结果无效。');
      return Buffer.from(decoded, 'base64');
    };
    const expired = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('图片解码超时。')), 20_000); });
    return await Promise.race([work(), expired]);
  } finally {
    clearTimeout(timeout);
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
  }
};
