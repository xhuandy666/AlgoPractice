import { lstat, mkdir, readdir, rmdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { IntakeImage } from '../shared/interview-intake';
import { assertProblemImageSetPixels } from '../shared/intake-image-limits';
import type { BackupSnapshot } from '../shared/maintenance';
import { CONTENT_HASH, contentHash, publishFile, readRegularFile } from './attachment-service';
import { assertProblemImageDimensions, inspectImage, MAX_PROBLEM_IMAGE_BYTES, stripPngMetadata, validateStoredPng } from './problem-image-format';
import type { ProblemImageHeader } from './problem-image-format';

const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const draftIdPattern = new RegExp(`^${uuidPattern}$`);
const problemIdPattern = new RegExp(`^custom-${uuidPattern}$`);
const imageNamePattern = /^[0-9a-f]{64}\.png$/;
const partialNamePattern = /^\.[0-9a-f]{64}\.png\.[0-9a-f-]{36}\.partial$/;
const assetPathPattern = new RegExp(`^assets/(?:drafts/${uuidPattern}|problems/custom-${uuidPattern})/[0-9a-f]{64}\\.png$`);
export const isProblemAssetPath = (path: string) => assetPathPattern.test(path);
export function draftAssetPath(draftId: string, hash: string) {
  if (!draftIdPattern.test(draftId) || !CONTENT_HASH.test(hash)) throw new Error('草稿截图标识无效。');
  return `assets/drafts/${draftId}/${hash}.png`;
}
export function problemAssetPath(problemId: string, hash: string) {
  if (!problemIdPattern.test(problemId) || !CONTENT_HASH.test(hash)) throw new Error('题面截图标识无效。');
  return `assets/problems/${problemId}/${hash}.png`;
}

export type ImageNormalizer = (bytes: Buffer, header: ProblemImageHeader) => Buffer | Promise<Buffer>;
export type ImageSnapshot = Pick<BackupSnapshot, 'problemAssets' | 'draftAssets'>;

function validImageSet(images: readonly IntakeImage[]) {
  if (images.length > 3) throw new Error('最多可保存三张截图。');
  for (const image of images) {
    if (!CONTENT_HASH.test(image.hash) || !Number.isInteger(image.bytes) || image.bytes < 1 || image.bytes > MAX_PROBLEM_IMAGE_BYTES) throw new Error('图片引用无效。');
    assertProblemImageDimensions(image.width, image.height);
  }
  assertProblemImageSetPixels(images);
}

/** Each draft may refer either to its staging directory or to a retained version of the same problem. */
export function referencedProblemAssets(snapshot: ImageSnapshot): Map<string, IntakeImage> {
  const references = new Map<string, IntakeImage>();
  const remember = (path: string, image: IntakeImage) => {
    const prior = references.get(path);
    if (prior && (prior.width !== image.width || prior.height !== image.height || prior.bytes !== image.bytes)) throw new Error('同一截图的引用信息不一致。');
    references.set(path, image);
  };
  for (const { problemId, images } of snapshot.problemAssets ?? []) {
    validImageSet(images);
    for (const image of images) remember(problemAssetPath(problemId, image.hash), image);
  }
  for (const { draftId, problemId, images } of snapshot.draftAssets ?? []) {
    validImageSet(images);
    for (const image of images) {
      const published = problemId ? problemAssetPath(problemId, image.hash) : null;
      remember(published && references.has(published) ? published : draftAssetPath(draftId, image.hash), image);
    }
  }
  return references;
}

const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
async function assertAssetDirectory(root: string, relative: string, create = false) {
  let directory = root;
  for (const part of relative.split('/')) {
    directory = join(directory, part);
    if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(directory)).isDirectory()) throw new Error('截图目录无效。');
  }
}

