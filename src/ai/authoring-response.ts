import { ACM_CASE_LIMIT, ACM_TEST_BYTES_LIMIT } from '../shared/answer-format.ts';
import type { AuthoringAiResult, AuthoringKind, ExtractField, IntakeExtraction } from '../shared/authoring-ai.ts';
import { AiServiceError } from './errors.ts';

import { INTAKE_EXTRACT_FIELDS as extractionFields } from '../shared/authoring-ai.ts';
const badControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const invalid = (): never => { throw new AiServiceError('FORMAT_INVALID'); };
function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) return invalid();
  return Object.fromEntries(Object.entries(value));
}
function string(value: unknown, limit: number): string {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > limit || badControl.test(value)) return invalid();
  return value;
}
function fieldList(value: unknown): ExtractField[] {
  if (!Array.isArray(value) || value.length > extractionFields.length) return invalid();
  const result = extractionFields.filter(field => value.includes(field));
  if (result.length !== new Set(value).size) return invalid();
  return result;
}
function extraction(value: unknown): IntakeExtraction {
  const data = fields(value, [...extractionFields, 'lowConfidence', 'missing']);
  const result: IntakeExtraction = { lowConfidence: fieldList(data.lowConfidence), missing: fieldList(data.missing) };
  const limits = { title: 200, difficulty: 32, markdown: 128 * 1024, constraints: 16384, inputFormat: 16384, outputFormat: 16384 };
  for (const field of ['title', 'difficulty', 'markdown', 'constraints', 'inputFormat', 'outputFormat'] as const) {
    if (data[field] === undefined) continue;
    const value = string(data[field], limits[field]);
    if (value.trim()) result[field] = value;
  }
  if (data.mode !== undefined) {
    if (data.mode !== 'function' && data.mode !== 'acm') return invalid();
    result.mode = data.mode;
  }
  if (data.tags !== undefined) {
    if (!Array.isArray(data.tags) || data.tags.length > 50) return invalid();
    const tags = [...new Set(data.tags.map(tag => string(tag, 64).trim()).filter(Boolean))];
    if (tags.length) result.tags = tags;
  }
  if (data.samples !== undefined) {
    if (!Array.isArray(data.samples) || data.samples.length > ACM_CASE_LIMIT) return invalid();
    let sampleBytes = 0;
    const samples = data.samples.map((value): NonNullable<IntakeExtraction['samples']>[number] => {
      const sample = fields(value, ['input', 'expected', 'expectedSource']);
      const expectedSource = sample.expectedSource;
      if (expectedSource !== 'quoted' && expectedSource !== 'inferred' && expectedSource !== 'missing') return invalid();
      const input = sample.input === undefined ? undefined : string(sample.input, ACM_TEST_BYTES_LIMIT);
      const expected = sample.expected === undefined ? undefined : string(sample.expected, ACM_TEST_BYTES_LIMIT);
      if ((expectedSource === 'missing') !== (expected === undefined) || (input === undefined && expected === undefined)) return invalid();
      sampleBytes += Buffer.byteLength(input ?? '') + Buffer.byteLength(expected ?? '');
      return { ...(input === undefined ? {} : { input }), ...(expected === undefined ? {} : { expected }), expectedSource };
    });
    if (sampleBytes > ACM_TEST_BYTES_LIMIT) return invalid();
    if (samples.length) result.samples = samples;
  }
  result.missing = extractionFields.filter(field => result[field] === undefined || result.missing.includes(field));
  return result;
}

function rejectSecretEcho(raw: string, key: string): unknown {
  if (key.length >= 6 && raw.includes(key)) throw new AiServiceError('POLICY_VIOLATION');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return invalid(); }
  const remaining = [parsed];
  while (remaining.length) {
    const item = remaining.pop();
    if (typeof item === 'string' && item.includes(key)) throw new AiServiceError('POLICY_VIOLATION');
    if (item && typeof item === 'object') {
      if (!Array.isArray(item) && Object.keys(item).some(name => name === key || (key.length >= 6 && name.includes(key)))) {
        throw new AiServiceError('POLICY_VIOLATION');
      }
      for (const value of Object.values(item)) remaining.push(value);
    }
  }
  return parsed;
}

export function validateAuthoringResponse(raw: string, kind: AuthoringKind, requestId: string, key: string): AuthoringAiResult {
  const value = rejectSecretEcho(raw, key);
  switch (kind) {
    case 'extract': return { kind, requestId, extraction: extraction(value) };
    case 'reference':
    case 'generator': {
      const code = string(fields(value, ['code']).code, 96 * 1024);
      if (!code.trim() || /^\s*```/.test(code)) return invalid();
      return { kind, requestId, code };
    }
    case 'diagnose': {
      const diagnosis = string(fields(value, ['diagnosis']).diagnosis, 20 * 1024);
      if (!diagnosis.trim()) return invalid();
      return { kind, requestId, diagnosis };
    }
  }
}
