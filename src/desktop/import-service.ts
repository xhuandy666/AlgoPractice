import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { previewImport, type ImportInput, type ImportPreview, type ImportPreviewItem, LeetCodeCnSourceAdapter, SourceError, parseSource } from '../source/index';
import { PracticeStore } from '../storage/practice-store';
import type { ImportJob, ListSnapshotInput, ProblemContent } from '../shared/library';
import type { Hot100ImportResult, PreparedImport, PreparedProblemRefresh } from '../shared/bridge';
import { HOT100 } from '../shared/builtin-lists';
import { cacheProblemMedia } from './media-cache';
import { LANGUAGES } from '../shared/languages';
import { demoProblems } from '../shared/demo-problems';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const HOT100_REQUEST_KEY = `builtin:${HOT100.id}:v1`;
const hasPreparedContent = (content: ProblemContent) => Boolean(content.description.trim() || content.cases.length || Object.values(content.starter).some(text => text?.trim()) || content.adapter);
/** The site's Retry-After is shown to the user; resuming stays manual. */
function waitText(ms: number): string {
  return ms < 60000 ? `${Math.max(1, Math.ceil(ms / 1000))} 秒` : ms < 7200000 ? `${Math.ceil(ms / 60000)} 分钟` : `${Math.ceil(ms / 3600000)} 小时`;
}
const asError = (error: unknown) => {
  if (!(error instanceof SourceError)) return { code: 'IMPORT_ERROR', message: error instanceof Error ? error.message : String(error), retryable: true };
  const wait = error.code === 'RATE_LIMITED' ? error.details.retryAfterMs : null;
  return { code: error.code, message: typeof wait === 'number' && wait > 0 ? `${error.message}建议约 ${waitText(wait)}后再继续。` : error.message, retryable: error.retryable };
};
/** One oddly shaped problem must not stop a list, but a run of first-time structure failures means the site changed. */
const SCHEMA_PAUSE_STREAK = 3;
function placeholder(item: ImportPreviewItem): ProblemContent {
  return { id: item.problemId, title: item.title, difficulty: item.difficulty, tags: item.tags,
    ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}), description: '', descriptionFormat: 'plain', constraints: [],
    mode: 'function', cases: [], starter: {}, source: item.sourceUrl ? 'leetcode-cn' : 'file', supportReason: '题面尚未获取，可从导入任务继续准备。' };
}
type StoredInput = { preview: ImportPreview; membershipId: string | null; previewId: string };

export class ImportService {
  #previews = new Map<string, PreparedImport>();
  #problemPreviews = new Map<string, PreparedProblemRefresh>();
  #active: { id: string; controller: AbortController; promise: Promise<void> } | null = null;
  #fetches = new Set<AbortController>();
  #hot100: Promise<Hot100ImportResult> | null = null;
  #stopGeneration = 0;
  constructor(private store: PracticeStore, private adapter: LeetCodeCnSourceAdapter, private mediaDirectory: string,
    private changed: () => void, private log: (event: string, fields?: Record<string, string | number | boolean | null>) => void,
    private requestDelayMs = 600) {}

