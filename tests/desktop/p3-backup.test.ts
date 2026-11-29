import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { AttachmentService, contentHash } from '../../src/desktop/attachment-service';
import { BackupService, recoverInterruptedRestore } from '../../src/desktop/backup-service';
import { isDatabaseCorruption } from '../../src/desktop/startup-errors';
import { OfficialAiCoach } from '../../src/desktop/official-ai-coach';
import { draftAssetPath, ProblemAssetService, problemAssetPath } from '../../src/desktop/problem-assets';
import { previewIntake, type IntakeDraft } from '../../src/shared/interview-intake';
import { DEFAULT_REMINDER_SETTINGS, REMINDER_SETTINGS_FILE, type BackupManifest, type BackupSnapshot, type BackupServiceOptions } from '../../src/shared/maintenance';
import type { Attachment } from '../../src/shared/learning';
import { defaultStressConfig, type StressCounterexample } from '../../src/shared/stress';
import { APPLICATION_ID, SCHEMA_VERSION } from '../../src/storage/schema';
import { config } from '../ai/helpers';
const learning = { dailyReviewBudget: 3, dailyPracticeGoal: 3, timeZone: 'Asia/Shanghai', updatedAt: '2026-09-08T00:00:00.000Z', aiAutoAnalyzeOfficial: false };
function inspectSnapshot(path: string): BackupSnapshot {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA quick_check').all().map(row => row.quick_check), ['ok']);
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version); if (version !== 3) throw new Error('unsupported schema');
    const attachments = db.prepare('SELECT DISTINCT a.metadata FROM attachments a JOIN note_versions n ON n.hash=a.hash ORDER BY a.hash').all().map(row => JSON.parse(String(row.metadata)) as Attachment);
    return { schemaVersion: version, attachments, mediaHashes: db.prepare('SELECT DISTINCT hash FROM media_versions ORDER BY hash').all().map(row => String(row.hash)), learningSettings: JSON.parse(String(db.prepare("SELECT value FROM settings WHERE key='learning'").get()!.value)) };
  } finally { db.close(); }
}
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'p3-backup-')); let database: DatabaseSync | undefined = new DatabaseSync(join(root, 'practice.sqlite'));
  database.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=3; CREATE TABLE items(value TEXT); CREATE TABLE attachments(hash TEXT PRIMARY KEY,metadata TEXT); CREATE TABLE note_versions(id TEXT,hash TEXT); CREATE TABLE media_versions(hash TEXT); CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
  database.prepare('INSERT INTO items VALUES (?)').run('original'); database.prepare('INSERT INTO settings VALUES (?,?)').run('learning', JSON.stringify(learning));
  const events: string[] = []; let now = new Date('2026-09-08T12:00:00Z'), activeInterview = false, failOpen = false, failCredentials = false, maintenance = false;
  const options: BackupServiceOptions = { dataDirectory: root, appVersion: '0.3.0', now: () => now,
    snapshotDatabase: path => sqliteBackup(database!, path), inspectSnapshot, getReminderSettings: () => ({ ...DEFAULT_REMINDER_SETTINGS }),
    lifecycle: { hasActiveInterview: () => activeInterview, enterMaintenance: async () => { events.push('enter'); maintenance = true; },
      closeDatabase: () => { events.push('close'); database?.close(); database = undefined; },
      openDatabase: () => { events.push('open'); if (failOpen) { failOpen = false; throw new Error('reopen failed'); } database = new DatabaseSync(join(root, 'practice.sqlite')); assert.deepEqual(database.prepare('PRAGMA quick_check').all().map(row => row.quick_check), ['ok']); },
      clearCredentials: async () => { events.push('credentials'); if (failCredentials) throw new Error('credential clear failed'); await rm(join(root, 'private-key.json'), { force: true }); },
      leaveMaintenance: restored => { events.push(`leave:${restored}`); maintenance = false; },
    } };
  const service = new BackupService(options);
  const attachments = new AttachmentService({ directory: join(root, 'attachments'), getAttachment: hash => { const row = database!.prepare('SELECT metadata FROM attachments WHERE hash=?').get(hash); return row ? JSON.parse(String(row.metadata)) : undefined; },
    registerAttachment: attachment => { database!.prepare('INSERT INTO attachments VALUES (?,?)').run(attachment.hash, JSON.stringify(attachment)); return attachment; } });
  t.after(async () => { database?.close(); await rm(root, { recursive: true, force: true }); });
  return { root, options, service, attachments, events, db: () => database!, setDay: (value: string) => { now = new Date(value); }, setInterview: (value: boolean) => { activeInterview = value; }, failOpen: () => { failOpen = true; }, failCredentials: () => { failCredentials = true; }, maintenance: () => maintenance };
}
async function addAttachment(f: Awaited<ReturnType<typeof fixture>>, text: string, referenced = true) {
  const path = join(f.root, `${randomUUID()}.md`); await writeFile(path, text); const attachment = await f.attachments.addFile(path);
  if (referenced) f.db().prepare('INSERT INTO note_versions VALUES (?,?)').run(randomUUID(), attachment.hash); return attachment;
}
function unpack(bytes: Buffer) {
  const entries: { name: string; bytes: Buffer }[] = []; let offset = 0;
  while (offset < bytes.length && bytes[offset]) {
    const prefix = bytes.toString('ascii', offset + 345, offset + 500).replace(/\0.*$/, '');
    const leaf = bytes.toString('ascii', offset, offset + 100).replace(/\0.*$/, ''), name = prefix ? `${prefix}/${leaf}` : leaf;
    const size = parseInt(bytes.toString('ascii', offset + 124, offset + 136), 8);
    entries.push({ name, bytes: Buffer.from(bytes.subarray(offset + 512, offset + 512 + size)) }); offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}
function pack(entries: { name: string; bytes: Buffer; type?: string }[]) {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    const split = entry.name.lastIndexOf('/');
    if (entry.name.length > 100 && split !== -1) { header.write(entry.name.slice(0, split), 345, 155); header.write(entry.name.slice(split + 1), 0, 100); }
    else header.write(entry.name, 0, 100);
    header.write('0000600\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(entry.bytes.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136); header.fill(32, 148, 156); header[156] = (entry.type ?? '0').charCodeAt(0); header.write('ustar\0', 257); header.write('00', 263);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, entry.bytes, Buffer.alloc((512 - entry.bytes.length % 512) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}
async function transformed(f: { root: string }, source: string, change: (entries: ReturnType<typeof unpack>) => void, updateHashes = false) {
  const entries = unpack(await readFile(source)); change(entries);
  if (updateHashes) {
    const manifest = JSON.parse(entries[0].bytes.toString()) as BackupManifest;
    manifest.files = entries.slice(1).map(entry => ({ path: entry.name, size: entry.bytes.length, sha256: contentHash(entry.bytes) })); manifest.dataFingerprint = contentHash(Buffer.from(JSON.stringify(manifest.files)));
    entries[0].bytes = Buffer.from(JSON.stringify(manifest));
  }
  const file = join(f.root, `${randomUUID()}.algobak`); await writeFile(file, pack(entries)); return file;
}
test('complete backup uses an online SQLite snapshot and only its historical references, excluding credentials', async t => {
  const f = await fixture(t); const old = await addAttachment(f, 'previous note version'), orphan = await addAttachment(f, 'unreferenced file', false);
  const image = Buffer.from([137,80,78,71,13,10,26,10,1,2,3]), imageHash = contentHash(image); await mkdir(join(f.root, 'media')); await writeFile(join(f.root, 'media', imageHash), image); f.db().prepare('INSERT INTO media_versions VALUES (?)').run(imageHash);
  await writeFile(join(f.root, 'private-key.json'), 'SECRET-DO-NOT-BACKUP');
  const ordinarySnapshot = f.options.snapshotDatabase;
  f.options.snapshotDatabase = async path => { await ordinarySnapshot(path); f.db().prepare('DELETE FROM note_versions').run(); f.db().prepare('INSERT INTO note_versions VALUES (?,?)').run(randomUUID(), orphan.hash); };
  const backup = await f.service.create(), names = backup.manifest.files.map(file => file.path);
  assert.ok(names.includes(`attachments/${old.hash}`)); assert.ok(!names.includes(`attachments/${orphan.hash}`)); assert.ok(names.includes(`media/${imageHash}`));
  assert.ok(!(await readFile(backup.path)).includes(Buffer.from('SECRET-DO-NOT-BACKUP')));
  assert.deepEqual((await f.service.inspect(backup.path)).manifest, backup.manifest); assert.equal(f.events.length, 0);
});
test('restore replaces the closed database, referenced attachments and media, makes a pre-backup and clears credentials', async t => {
  const f = await fixture(t), attachment = await addAttachment(f, 'restore this note'); const backup = await f.service.create();
  f.db().prepare('UPDATE items SET value=?').run('after backup'); const extra = await addAttachment(f, 'after backup attachment'); await writeFile(join(f.root, 'private-key.json'), 'secret');
  const result = await f.service.restore(backup.path, backup.manifest);
  assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'original'); assert.equal((await f.attachments.read(attachment.hash)).bytes.toString(), 'restore this note');
  await assert.rejects(f.attachments.read(extra.hash)); await assert.rejects(stat(join(f.root, 'private-key.json')));
  assert.equal(result.preRestoreBackup.manifest.kind, 'before-restore'); assert.ok(result.preRestoreBackup.manifest.files.some(file => file.path === `attachments/${extra.hash}`));
  assert.deepEqual(f.events, ['enter', 'close', 'open', 'credentials', 'leave:true']); assert.equal(f.maintenance(), false);
  assert.deepEqual(JSON.parse((await readFile(join(f.root, REMINDER_SETTINGS_FILE))).toString()), DEFAULT_REMINDER_SETTINGS);
  await f.service.restore(result.preRestoreBackup.path, result.preRestoreBackup.manifest); assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'after backup');
});
test('valid restore into a fresh independent data directory retains notes and DB values', async t => {
  const source = await fixture(t), attachment = await addAttachment(source, 'portable history'), backup = await source.service.create();
  const target = await fixture(t); target.db().prepare('DELETE FROM items').run(); await target.service.restore(backup.path, backup.manifest);
  assert.equal(target.db().prepare('SELECT value FROM items').get()!.value, 'original'); assert.equal((await target.attachments.read(attachment.hash)).bytes.toString(), 'portable history');
});
test('tampered, truncated, missing-reference and internally corrupt SQLite packages leave healthy data untouched', async t => {
  const f = await fixture(t); await addAttachment(f, 'necessary historical attachment'); const backup = await f.service.create();
  const damaged = await transformed(f, backup.path, entries => { entries.find(entry => entry.name === 'database.sqlite')!.bytes[0] ^= 255; });
  const corruptDatabase = await transformed(f, backup.path, entries => { entries.find(entry => entry.name === 'database.sqlite')!.bytes.fill(65); }, true);
  const missingReference = await transformed(f, backup.path, entries => { entries.splice(entries.findIndex(entry => entry.name.startsWith('attachments/')), 1); }, true);
  const truncated = join(f.root, 'truncated.algobak'); const bytes = await readFile(backup.path); await writeFile(truncated, bytes.subarray(0, bytes.length - 1));
  for (const file of [damaged, corruptDatabase, missingReference, truncated]) { await assert.rejects(f.service.restore(file)); assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'original'); }
  assert.deepEqual(f.events, []); assert.equal((await readdir(f.root)).filter(name => name.startsWith('.verify-')).length, 0);
});
test('path traversal, symlink/hardlink TAR entries, duplicate entries and oversized headers are rejected before maintenance', async t => {
  const f = await fixture(t), backup = await f.service.create();
  for (const path of ['../outside', '/tmp/outside', 'attachments/../../outside', 'settings.json/evil']) {
    const file = await transformed(f, backup.path, entries => { entries[1].name = path; }); await assert.rejects(f.service.restore(file));
  }
  for (const type of ['1', '2', 'x', '5']) { const entries = unpack(await readFile(backup.path)); const file = join(f.root, `${type}.algobak`); await writeFile(file, pack(entries.map((entry, index) => ({ ...entry, type: index === 1 ? type : '0' })))); await assert.rejects(f.service.restore(file)); }
  const duplicate = await transformed(f, backup.path, entries => { entries.push(entries[1]); }); await assert.rejects(f.service.restore(duplicate));
  const oversized = await readFile(backup.path), firstData = 512 + Math.ceil(unpack(oversized)[0].bytes.length / 512) * 512;
  oversized.write('77777777777\0', firstData + 124); oversized.fill(32, firstData + 148, firstData + 156);
  oversized.write(oversized.subarray(firstData, firstData + 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', firstData + 148);
  const largeFile = join(f.root, 'too-large.algobak'); await writeFile(largeFile, oversized); await assert.rejects(f.service.restore(largeFile)); assert.deepEqual(f.events, []);
});
test('backup preview identity and active interview are checked before entering maintenance', async t => {
  const f = await fixture(t), backup = await f.service.create();
  await assert.rejects(f.service.restore(backup.path, { id: randomUUID(), dataFingerprint: backup.manifest.dataFingerprint }), /预览后已变化/);
  await assert.rejects(f.service.restore(backup.path, { id: backup.manifest.id, dataFingerprint: '0'.repeat(64) }), /预览后已变化/);
  f.setInterview(true); await assert.rejects(f.service.restore(backup.path), /活动面试/); assert.deepEqual(f.events, []);
});
test('reopen or credential-clear failure rolls every managed path back before unlocking', async t => {
  for (const phase of ['open', 'credentials']) {
    const f = await fixture(t), backup = await f.service.create(); f.db().prepare('UPDATE items SET value=?').run('healthy latest'); const attachment = await addAttachment(f, 'latest note');
    if (phase === 'open') f.failOpen(); else f.failCredentials();
    await assert.rejects(f.service.restore(backup.path), phase === 'open' ? /reopen failed/ : /credential clear failed/);
    assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'healthy latest'); assert.equal((await f.attachments.read(attachment.hash)).bytes.toString(), 'latest note');
    assert.equal(f.events.at(-1), 'leave:false'); assert.equal(f.maintenance(), false); assert.equal(f.service.status().busy, false);
    assert.equal((await readdir(f.root)).filter(name => name === '.restore-journal.json' || name.startsWith('.restore-')).length, 0);
  }
});
test('startup journal recovery rolls back an interrupted multi-path switch before opening SQLite', async t => {
  const f = await fixture(t); await f.options.lifecycle.closeDatabase(); const id = randomUUID(), operation = join(f.root, `.restore-${id}`); await mkdir(join(operation, 'original'), { recursive: true }); await mkdir(join(operation, 'prepared'));
  const names = ['practice.sqlite', 'practice.sqlite-wal', 'practice.sqlite-shm', 'attachments', 'media', REMINDER_SETTINGS_FILE];
  const entries = await Promise.all(names.map(async name => ({ name, hadOriginal: await stat(join(f.root, name)).then(() => true, () => false) })));
  await writeFile(join(f.root, '.restore-journal.json'), JSON.stringify({ version: 1, id, phase: 'swapping', entries }));
  await rename(join(f.root, 'practice.sqlite'), join(operation, 'original', 'practice.sqlite')); await writeFile(join(f.root, 'practice.sqlite'), 'partial new database');
  assert.deepEqual(await recoverInterruptedRestore(f.root), { recovered: true, outcome: 'rolled-back' });
  await f.options.lifecycle.openDatabase(); assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'original'); assert.deepEqual(await recoverInterruptedRestore(f.root), { recovered: false });
});
test('automatic backups require changes, run at most once per local day, retain seven and never remove manual backups', async t => {
  const f = await fixture(t), manual = await f.service.create(); const first = await f.service.autoBackup('Asia/Shanghai'); assert.ok(first);
  f.db().prepare('UPDATE items SET value=?').run('changed same day'); assert.equal(await f.service.autoBackup('Asia/Shanghai'), null);
  for (let day = 9; day <= 16; day++) { f.setDay(`2026-09-${String(day).padStart(2, '0')}T12:00:00Z`); f.db().prepare('UPDATE items SET value=?').run(`day ${day}`); assert.ok(await f.service.autoBackup('Asia/Shanghai')); }
  const summaries = await f.service.list(); assert.equal(summaries.filter(row => row.manifest.kind === 'automatic').length, 7); assert.ok(summaries.some(row => row.path === manual.path));
  f.setDay('2026-09-17T12:00:00Z'); assert.equal(await f.service.autoBackup('Asia/Shanghai'), null); assert.ok(await stat(manual.path));
  // The copy folder feature reads this cheap listing: automatic backups only, never manual ones.
  const listed = await f.service.automaticBackups(), automatic = summaries.filter(row => row.manifest.kind === 'automatic');
  assert.deepEqual(listed.map(row => row.id).sort(), automatic.map(row => row.manifest.id).sort());
  assert.ok(listed.every(row => row.path.startsWith(f.service.backupDirectory) && row.modified instanceof Date));
});
test('the minute timer skips revalidation once today is backed up, but rechecks a backup file that changed', async t => {
  const f = await fixture(t), first = await f.service.autoBackup('Asia/Shanghai'); assert.ok(first);
  await writeFile(first.path, 'damaged after today\'s backup');
  assert.equal(await f.service.autoBackup('Asia/Shanghai'), null); assert.equal(f.service.status().lastError, null, 'today is done; existing packages are not reopened every minute');
  f.setDay('2026-09-09T12:00:00Z'); f.db().prepare('UPDATE items SET value=?').run('next day');
  assert.ok(await f.service.autoBackup('Asia/Shanghai')); assert.match(f.service.status().lastError ?? '', /已有自动备份损坏/);
});
test('future SQLite versions and non-whitelisted settings are rejected even with correct package hashes', async t => {
  const f = await fixture(t), backup = await f.service.create();
  const badSettings = await transformed(f, backup.path, entries => { const settings = entries.find(entry => entry.name === 'settings.json')!; const value = JSON.parse(settings.bytes.toString()); value.apiKey = 'secret'; settings.bytes = Buffer.from(JSON.stringify(value)); }, true);
  await assert.rejects(f.service.restore(badSettings), /不允许的设置字段/);
  const future = await transformed(f, backup.path, entries => { const db = entries.find(entry => entry.name === 'database.sqlite')!; db.bytes.writeUInt32BE(99, 60); const manifest = JSON.parse(entries[0].bytes.toString()); manifest.databaseVersion = 99; entries[0].bytes = Buffer.from(JSON.stringify(manifest)); }, true);
  await assert.rejects(f.service.restore(future), /unsupported schema/); assert.deepEqual(f.events, []);
});
test('if even the rolled-back database cannot reopen, restore stays in maintenance instead of unlocking writes', async t => {
  const f = await fixture(t), backup = await f.service.create(); f.db().prepare('UPDATE items SET value=?').run('must survive');
  const reopen = f.options.lifecycle.openDatabase; f.options.lifecycle.openDatabase = () => { throw new Error('persistent reopen failure'); };
  await assert.rejects(f.service.restore(backup.path), /保持维护态/); assert.equal(f.maintenance(), true); assert.ok(!f.events.includes('leave:false'));
  f.options.lifecycle.openDatabase = reopen; await reopen(); assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'must survive'); await f.options.lifecycle.leaveMaintenance(false);
});
test('real PracticeStore notes, historical attachments and AI opt-in survive full restore without replaying old results', async t => {
  const { PracticeStore } = await import('../../src/storage/practice-store');
  const directory = await mkdtemp(join(tmpdir(), 'p3-real-store-')); let store = new PracticeStore(join(directory, 'practice.sqlite'));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const attachmentService = new AttachmentService({ directory: join(directory, 'attachments'), getAttachment: hash => store.getAttachment(hash), registerAttachment: attachment => store.registerAttachment(attachment) });
  const input = join(directory, 'invariant.md'); await writeFile(input, '# 保存不变量\n所有历史附件都应可恢复。'); const attachment = await attachmentService.addFile(input);
  const first = store.saveNote({ requestId: randomUUID(), kind: 'topic', subjectId: 'binary-search', title: '边界', markdown: '旧版本有附件', attachmentHashes: [attachment.hash] });
  store.saveNote({ requestId: randomUUID(), noteId: first.id, kind: 'topic', subjectId: 'binary-search', title: '边界', markdown: '新版本正文', attachmentHashes: [], expectedVersion: first.latestVersion });
  store.updateLearningSettings({ dailyReviewBudget: 7, dailyPracticeGoal: 9, timeZone: 'Asia/Shanghai', aiAutoAnalyzeOfficial: true });
  const problem = store.upsertProblem({ id: 'leetcode-cn:problem:portable-ai-test', source: 'leetcode-cn', sourceId: '1', sourceUrl: 'https://leetcode.cn/problems/two-sum/',
    title: '原创备份协议测试', difficulty: '简单', tags: [], description: '返回输入值。', descriptionFormat: 'plain', constraints: [], mode: 'function',
    starter: { python: 'class Solution:\n    def solve(self, n):\n        return n\n' }, adapter: { method: 'solve', params: ['int'], returns: 'int' }, cases: [{ args: [1], expected: 1 }] });
  const attempt = store.startAttempt({ problemId: problem.id, problemVersion: problem.version, language: 'python', answerFormat: 'function' });
  const draft = store.saveDraft({ problemId: problem.id, language: 'python', code: problem.content.starter.python!, answerFormat: 'function' });
  const officialId = randomUUID();
  store.beginOfficialSubmission({ requestId: officialId, attemptId: attempt.id, code: draft.code, expectedDraftRevision: draft.revision, slug: 'two-sum', sourceId: '1' });
  store.updateOfficialSubmission(officialId, { status: 'judging', submissionId: '100' });
  store.updateOfficialSubmission(officialId, { status: 'completed', result: { status: 'accepted', statusMessage: 'Accepted' } });
  let providerReads = 0, requests = 0;
  const makeCoach = () => new OfficialAiCoach({ store: () => store, allowed: () => true,
    provider: async () => { providerReads++; return { config: config(), hasKey: true, secureStorageAvailable: null }; },
    request: async () => { requests++; throw new Error('A restored result must not start a model call'); } });
  let coach = makeCoach();
  t.after(async () => { coach.pause(); await coach.idle(); });
  const service = new BackupService({ dataDirectory: directory, appVersion: '0.3.0', snapshotDatabase: path => store.backupTo(path), inspectSnapshot: path => PracticeStore.inspectBackupSnapshot(path), getReminderSettings: () => ({ ...DEFAULT_REMINDER_SETTINGS }),
    lifecycle: { hasActiveInterview: () => false, enterMaintenance: async () => { coach.pause(); await coach.idle(); }, closeDatabase: () => store.close(),
      openDatabase: () => { store = new PracticeStore(join(directory, 'practice.sqlite')); coach = makeCoach(); }, clearCredentials: async () => {}, leaveMaintenance: () => { coach.resume(); } } });
  const backup = await service.create(); assert.ok(backup.manifest.files.some(file => file.path === `attachments/${attachment.hash}`));
  const portableSettings = JSON.parse(unpack(await readFile(backup.path)).find(entry => entry.name === 'settings.json')!.bytes.toString());
  assert.equal(portableSettings.learning.aiAutoAnalyzeOfficial, true);
  const before = store.listNoteVersions(first.id); store.deleteNote(first.id, 2); store.updateLearningSettings({ dailyReviewBudget: 1, dailyPracticeGoal: 2, aiAutoAnalyzeOfficial: false });
  await service.restore(backup.path, backup.manifest);
  assert.deepEqual(store.listNoteVersions(first.id), before); assert.equal(store.getLearningSettings().dailyReviewBudget, 7); assert.equal(store.getLearningSettings().dailyPracticeGoal, 9);
  assert.equal(store.getLearningSettings().aiAutoAnalyzeOfficial, true); assert.equal(store.getOfficialSubmission(officialId)?.status, 'completed');
  coach.wake(); await coach.idle(); assert.equal(providerReads, 0); assert.equal(requests, 0); assert.deepEqual(store.listAIRequests(attempt.id), []);
  assert.equal((await attachmentService.read(attachment.hash)).bytes.toString(), '# 保存不变量\n所有历史附件都应可恢复。'); store.integrityCheck();
});