export async function readProblemAsset(directory: string, path: string, image?: IntakeImage): Promise<Buffer> {
  if (!isProblemAssetPath(path)) throw new Error('截图路径无效。');
  await assertAssetDirectory(directory, path.slice(0, path.lastIndexOf('/')));
  const bytes = await readRegularFile(join(directory, path), MAX_PROBLEM_IMAGE_BYTES);
  if (contentHash(bytes) !== path.slice(-68, -4) || (image && bytes.length !== image.bytes)) throw new Error('截图摘要或大小校验失败。');
  if (image) {
    const { width, height } = await validateStoredPng(bytes);
    if (width !== image.width || height !== image.height) throw new Error('截图尺寸与数据库引用不一致。');
  }
  return bytes;
}

export class ProblemAssetService {
  readonly #directory: string;
  #decoding = false;
  constructor(dataDirectory: string, private readonly normalize: ImageNormalizer) { this.#directory = resolve(dataDirectory); }

  async stage(draftId: string, input: Uint8Array): Promise<IntakeImage> {
    if (!draftIdPattern.test(draftId)) throw new Error('草稿截图标识无效。');
    if (!(input instanceof Uint8Array) || input.byteLength < 1 || input.byteLength > MAX_PROBLEM_IMAGE_BYTES) throw new Error('单张截图必须在 8 MiB 以内。');
    if (this.#decoding) throw new Error('正在处理另一张截图，请稍后重试。');
    this.#decoding = true;
    try {
      const original = Buffer.from(input), header = inspectImage(original);
      const decoded = await this.normalize(original, header);
      if (decoded.length > MAX_PROBLEM_IMAGE_BYTES) throw new Error('压缩后的单张截图超过 8 MiB，请缩小后重试。');
      const bytes = stripPngMetadata(decoded);
      const { width, height } = await validateStoredPng(bytes);
      if (width !== header.width || height !== header.height) throw new Error('截图解码尺寸无效。');
      const image = { hash: contentHash(bytes), width, height, bytes: bytes.length };
      await this.#save(draftAssetPath(draftId, image.hash), image, bytes);
      return image;
    } finally { this.#decoding = false; }
  }

  async #save(path: string, image: IntakeImage, bytes: Buffer) {
    await assertAssetDirectory(this.#directory, path.slice(0, path.lastIndexOf('/')), true);
    try { await publishFile(join(this.#directory, path), bytes); }
    catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
      await readProblemAsset(this.#directory, path, image);
    }
  }

  async publish(draftId: string, problemId: string, images: readonly IntakeImage[]): Promise<void> {
    validImageSet(images);
    for (const image of images) {
      const path = problemAssetPath(problemId, image.hash);
      // Reused historical assets and interrupted publishes are already in the immutable final directory.
      try { await readProblemAsset(this.#directory, path, image); continue; }
      catch (error) { if (!missing(error)) throw error; }
      const bytes = await readProblemAsset(this.#directory, draftAssetPath(draftId, image.hash), image);
      await this.#save(path, image, bytes);
    }
  }

  readDraft(draftId: string, hash: string) { return readProblemAsset(this.#directory, draftAssetPath(draftId, hash)); }
  readProblem(problemId: string, hash: string) { return readProblemAsset(this.#directory, problemAssetPath(problemId, hash)); }

  /** Run before any writes or snapshots begin so no on-disk blob can be in flight. */
  async cleanup(snapshot: ImageSnapshot) {
    const referenced = referencedProblemAssets(snapshot);
    for (const kind of ['drafts', 'problems'] as const) {
      const folder = `assets/${kind}`;
      try { await assertAssetDirectory(this.#directory, folder); }
      catch (error) { if (missing(error)) continue; throw error; }
      const directory = join(this.#directory, folder);
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !(kind === 'drafts' ? draftIdPattern : problemIdPattern).test(entry.name)) continue;
        const relative = `${folder}/${entry.name}`, group = join(directory, entry.name);
        for (const file of await readdir(group, { withFileTypes: true })) {
          if (!file.isFile() || (!imageNamePattern.test(file.name) && !partialNamePattern.test(file.name)) || referenced.has(`${relative}/${file.name}`)) continue;
          await unlink(join(group, file.name));
        }
        await rmdir(group).catch(error => {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOTEMPTY') throw error;
        });
      }
    }
  }
}