  importHot100(beforeCommit: () => void = () => {}): Promise<Hot100ImportResult> {
    if (this.#hot100) return this.#hot100;
    const generation = this.#stopGeneration;
    const task = (async () => {
      beforeCommit();
      const existing = this.existingHot100();
      if (existing) return existing;
      if (this.#active) throw new Error('已有导入任务正在运行，请等待或暂停后再导入 Hot100。');
      const prepared = await this.prepare({ kind: 'url', text: HOT100.url });
      try {
        if (generation !== this.#stopGeneration) throw new Error('Hot100 导入准备已取消，请重新点击导入。');
        beforeCommit();
        // A normal import may have created the same list while the request was in flight.
        const current = this.existingHot100();
        if (current) return current;
        const { preview, membership } = prepared;
        if (!preview.complete || preview.errors.length || preview.duplicates.length || preview.items.length !== HOT100.expectedCount ||
          new Set(preview.items.map(item => item.problemId)).size !== HOT100.expectedCount || membership?.listId !== HOT100.id) {
          throw new Error(preview.errors[0]?.message || '官方 Hot100 未返回完整的 100 个唯一成员，本次未导入；请重试或通过普通导入检查来源。');
        }
        return { listId: HOT100.id, job: this.start(prepared.id, HOT100_REQUEST_KEY) };
      } finally { this.#previews.delete(prepared.id); }
    })().finally(() => { if (this.#hot100 === task) this.#hot100 = null; });
    this.#hot100 = task;
    return task;
  }
  private existingHot100(): Hot100ImportResult | null {
    const jobs = this.store.listImportJobs();
    const owned = jobs.find(job => job.requestKey === HOT100_REQUEST_KEY);
    if (owned && (owned.source !== 'leetcode-cn' || owned.sourceUrl !== HOT100.url)) throw new Error('Hot100 导入记录身份冲突，请先检查现有任务。');
    const list = this.store.getList(HOT100.id);
    if (!list && !owned) return null;
    // Existing membership is user-owned. Refreshing it requires the ordinary diff preview.
    return { listId: HOT100.id, job: jobs.find(job => job.source === 'leetcode-cn' && job.sourceUrl === HOT100.url) ?? owned ?? null };
  }

  async prepare(input: ImportInput): Promise<PreparedImport> {
    if (!input || typeof input !== 'object' || !['url', 'links', 'csv', 'json'].includes(input.kind) || typeof input.text !== 'string' || Buffer.byteLength(input.text) > 5 * 1024 * 1024) throw new Error('导入内容格式无效或超过 5 MiB。');
    const controller = new AbortController(); this.#fetches.add(controller);
    try {
      const preview = await previewImport(input, { adapter: this.adapter, signal: controller.signal });
      const list = this.toList(preview, input.name);
      const membership = list ? this.store.previewListRefresh(list) : null;
      const prepared = { id: randomUUID(), preview, membership };
      if (this.#previews.size >= 12) this.#previews.delete(this.#previews.keys().next().value!);
      this.#previews.set(prepared.id, prepared); return prepared;
    } finally { this.#fetches.delete(controller); }
  }
  private toList(preview: ImportPreview, name?: string): ListSnapshotInput | null {
    if (preview.items.length <= 1 && preview.source !== 'file' && (!preview.sourceUrl || parseSource(preview.sourceUrl).kind === 'problem')) return null;
    const identity = preview.sourceUrl ? parseSource(preview.sourceUrl).sourceKey : `file-list:${hash(name || JSON.stringify(preview.items.map(item => item.key)))}`;
    return { id: identity, title: preview.listTitle, source: preview.source === 'leetcode-cn' || preview.source === 'links' ? 'leetcode-cn' : 'file',
      ...(preview.sourceUrl ? { sourceUrl: preview.sourceUrl } : {}),
      chapters: preview.chapters.map(chapter => ({ id: chapter.id, title: chapter.title, position: chapter.order })),
      items: preview.items.map(item => ({ key: item.key, problemId: item.problemId, chapterId: item.chapterId, position: item.order })),
      membershipComplete: preview.complete,
    };
  }
  start(previewId: string, requestId: string): ImportJob {
    const existing = this.store.listImportJobs().find(job => job.requestKey === requestId);
    if (existing) {
      if ((JSON.parse(existing.input) as StoredInput).previewId !== previewId) throw new Error('导入请求标识与已有预览不一致。');
      return existing;
    }
    if (this.#active) throw new Error('已有导入任务正在运行，请等待或暂停。');
    const prepared = this.#previews.get(previewId); if (!prepared) throw new Error('预览已失效，请重新读取。');
    if (!prepared.preview.items.length && !prepared.membership) throw new Error('没有可导入的条目。');
    if (!prepared.preview.complete || (prepared.membership && !prepared.membership.canApply)) throw new Error(prepared.membership?.reason || '预览存在不完整或无效条目，请先修正后重新读取。');
    const { preview, membership } = prepared;
    if (membership && (this.store.getList(membership.listId)?.revision ?? 0) !== membership.baseRevision) throw new Error('题单已变化，请重新读取预览后导入。');
    const job = this.store.createImportJob({ requestKey: requestId, title: preview.listTitle, input: JSON.stringify({ preview, membershipId: membership?.id ?? null, previewId } satisfies StoredInput),
      source: preview.source === 'file' ? 'file' : 'leetcode-cn', ...(preview.sourceUrl ? { sourceUrl: preview.sourceUrl } : {}), ...(membership ? { list: membership.candidate } : {}),
      items: preview.items.map(item => ({ key: item.key, problemId: item.problemId, title: item.title, sourceUrl: item.sourceUrl, chapterId: item.chapterId, position: item.order })) });
    for (const item of preview.items) { const previous = this.store.getProblem(item.problemId); if (!previous || !hasPreparedContent(previous.content)) this.store.upsertProblem(placeholder(item)); }
    if (membership) this.store.applyListRefresh(membership.id);
    if (job.status === 'completed') return job;
    return this.resume(job.id, job.status === 'completed_with_errors');
  }
  resume(id: string, retryFailed = false): ImportJob {
    if (this.#active) { if (this.#active.id === id) return this.job(id); throw new Error('已有导入任务正在运行。'); }
    const job = this.job(id);
    const input = JSON.parse(job.input) as StoredInput;
    if (!input.preview || !Array.isArray(input.preview.items)) throw new Error('导入快照损坏，未继续执行。');
    const completedKeys = new Set(job.items.filter(item => ['imported', 'reused', 'link_only', 'skipped'].includes(item.status)).map(item => item.key));
    for (const item of input.preview.items) {
      if (completedKeys.has(item.key)) continue;
      const previous = this.store.getProblem(item.problemId);
      if (!previous || !hasPreparedContent(previous.content)) this.store.upsertProblem(placeholder(item));
    }
    if (input.membershipId) this.store.applyListRefresh(input.membershipId);
    if (job.status === 'completed') return job;
    this.store.updateImportJob(id, { status: 'running', retryFailed, error: null });
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => this.process(id, input.preview, controller.signal)).finally(() => { this.#active = null; this.changed(); });
    this.#active = { id, controller, promise }; this.changed(); return this.job(id);
  }
  job(id: string): ImportJob { const job = this.store.getImportJob(id); if (!job) throw new Error('导入任务不存在。'); return job; }
  async pause(id: string) { if (this.#active?.id === id) { const active = this.#active; active.controller.abort(); await active.promise; } }
  async stop() { this.#stopGeneration++; for (const controller of this.#fetches) controller.abort(); if (this.#active) await this.pause(this.#active.id); }

  private async process(id: string, preview: ImportPreview, signal: AbortSignal) {
    let current: ImportPreviewItem | null = null, schemaStreak = 0;
    try {
      for (const item of preview.items) {
        signal.throwIfAborted();
        const saved = this.job(id).items.find(row => row.key === item.key)!;
        if (saved.status !== 'pending') continue;
        // Retried items that failed before do not count, so a resume cannot wedge on the same odd problems.
        const firstTry = saved.attempts === 0;
        current = item; this.store.updateImportItem(id, item.key, { status: 'running' }); this.changed();
        try {
          const existing = this.store.getProblem(item.problemId);
          if (!item.content && existing?.content.description.trim()) {
            this.store.updateImportItem(id, item.key, { status: 'reused', content: existing.content }); current = null; this.changed(); continue;
          }
          let content: ProblemContent;
          if (item.content) content = item.content;
          else if (item.sourceUrl) { await delay(this.requestDelayMs, undefined, { signal }); content = (await this.adapter.fetchProblemContent(item.sourceUrl, { signal })).content; schemaStreak = 0; }
          else content = placeholder(item);
          signal.throwIfAborted(); content = await cacheProblemMedia(content, this.mediaDirectory, signal); signal.throwIfAborted();
          const completion = this.store.updateImportItem(id, item.key, { status: content.description.trim() || (item.content && hasPreparedContent(content)) ? 'imported' : 'link_only', content });
          if (existing?.version === completion.version && content.description.trim()) this.store.updateImportItem(id, item.key, { status: 'reused' });
        } catch (error) {
          if (signal.aborted) throw error;
          const failure = asError(error); const restricted = ['AUTH_REQUIRED', 'ACCESS_DENIED', 'ACCESS_CHALLENGE', 'NOT_FOUND_OR_RESTRICTED'].includes(failure.code);
          this.store.updateImportItem(id, item.key, { status: restricted ? 'restricted' : 'failed', error: failure });
          this.log('import.item.failed', { category: failure.code });
          if (['AUTH_REQUIRED', 'ACCESS_DENIED', 'ACCESS_CHALLENGE', 'RATE_LIMITED', 'NETWORK_ERROR', 'TIMEOUT'].includes(failure.code)) { this.store.updateImportJob(id, { status: 'paused', error: failure }); return; }
          if (failure.code === 'SCHEMA_CHANGED' && firstTry && ++schemaStreak >= SCHEMA_PAUSE_STREAK) {
            this.store.updateImportJob(id, { status: 'paused', error: { code: 'SCHEMA_CHANGED', retryable: true,
              message: `连续 ${SCHEMA_PAUSE_STREAK} 道题的题面结构无法识别，力扣页面可能已经改版。导入已暂停，已导入的内容会保留；可稍后继续，或等待应用更新。` } });
            return;
          }
        }
        current = null; this.changed();
      }
      const job = this.job(id); this.store.updateImportJob(id, { status: job.counts.failed + job.counts.restricted > 0 ? 'completed_with_errors' : 'completed' });
      this.log('import.finished', { total: job.total, imported: job.counts.imported, reused: job.counts.reused, failed: job.counts.failed });
    } catch (error) {
      if (current && this.job(id).items.find(row => row.key === current!.key)?.status === 'running') this.store.updateImportItem(id, current.key, { status: 'pending' });
      this.store.updateImportJob(id, { status: 'paused', error: signal.aborted ? null : asError(error) });
    }
  }
  async prepareProblem(id: string): Promise<PreparedProblemRefresh> {
    const before = this.store.getProblem(id); if (!before) throw new Error('题目尚未导入。');
    if (before.content.source === 'custom_interview') throw new Error('请使用「编辑题面 / 样例」修订本地面经题。');
    const builtin = before.content.source === 'local' ? demoProblems.find(problem => problem.id === id) : undefined;
    if (!before.content.sourceUrl && !builtin) throw new Error('此题没有可刷新的线上来源。');
    const controller = new AbortController(); this.#fetches.add(controller);
    try {
      let after: ProblemContent;
      if (builtin) {
        const starter = { ...before.content.starter };
        for (const language of LANGUAGES) if (!starter[language]?.trim()) starter[language] = builtin.starter[language];
        after = { ...before.content, starter };
      } else {
        const fetched = await this.adapter.fetchProblemContent(before.content.sourceUrl!, { signal: controller.signal });
        after = fetched.content;
        const lostTemplate = LANGUAGES.some(language => before.content.starter[language]?.trim() && !after.starter[language]?.trim());
        const sameSpec = before.content.mode === after.mode && JSON.stringify(before.content.adapter) === JSON.stringify(after.adapter);
        if (hasPreparedContent(before.content) && (fetched.capability === 'link-only' || !hasPreparedContent(after)
          || (before.content.description.trim() && !after.description.trim()) || (before.content.cases.length && !after.cases.length)
          || (before.content.adapter && !after.adapter) || (lostTemplate && !sameSpec))) throw new Error('来源暂未返回可用内容，已有缓存已保留；请确认访问权限后重试。');
        if (lostTemplate) {
          const starter = { ...after.starter };
          for (const language of LANGUAGES) if (!starter[language]?.trim() && before.content.starter[language]?.trim()) starter[language] = before.content.starter[language];
          after = { ...after, starter };
        }
        after = await cacheProblemMedia(after, this.mediaDirectory, controller.signal);
      }
      controller.signal.throwIfAborted();
      const prepared = { id: randomUUID(), before, after, changed: JSON.stringify(before.content) !== JSON.stringify(after) };
      if (this.#problemPreviews.size >= 12) this.#problemPreviews.delete(this.#problemPreviews.keys().next().value!);
      this.#problemPreviews.set(prepared.id, prepared); return prepared;
    } finally { this.#fetches.delete(controller); }
  }
  applyProblem(id: string) {
    const prepared = this.#problemPreviews.get(id); if (!prepared) throw new Error('题面预览已失效。');
    const current = this.store.getProblem(prepared.before.id);
    if (current?.version !== prepared.before.version) throw new Error('题目已被其他导入更新，请重新预览。');
    const problem = this.store.upsertProblem(prepared.after); this.#problemPreviews.delete(id); this.changed(); return problem;
  }
}