test('a format 2 schema 11 archive validates its original hashes and references before isolated migration and swap', async t => {
  const { PracticeStore } = await import('../../src/storage/practice-store');
  const root = await mkdtemp(join(tmpdir(), 'tilian-schema11-restore-'));
  const legacy = join(root, 'legacy'), target = join(root, 'target');
  const oldPath = join(legacy, 'practice.sqlite'), targetPath = join(target, 'practice.sqlite');
  const oldStore = new PracticeStore(oldPath);
  let live = new PracticeStore(targetPath);
  let legacyDatabase: DatabaseSync | undefined;
  t.after(async () => { legacyDatabase?.close(); oldStore.close(); live.close(); await rm(root, { recursive: true, force: true }); });
  const legacyAttachment = new AttachmentService({ directory: join(legacy, 'attachments'), getAttachment: hash => oldStore.getAttachment(hash),
    registerAttachment: attachment => oldStore.registerAttachment(attachment) });
  const notePath = join(root, 'evidence.md');
  await writeFile(notePath, '# original');
  const attachment = await legacyAttachment.addFile(notePath);
  const note = oldStore.saveNote({ requestId: randomUUID(), kind: 'topic', subjectId: 'arrays', title: 'Old note', markdown: 'Old content', attachmentHashes: [attachment.hash] });
  const oldProblem = oldStore.upsertProblem({ id: 'original', source: 'local', title: 'Original', mode: 'acm', starter: {}, cases: [], tags: [],
    description: '', descriptionFormat: 'plain', constraints: [], difficulty: '简单' });
  oldStore.saveDraft({ problemId: oldProblem.id, language: 'python', code: 'old draft' });
  oldStore.close();
  const old = legacyDatabase = new DatabaseSync(oldPath);
  old.exec(`DROP VIEW problem_solve_evidence; DROP TABLE intake_sample_reviews; DROP TABLE intake_manual_solves; DROP TABLE intake_confirmations; DROP TABLE intake_drafts;
    DROP TABLE stress_personal_cases; DROP TABLE stress_configs; DROP TABLE stress_counterexamples; DROP TABLE stress_counterexample_receipts; PRAGMA user_version = 11;`);
  const events: string[] = [];
  const targetOptions: BackupServiceOptions = { dataDirectory: target, appVersion: '1.0.0', snapshotDatabase: path => live.backupTo(path),
    inspectSnapshot: PracticeStore.inspectBackupSnapshot, getReminderSettings: () => ({ ...DEFAULT_REMINDER_SETTINGS }), lifecycle: {
      hasActiveInterview: () => false, enterMaintenance: async () => { events.push('enter'); }, closeDatabase: () => live.close(),
      openDatabase: () => { live = new PracticeStore(targetPath); live.integrityCheck(); }, clearCredentials: async () => {}, leaveMaintenance: () => {},
    } };
  const service = new BackupService(targetOptions);
  const legacyService = new BackupService({ ...targetOptions, dataDirectory: legacy, appVersion: '0.98.0', snapshotDatabase: path => sqliteBackup(old, path) });
  live.saveDraft({ problemId: 'latest', language: 'python', code: 'kept until atomic swap' });
  const original = await legacyService.create();
  assert.equal(original.manifest.formatVersion, 2);
  assert.equal(original.manifest.databaseVersion, 11);
  const invalidHash = await transformed({ root }, original.path, entries => { entries.find(entry => entry.name === 'database.sqlite')!.bytes[100] ^= 1; });
  const invalidReference = await transformed({ root }, original.path, entries => { entries.splice(entries.findIndex(entry => entry.name.startsWith('attachments/')), 1); }, true);
  const foreign = await transformed({ root }, original.path, entries => { entries.find(entry => entry.name === 'database.sqlite')!.bytes.writeUInt32BE(APPLICATION_ID + 1, 68); }, true);
  old.exec('CREATE TABLE stress_counterexamples (legacy_data TEXT)');
  const migrationFailure = await legacyService.create();
  assert.equal((await service.inspect(migrationFailure.path)).manifest.databaseVersion, 11);
  await assert.rejects(service.restore(invalidHash), /校验失败/);
  await assert.rejects(service.restore(invalidReference), /ENOENT/);
  await assert.rejects(service.restore(foreign), /Unsupported backup schema version/);
  await assert.rejects(service.restore(migrationFailure.path), /already exists/);
  assert.deepEqual(events, []);
  assert.equal(live.getDraft('latest', 'python')?.code, 'kept until atomic swap');
  const originalHash = contentHash(await readFile(original.path));
  const preview = await service.inspect(original.path);
  const restored = await service.restore(original.path, preview.manifest);
  assert.equal(restored.manifest.databaseVersion, 11);
  assert.equal(restored.preRestoreBackup.manifest.databaseVersion, SCHEMA_VERSION);
  assert.equal(contentHash(await readFile(original.path)), originalHash);
  assert.equal(live.getDraft(oldProblem.id, 'python')?.code, 'old draft');
  assert.equal(live.listNoteVersions(note.id)[0]?.markdown, 'Old content');
  assert.equal(contentHash(await readFile(join(target, 'attachments', attachment.hash))), attachment.hash);
  assert.deepEqual(live.getStressState(oldProblem.id, 'acm'), { config: null, counterexample: null });

  const key = { problemId: oldProblem.id, answerFormat: 'acm' } as const;
  const config = { ...defaultStressConfig(), oracleCode: 'print(-1)' };
  const counterexample: StressCounterexample = { runId: randomUUID(), round: 1, values: [-2, -1], kind: 'different',
    snapshot: { ...key, problemVersion: oldProblem.version, candidateLanguage: 'python', candidateCode: 'print(0)', config, acmCompare: 'exact' },
    oracle: { status: 'completed', actual: '-1\n', stdout: '-1\n', stderr: '' }, candidate: { status: 'completed', actual: '0\n', stdout: '0\n', stderr: '' } };
  live.saveStressConfig({ ...key, expectedRevision: 0, config });
  live.saveStressCounterexample(counterexample);
  const upgradedBackup = await service.create();
  assert.equal(upgradedBackup.manifest.databaseVersion, SCHEMA_VERSION);
  live.saveStressConfig({ ...key, expectedRevision: 1, config: { ...config, oracleCode: 'print(1)' } });
  await service.restore(upgradedBackup.path, upgradedBackup.manifest);
  assert.deepEqual(live.getStressState(oldProblem.id, 'acm'), { config: { revision: 1, config }, counterexample });
});

