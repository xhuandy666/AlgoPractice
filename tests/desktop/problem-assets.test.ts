import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { draftAssetPath, ProblemAssetService, problemAssetPath, referencedProblemAssets } from '../../src/desktop/problem-assets';
import { MAX_PROBLEM_IMAGE_BYTES } from '../../src/desktop/problem-image-format';

function chunk(name: string, data: Buffer) {
  const typeAndData = Buffer.concat([Buffer.from(name), data]), frame = Buffer.alloc(8);
  frame.writeUInt32BE(data.length); frame.writeUInt32BE(crc32(typeAndData), 4);
  return Buffer.concat([frame.subarray(0, 4), typeAndData, frame.subarray(4)]);
}
function png(color: number, width = 1, height = 1, metadata: Buffer[] = []) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), ...metadata,
    chunk('IDAT', deflateSync(Buffer.from([0, color, 15, 100, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

async function directory(t: test.TestContext) {
  const value = await mkdtemp(join(tmpdir(), 'intake-assets-'));
  t.after(() => rm(value, { recursive: true, force: true }));
  return value;
}

test('image preflight rejects oversize and animated assets without decoding; publication verifies complete PNG pixels', async t => {
  const root = await directory(t), draft = randomUUID();
  const decoder = t.mock.fn((bytes: Buffer) => bytes);
  const assets = new ProblemAssetService(root, decoder);
  await assert.rejects(assets.stage(draft, Buffer.alloc(MAX_PROBLEM_IMAGE_BYTES + 1)), /8 MiB/);
  await assert.rejects(assets.stage(draft, png(22, 16385)), /尺寸超限/);
  await assert.rejects(assets.stage(draft, png(22, 6500, 6500)), /尺寸超限/);
  await assert.rejects(assets.stage(draft, png(22, 1, 1, [chunk('acTL', Buffer.alloc(8))])), /格式不受支持/);
  assert.equal(decoder.mock.callCount(), 0);
  await assert.rejects(assets.stage(draft, png(22, 3)), /图片损坏/);
  const input = png(22, 1, 1, [chunk('tEXt', Buffer.from('Description\0private metadata'))]);
  const image = await assets.stage(draft, input);
  assert.deepEqual(await assets.readDraft(draft, image.hash), png(22));
  assert.equal(image.bytes, png(22).length);
});

test('draft and historical screenshots survive startup cleanup while orphaned and partial images are removed', async t => {
  const root = await directory(t), draftId = randomUUID(), cancelledId = randomUUID(), problemId = `custom-${randomUUID()}`;
  const assets = new ProblemAssetService(root, bytes => bytes);
  const first = await assets.stage(draftId, png(1)), second = await assets.stage(draftId, png(2)), orphan = await assets.stage(cancelledId, png(3));
  await assets.publish(draftId, problemId, [first]);
  await assets.publish(draftId, problemId, [first]);
  await assets.publish(cancelledId, problemId, [orphan]); // Published before a cancelled or interrupted database transaction.
  const pending = join(dirname(join(root, draftAssetPath(draftId, second.hash))), `.${second.hash}.png.${randomUUID()}.partial`);
  await writeFile(pending, 'incomplete');
  const snapshot = { problemAssets: [{ problemId, images: [first] }], draftAssets: [{ draftId, problemId, images: [first, second] }] };
  assert.deepEqual([...referencedProblemAssets(snapshot).keys()], [problemAssetPath(problemId, first.hash), draftAssetPath(draftId, second.hash)]);
  await assets.cleanup(snapshot);
  assert.deepEqual(await assets.readProblem(problemId, first.hash), png(1));
  assert.deepEqual(await assets.readDraft(draftId, second.hash), png(2));
  await assert.rejects(assets.readDraft(draftId, first.hash), { code: 'ENOENT' });
  await assert.rejects(assets.readDraft(cancelledId, orphan.hash), { code: 'ENOENT' });
  await assert.rejects(assets.readProblem(problemId, orphan.hash), { code: 'ENOENT' });
  await assert.rejects(readFile(pending), { code: 'ENOENT' });
  await assets.publish(draftId, problemId, [second, first]);
  assert.deepEqual(await assets.readProblem(problemId, second.hash), png(2));
});

test('asset files and their directories cannot escape the storage root through symlinks', { skip: process.platform === 'win32' }, async t => {
  const root = await directory(t), external = await directory(t), id = randomUUID();
  const assets = new ProblemAssetService(root, bytes => bytes);
  await mkdir(join(root, 'assets', 'drafts'), { recursive: true });
  await symlink(external, join(root, 'assets', 'drafts', id));
  await assert.rejects(assets.stage(id, png(1)), /截图目录无效/);
  await assert.rejects(assets.readDraft(id, 'a'.repeat(64)), /截图目录无效/);
  const existing = randomUUID(), image = await assets.stage(existing, png(5)), path = join(root, draftAssetPath(existing, image.hash));
  await rm(path);
  const externalImage = join(external, 'screenshot.png');
  await writeFile(externalImage, png(5));
  await symlink(externalImage, path);
  await assert.rejects(assets.readDraft(existing, image.hash), /普通文件/);
});
