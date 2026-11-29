import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PracticeStore, TERMINAL_STATUSES } from '../../src/storage/practice-store.ts';
import { APPLICATION_ID, SCHEMA, SCHEMA_V11, SCHEMA_VERSION } from '../../src/storage/schema.ts';
import { defaultLearningSettings } from '../../src/learning/repository.ts';

function directory(t: TestContext) { const root = mkdtempSync(join(tmpdir(), 'tilian-lineage-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; }
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const header = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return { applicationId: Number(db.prepare('PRAGMA application_id').get()!.application_id), version: Number(db.prepare('PRAGMA user_version').get()!.user_version) }; }
  finally { db.close(); }
};

test('a new database is created in one step with this lineage\'s marker and reopens as is', t => {
  const root = directory(t), file = join(root, 'practice.sqlite');
  const store = new PracticeStore(file); store.saveDraft({ problemId: 'p', language: 'python', code: 'kept' }); store.close();
  assert.deepEqual(header(file), { applicationId: APPLICATION_ID, version: SCHEMA_VERSION });
  const beforeReopen = digest(file);
  const reopened = new PracticeStore(file);
  try { assert.equal(reopened.getDraft('p', 'python')?.code, 'kept'); reopened.integrityCheck(); } finally { reopened.close(); }
  assert.equal(digest(file), beforeReopen, 'opening a writable database does not change its persisted contents');
});

test('databases of earlier versions and foreign SQLite files are refused without changing a byte', t => {
  const root = directory(t);
  const cases = {
    // What a v0.91 database looks like: schema version 10, no lineage marker.
    'earlier-version.sqlite': 'PRAGMA user_version = 10; CREATE TABLE problems (id TEXT PRIMARY KEY NOT NULL) STRICT;',
    'earlier-wal.sqlite': 'PRAGMA journal_mode = WAL; PRAGMA user_version = 3; CREATE TABLE drafts (code TEXT);',
    'foreign.sqlite': 'CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES (\'someone else\');',
    'other-lineage.sqlite': `PRAGMA application_id = ${APPLICATION_ID + 1}; PRAGMA user_version = ${SCHEMA_VERSION}; CREATE TABLE x (y TEXT);`,
  };
  for (const [name, sql] of Object.entries(cases)) {
    const file = join(root, name), db = new DatabaseSync(file); db.exec(sql); db.close();
    const before = digest(file), siblings = readdirSync(root).sort();
    assert.throws(() => new PracticeStore(file), /Unsupported schema version/, name);
    assert.equal(digest(file), before, `${name}: the file is never written`);
    assert.deepEqual(readdirSync(root).sort(), siblings, `${name}: no sidecar or backup files are left behind`);
  }
  assert.ok(!existsSync(join(root, 'practice.sqlite')));
});

test('backup snapshots must carry this lineage', t => {
  const root = directory(t), old = join(root, 'old.sqlite'), db = new DatabaseSync(old);
  db.exec('PRAGMA user_version = 10; CREATE TABLE problem_versions (snapshot_json TEXT);'); db.close();
  assert.throws(() => PracticeStore.inspectBackupSnapshot(old), /Unsupported backup schema version/);
});

function createSchema11(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${SCHEMA_V11}
    PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 11;
    BEGIN;
    INSERT INTO problem_review_meta(id, revision) VALUES (1, 7);
    INSERT INTO problems VALUES ('existing');
    INSERT INTO problem_versions VALUES ('existing', 'old-version', '{}');
    INSERT INTO library_problem_heads VALUES ('existing', 'old-version', 'old', 'old');
    INSERT INTO study_lists VALUES ('list', 'Original list', 'local', null, 1, 'old', 'old');
    INSERT INTO list_items VALUES ('list', 'item', 'existing', null, 0);
    INSERT INTO attempts(id,problem_id,language,problem_version,mode,started_at) VALUES ('attempt','existing','python','old-version','practice','old');
    INSERT INTO runs VALUES ('run','attempt','kept code','old-hash','suite','{}','native-samples','old-adapter','old-runtime','passed','{}','old','old');
    INSERT INTO problem_review_plans(id,problem_id,algorithm_version,parameters_json,created_at,updated_at)
      VALUES ('review','existing','original','{}','old','old');
    INSERT INTO notes VALUES ('note','topic','original',1,null,'old','old');
    INSERT INTO note_versions VALUES ('note',1,'Original note','Old markdown','[]','user','draft',null,'old');
    INSERT INTO attachments VALUES ('${'a'.repeat(64)}','evidence.md','text/markdown',17,'old');
    INSERT INTO note_attachment_refs VALUES ('note',1,'${'a'.repeat(64)}');
    COMMIT;`);
  db.prepare('INSERT INTO learning_settings VALUES (1, ?)').run(JSON.stringify(defaultLearningSettings()));
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return db;
}

function existingData(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return ['library_problem_heads', 'study_lists', 'list_items', 'attempts', 'drafts', 'runs', 'problem_review_meta', 'problem_review_plans',
      'notes', 'note_versions', 'attachments', 'note_attachment_refs'].map(table => db.prepare(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all());
  } finally { db.close(); }
}

test('schema 11 upgrade snapshots uncheckpointed WAL rows before preserving every old record and rowid', async t => {
  const root = directory(t), file = join(root, 'practice.sqlite'), old = createSchema11(file);
  try {
    const mainDigest = digest(file);
    old.exec("INSERT INTO drafts VALUES ('existing','python','practice','uncheckpointed draft','draft-hash',3,'latest','function','native-v1','null')");
    assert.equal(digest(file), mainDigest);
    assert.ok(statSync(`${file}-wal`).size > 0);
    const before = existingData(file);
    await PracticeStore.prepareDatabaseUpgrade(file);
    const [backupDirectory] = readdirSync(root).filter(name => name.startsWith(`before-schema-${SCHEMA_VERSION}-`));
    assert.ok(backupDirectory);
    const backup = join(root, backupDirectory, 'practice.sqlite');
    assert.deepEqual(header(backup), { applicationId: APPLICATION_ID, version: 11 });
    assert.deepEqual(existingData(backup), before);
    assert.deepEqual(existingData(file), before);
    const upgraded = new PracticeStore(file);
    try {
      upgraded.integrityCheck();
      assert.equal(upgraded.getDraft('existing', 'python')?.code, 'uncheckpointed draft');
      assert.deepEqual(upgraded.getStressState('existing', 'function'), { config: null, counterexample: null });
    } finally { upgraded.close(); }
    await PracticeStore.prepareDatabaseUpgrade(file);
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('before-schema-')), [backupDirectory]);
  } finally { old.close(); }
});

test('a schema 11 DDL failure rolls back the added tables and leaves the original and its snapshot readable', async t => {
  const root = directory(t), file = join(root, 'practice.sqlite'), old = createSchema11(file);
  try {
    old.exec('CREATE TABLE stress_counterexamples (legacy_data TEXT); INSERT INTO stress_counterexamples VALUES (\'kept\');');
    const before = existingData(file);
    await assert.rejects(PracticeStore.prepareDatabaseUpgrade(file), /already exists/);
    assert.deepEqual(header(file), { applicationId: APPLICATION_ID, version: 11 });
    assert.deepEqual(old.prepare("SELECT name FROM sqlite_schema WHERE name IN ('stress_configs', 'stress_counterexample_receipts')").all(), []);
    assert.equal(old.prepare('SELECT legacy_data FROM stress_counterexamples').get()?.legacy_data, 'kept');
    assert.deepEqual(existingData(file), before);
    const backup = readdirSync(root).find(name => name.startsWith('before-schema-'));
    assert.ok(backup);
    assert.deepEqual(existingData(join(root, backup, 'practice.sqlite')), before);
  } finally { old.close(); }
});

test('the schema accepts exactly the run statuses the code knows', () => {
  const check = /status TEXT NOT NULL CHECK\(status IN \(([^)]*)\)\),\n  result_json/.exec(SCHEMA);
  assert.ok(check, 'runs.status CHECK found');
  assert.deepEqual(check[1].split(',').map(value => value.trim().replace(/^'|'$/g, '')).sort(), ['queued', ...TERMINAL_STATUSES].sort());
});