function screenshot(color: number): Buffer {
  const chunk = (name: string, bytes: Buffer) => {
    const frame = Buffer.alloc(12 + bytes.length);
    frame.writeUInt32BE(bytes.length); frame.write(name, 4, 4, 'ascii'); bytes.copy(frame, 8);
    frame.writeUInt32BE(crc32(frame.subarray(4, -4)), frame.length - 4);
    return frame;
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, color, 5, 10, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

test('a real cross-directory restore preserves ordered screenshots, old versions, autosaved draft images and stress history', async t => {
  const { PracticeStore } = await import('../../src/storage/practice-store');
  const root = await mkdtemp(join(tmpdir(), 'p3-intake-restore-'));
  const open = (name: string) => {
    const directory = join(root, name), path = join(directory, 'practice.sqlite');
    let store = new PracticeStore(path), maintenance = false;
    const assets = new ProblemAssetService(directory, bytes => bytes);
    const service = new BackupService({ dataDirectory: directory, appVersion: '0.98.0', snapshotDatabase: file => store.backupTo(file),
      inspectSnapshot: PracticeStore.inspectBackupSnapshot, getReminderSettings: () => ({ ...DEFAULT_REMINDER_SETTINGS }), lifecycle: {
        hasActiveInterview: () => false, enterMaintenance: async () => { maintenance = true; }, closeDatabase: () => store.close(),
        openDatabase: () => { store = new PracticeStore(path); store.integrityCheck(); }, clearCredentials: async () => {}, leaveMaintenance: () => { maintenance = false; },
      } });
    return { directory, assets, service, store: () => store, maintenance: () => maintenance, reopen: () => { store = new PracticeStore(path); } };
  };
  const source = open('source'), target = open('target');
  t.after(async () => { source.store().close(); target.store().close(); await rm(root, { recursive: true, force: true }); });
  async function confirm(draft: IntakeDraft) {
    const preview = previewIntake(draft.fields, draft.problemId);
    assert.equal(preview.canConfirm, true, preview.issues.join(' '));
    await source.assets.publish(draft.id, draft.problemId, draft.fields.images);
    return source.store().confirmIntake(draft.id, draft.revision, preview.content);
  }
  let draft = source.store().beginIntake();
  const first = await source.assets.stage(draft.id, screenshot(1)), second = await source.assets.stage(draft.id, screenshot(2));
  draft = source.store().saveIntake({ ...draft, fields: { ...draft.fields, title: '带图面经', markdown: '输入整数，返回相反数。',
    images: [second, first], list: { kind: 'new', title: '面经图形题单' }, samples: [{ hasInput: true, input: '4', hasExpected: true, expected: '-4' }] } });
  const original = await confirm(draft), problemId = original.id;
  const config = { ...defaultStressConfig(), oracleCode: 'print(-int(input()))' };
  source.store().saveStressConfig({ problemId, answerFormat: 'acm', expectedRevision: 0, config });
  const counterexample: StressCounterexample = { runId: randomUUID(), kind: 'different', round: 1, values: [4],
    input: { stdin: '4\n' }, snapshot: { problemId, answerFormat: 'acm', problemVersion: original.version,
      candidateLanguage: 'python', candidateCode: 'print(int(input()))', acmCompare: 'exact', config },
    oracle: { status: 'completed', stdout: '-4\n', stderr: '', actual: '-4\n' }, candidate: { status: 'completed', stdout: '4\n', stderr: '', actual: '4\n' } };
  source.store().saveStressCounterexample(counterexample);
  draft = source.store().beginIntake(problemId);
  const third = await source.assets.stage(draft.id, screenshot(3));
  draft = source.store().saveIntake({ ...draft, fields: { ...draft.fields, images: [third, first], markdown: '修订后的题面。' } });
  const revised = await confirm(draft);
  draft = source.store().beginIntake(problemId);
  const pending = await source.assets.stage(draft.id, screenshot(4));
  draft = source.store().saveIntake({ ...draft, fields: { ...draft.fields, images: [first, pending] } });
  await source.assets.stage(randomUUID(), screenshot(5));

  const backup = await source.service.create();
  const expectedAssets = [problemAssetPath(problemId, first.hash), problemAssetPath(problemId, second.hash),
    problemAssetPath(problemId, third.hash), draftAssetPath(draft.id, pending.hash)].sort();
  assert.deepEqual(backup.manifest.files.map(file => file.path).filter(path => path.startsWith('assets/')), expectedAssets);
  const targetDraft = target.store().beginIntake();
  const targetImage = await target.assets.stage(targetDraft.id, screenshot(6));
  target.store().saveIntake({ ...targetDraft, fields: { ...targetDraft.fields, title: '本机保留', images: [targetImage] } });
  const assertOriginal = async () => {
    assert.equal(target.store().getIntakeDraft(targetDraft.id)?.fields.title, '本机保留');
    assert.equal(contentHash(await target.assets.readDraft(targetDraft.id, targetImage.hash)), targetImage.hash);
    assert.equal(target.maintenance(), false);
  };
  const removed = await transformed({ root }, backup.path, entries => { entries.splice(entries.findIndex(entry => entry.name === expectedAssets[0]), 1); }, true);
  const damaged = await transformed({ root }, backup.path, entries => { entries.find(entry => entry.name === expectedAssets[0])!.bytes[30] ^= 1; });
  await assert.rejects(target.service.restore(removed), /ENOENT/); await assertOriginal();
  await assert.rejects(target.service.restore(damaged), /备份文件校验失败/); await assertOriginal();

  const originalOpen = fs.open;
  const mock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args);
    if (String(args[0]).includes('.restore-journal.json.') && String(args[0]).endsWith('.partial')) {
      t.mock.method(handle, 'writeFile', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(target.service.restore(backup.path), { code: 'ENOSPC' }); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  await assertOriginal();
  assert.ok(!(await readdir(target.directory)).some(name => name.startsWith('.restore-')));

  target.store().close();
  const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { join } from 'node:path';
    import { PracticeStore } from ${moduleUrl('../../src/storage/practice-store.ts')};
    import { BackupService } from ${moduleUrl('../../src/desktop/backup-service.ts')};
    import { DEFAULT_REMINDER_SETTINGS } from ${moduleUrl('../../src/shared/maintenance.ts')};
    const [dir, archive] = process.argv.slice(1), store = new PracticeStore(join(dir, 'practice.sqlite'));
    const service = new BackupService({dataDirectory:dir,appVersion:'0.98.0',snapshotDatabase:f=>store.backupTo(f),
      inspectSnapshot:PracticeStore.inspectBackupSnapshot,getReminderSettings:()=>({...DEFAULT_REMINDER_SETTINGS}),lifecycle:{
        hasActiveInterview:()=>false,enterMaintenance:async()=>{},closeDatabase:()=>store.close(),
        openDatabase:()=>process.kill(process.pid,'SIGKILL'),clearCredentials:async()=>{},leaveMaintenance:()=>{}}});
    await service.restore(archive);`, target.directory, backup.path], { encoding: 'utf8', timeout: 15_000 });
  assert.ifError(child.error);
  if (process.platform === 'win32') assert.ok(Number.isInteger(child.status) && child.status !== 0, child.stderr);
  else assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(contentHash(await target.assets.readProblem(problemId, first.hash)), first.hash, 'the new asset tree was already in place');
  assert.deepEqual(await recoverInterruptedRestore(target.directory), { recovered: true, outcome: 'rolled-back' });
  target.reopen();
  await assertOriginal();

  await target.service.restore(backup.path, backup.manifest);
  assert.deepEqual(target.store().getProblem(problemId, original.version)?.content.intake?.images, [second, first]);
  assert.deepEqual(target.store().getProblem(problemId, revised.version)?.content.intake?.images, [third, first]);
  assert.deepEqual(target.store().getIntakeDraft(draft.id)?.fields.images, [first, pending]);
  assert.ok(target.store().listLists().some(list => list.items.some(item => item.problemId === problemId)));
  assert.deepEqual(target.store().getStressState(problemId, 'acm'), { config: { revision: 1, config }, counterexample });
  for (const file of backup.manifest.files.filter(file => file.path.startsWith('assets/'))) {
    assert.equal(contentHash(await readFile(join(target.directory, file.path))), file.sha256);
  }
});

test('non-secret AI provider preferences restore atomically while key fields and credential-bearing URLs are refused', async t => {
  const f = await fixture(t);
  const provider = { id: 'test-provider', baseUrl: 'https://example.com/v1', model: 'model-a', temperature: 0.2, maxOutputTokens: 2048, timeoutMs: 60000, jsonMode: false, includeUsage: true };
  f.options.getAiProvider = () => provider; await writeFile(join(f.root, 'ai-provider.json'), JSON.stringify(provider));
  const backup = await f.service.create(); await writeFile(join(f.root, 'ai-provider.json'), JSON.stringify({ ...provider, model: 'model-b' }));
  await f.service.restore(backup.path, backup.manifest); assert.deepEqual(JSON.parse((await readFile(join(f.root, 'ai-provider.json'))).toString()), provider);
  for (const invalid of [{ ...provider, apiKey: 'must-never-restore' }, { ...provider, baseUrl: 'https://user:password@example.com/v1' }, { ...provider, baseUrl: 'https://example.com/v1?api_key=secret' }]) {
    const file = await transformed(f, backup.path, entries => { const settings = entries.find(entry => entry.name === 'settings.json')!; const value = JSON.parse(settings.bytes.toString()); value.aiProvider = invalid; settings.bytes = Buffer.from(JSON.stringify(value)); }, true);
    await assert.rejects(f.service.restore(file), /AI 配置无效/);
  }
  const oldFile = JSON.stringify({ ...provider, model: 'keep-on-failure' }); await writeFile(join(f.root, 'ai-provider.json'), oldFile); f.failOpen();
  await assert.rejects(f.service.restore(backup.path), /reopen failed/); assert.equal((await readFile(join(f.root, 'ai-provider.json'))).toString(), oldFile);
});

test('an intentionally zero daily review budget remains a valid portable setting', async t => {
  const f = await fixture(t); f.db().prepare("UPDATE settings SET value=? WHERE key='learning'").run(JSON.stringify({ ...learning, dailyReviewBudget: 0 }));
  const backup = await f.service.create(); await f.service.restore(backup.path, backup.manifest);
  assert.equal(JSON.parse(String(f.db().prepare("SELECT value FROM settings WHERE key='learning'").get()!.value)).dailyReviewBudget, 0);
});

test('backup creation and restore reject non-boolean AI opt-in values before maintenance', async t => {
  const f = await fixture(t), backup = await f.service.create();
  const settings = JSON.parse(unpack(await readFile(backup.path)).find(entry => entry.name === 'settings.json')!.bytes.toString());
  assert.equal(settings.learning.aiAutoAnalyzeOfficial, false, 'legacy JSON defaults to a disabled opt-in');
  for (const invalid of ['true', 1, null, [], {}]) {
    const file = await transformed(f, backup.path, entries => {
      const entry = entries.find(value => value.name === 'settings.json')!, value = JSON.parse(entry.bytes.toString());
      value.learning.aiAutoAnalyzeOfficial = invalid; entry.bytes = Buffer.from(JSON.stringify(value));
    }, true);
    await assert.rejects(f.service.restore(file), /备份学习设置无效/);
    f.db().prepare("UPDATE settings SET value=? WHERE key='learning'").run(JSON.stringify({ ...learning, aiAutoAnalyzeOfficial: invalid }));
    await assert.rejects(f.service.create(), /备份学习设置无效/);
  }
  assert.deepEqual(f.events, []); assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'original');
});
test('a backup whose packaged database is damaged is a damaged backup, never damage of the live database', async t => {
  const f = await fixture(t); const backup = await f.service.create();
  const file = await transformed(f, backup.path, entries => { entries.find(entry => entry.name === 'database.sqlite')!.bytes = Buffer.alloc(8192, 0x41); }, true);
  const error = await f.service.inspect(file).then(() => null, (reason: unknown) => reason);
  assert.ok(error instanceof Error); assert.match(error.message, /备份中的数据库未通过完整性检查/);
  assert.equal(isDatabaseCorruption(error), false, 'reporting it must not schedule an integrity check of the live database');
  assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'original');
});
test('backups of earlier versions are refused with a clear message, before anything is extracted or changed', async t => {
  const f = await fixture(t); const backup = await f.service.create();
  const file = await transformed(f, backup.path, entries => { const manifest = JSON.parse(entries[0].bytes.toString()); manifest.formatVersion = 1; entries[0].bytes = Buffer.from(JSON.stringify(manifest)); });
  await assert.rejects(f.service.inspect(file), /旧版本题炼的备份，当前版本不能恢复/);
  await assert.rejects(f.service.restore(file), /旧版本题炼的备份/); assert.deepEqual(f.events, []);
  assert.equal(f.db().prepare('SELECT value FROM items').get()!.value, 'original');
});
