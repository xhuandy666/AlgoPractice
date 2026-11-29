import type { AnswerFormat } from './answer-format';
import type { IntakeImage } from './interview-intake';
import type { Language } from './languages';

export type AuthoringVision = 'supported' | 'text-only' | 'unknown';
export type AuthoringKind = 'extract' | 'reference' | 'generator' | 'diagnose';
type StressContext = { problemId:string; problemVersion:string; answerFormat:AnswerFormat };
export type AuthoringRequest =
  | {kind:'extract';requestId:string;draftId:string;revision:number;includeText:boolean;imageHashes:string[]}
  | ({kind:'reference';requestId:string;language:Language} & StressContext)
  | ({kind:'generator';requestId:string;language:'python'|'node'} & StressContext)
  | ({kind:'diagnose';requestId:string;counterexampleId:string;useReduced:boolean} & StressContext);

export interface AuthoringAiPreview {
  requestId:string; kind:AuthoringKind; text:string; images:IntakeImage[];
  provider:{id:string;model:string;endpoint:string;vision:AuthoringVision}|null;
  hasKey:boolean; unavailable?:string;
}
export const INTAKE_EXTRACT_FIELDS = [
  'title', 'mode', 'difficulty', 'tags', 'markdown', 'constraints', 'inputFormat', 'outputFormat', 'samples',
] as const;
export type ExtractField = typeof INTAKE_EXTRACT_FIELDS[number];
export interface IntakeExtraction {
  title?:string; mode?:AnswerFormat; difficulty?:string; tags?:string[]; markdown?:string;
  constraints?:string; inputFormat?:string; outputFormat?:string;
  samples?:{input?:string;expected?:string;expectedSource:'quoted'|'inferred'|'missing'}[];
  lowConfidence:ExtractField[]; missing:ExtractField[];
}
export type AuthoringAiResult =
  | {kind:'extract';requestId:string;extraction:IntakeExtraction}
  | {kind:'reference'|'generator';requestId:string;code:string}
  | {kind:'diagnose';requestId:string;diagnosis:string};
