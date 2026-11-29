import { useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/languages/definitions/python/register';
import 'monaco-editor/languages/definitions/java/register';
import 'monaco-editor/languages/definitions/javascript/register';
import 'monaco-editor/languages/definitions/go/register';
import 'monaco-editor/languages/definitions/cpp/register';
// The bare editor API has no completion UI; this adds the suggest widget with word-based suggestions.
import 'monaco-editor/editor/contrib/suggest/browser/suggestController';
import { LANGUAGE_DETAILS } from '../shared/languages';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import type { Diagnostic, Language } from '../runner/types';
import { editorLineHeight, useEditorPreferences } from './editor-preferences';
import { currentTheme, onThemeChange } from './theme';

(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = { getWorker: () => new EditorWorker() };
// Monaco requires hex colors. Convert the CSS palette once, and keep it until
// the tokens change; opening an editor must not repeatedly read pixels back.
const themeTokens = ['--color-muted', '--color-code-keyword', '--color-code-string', '--color-code-number', '--color-surface', '--color-ink', '--color-paper-2', '--color-accent-soft', '--color-accent'] as const;
let themeSignature = '';
export function defineEditorTheme() {
  const styles = getComputedStyle(document.documentElement);
  const palette = themeTokens.map(token => styles.getPropertyValue(token).trim());
  const signature = palette.join('|');
  if (signature === themeSignature) return;
  const canvas = document.createElement('canvas'); canvas.width = palette.length; canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  palette.forEach((value, index) => { ctx.fillStyle = value; ctx.fillRect(index, 0, 1, 1); });
  const pixels = ctx.getImageData(0, 0, palette.length, 1).data;
  const hex = (token: typeof themeTokens[number]) => { const index = themeTokens.indexOf(token) * 4; return '#' + [...pixels.slice(index, index + 3)].map(n => n.toString(16).padStart(2, '0')).join(''); };
  monaco.editor.defineTheme('algopractice', {
    base: currentTheme() === 'dark' ? 'vs-dark' : 'vs', inherit: true,
    rules: [
      { token: 'comment', foreground: hex('--color-muted').slice(1) },
      { token: 'keyword', foreground: hex('--color-code-keyword').slice(1) },
      { token: 'string', foreground: hex('--color-code-string').slice(1) },
      { token: 'number', foreground: hex('--color-code-number').slice(1) },
    ],
    colors: {
      'editor.background': hex('--color-surface'), 'editor.foreground': hex('--color-ink'),
      'editorLineNumber.foreground': hex('--color-muted'), 'editor.lineHighlightBackground': hex('--color-paper-2'),
      'editor.selectionBackground': hex('--color-accent-soft'), 'editorCursor.foreground': hex('--color-accent'),
    },
  });
  themeSignature = signature;
}
// The palette is copied into Monaco, so a theme switch has to copy it again for editors that are already open.
onThemeChange(() => { if (!themeSignature) return; defineEditorTheme(); monaco.editor.setTheme('algopractice'); });
const noDiagnostics: Diagnostic[] = [];
/** Word suggestions: 'auto' pops them up while typing code (never in comments or strings), 'manual' only on request
 * (Ctrl+Space), 'off' not at all — strict interviews swallow every key that would request them. */
export type SuggestionMode = 'off' | 'manual' | 'auto';
const suggestionOptions = (mode: SuggestionMode): monaco.editor.IEditorOptions => ({
  quickSuggestions: mode === 'auto' ? { other: true, comments: false, strings: false } : false, suggestOnTriggerCharacters: mode !== 'off',
  // A popup that appeared on its own must not steal Enter at the end of a line (Tab accepts); after Ctrl+Space it may.
  acceptSuggestionOnEnter: mode === 'auto' ? 'off' : 'on',
});
const SUGGEST_KEYS = [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Space, monaco.KeyMod.WinCtrl | monaco.KeyCode.Space, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI, monaco.KeyMod.Alt | monaco.KeyCode.Escape];

export function Editor({ code, language, readOnly = false, suggestions = 'manual', label = '解题代码', diagnostics = noDiagnostics, reveal, onChange, onRun }: { code: string; language: Language | 'javascript'; readOnly?: boolean; suggestions?: SuggestionMode; label?: string; diagnostics?: Diagnostic[]; reveal?: { line: number; column: number; serial: number } | null; onChange?: (value: string) => void; onRun?: () => void }) {
  const monacoLanguage = language === 'javascript' ? language : LANGUAGE_DETAILS[language].monacoLanguage;
  const updatingFromProps = useRef(false);
  const modelValue = useRef(code);
  const hasMarkers = useRef(false);
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const suggestAllowed = useRef<monaco.editor.IContextKey<boolean> | null>(null);
  const callbacks = useRef({ onChange, onRun }); callbacks.current = { onChange, onRun };
  const { fontSize } = useEditorPreferences(); const preferences = useRef({ fontSize }); preferences.current = { fontSize };
  useEffect(() => {
    defineEditorTheme();
    const model = monaco.editor.createModel(code, monacoLanguage);
    const editor = monaco.editor.create(host.current!, {
      model, theme: 'algopractice', automaticLayout: true, minimap: { enabled: false },
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono'),
      fontSize: preferences.current.fontSize, lineHeight: editorLineHeight(preferences.current.fontSize), padding: { top: 20, bottom: 20 },
      scrollBeyondLastLine: false, wordWrap: 'on', tabSize: 4, insertSpaces: true,
      renderLineHighlight: 'line', overviewRulerLanes: 0, hideCursorInOverviewRuler: true,
      lineNumbersMinChars: 3, glyphMargin: false, folding: false,
      ariaLabel: label, accessibilitySupport: 'auto', readOnly,
      ...suggestionOptions(suggestions), fixedOverflowWidgets: true,
    });
    instance.current = editor;
    const listener = editor.onDidChangeModelContent(() => {
      modelValue.current = editor.getValue();
      if (!updatingFromProps.current) callbacks.current.onChange?.(modelValue.current);
    });
    if (onRun) editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => callbacks.current.onRun?.());
    suggestAllowed.current = editor.createContextKey('algopracticeSuggestAllowed', suggestions !== 'off');
    for (const key of SUGGEST_KEYS) editor.addCommand(key, () => {}, '!algopracticeSuggestAllowed');
    return () => { listener.dispose(); editor.dispose(); model.dispose(); instance.current = null; };
  }, []);
  useEffect(() => {
    const editor = instance.current;
    if (editor && modelValue.current !== code) { updatingFromProps.current = true; try { editor.setValue(code); modelValue.current = code; } finally { updatingFromProps.current = false; } }
  }, [code]);
  useEffect(() => {
    const model = instance.current?.getModel();
    if (model && model.getLanguageId() !== monacoLanguage) monaco.editor.setModelLanguage(model, monacoLanguage);
  }, [monacoLanguage]);
  useEffect(() => { instance.current?.updateOptions({ readOnly }); }, [readOnly]);
  useEffect(() => { instance.current?.updateOptions({ fontSize, lineHeight: editorLineHeight(fontSize) }); }, [fontSize]);
  useEffect(() => {
    const editor = instance.current; if (!editor) return;
    editor.updateOptions(suggestionOptions(suggestions)); suggestAllowed.current?.set(suggestions !== 'off');
    if (suggestions === 'off') editor.trigger('algopractice', 'hideSuggestWidget', {});
  }, [suggestions]);
  useEffect(() => {
    const model = instance.current?.getModel(); if (!model) return;
    // Empty diagnostic arrays are common while typing; avoid notifying Monaco
    // about the same empty marker set on every React render.
    if (!diagnostics.length && !hasMarkers.current) return;
    const markers: monaco.editor.IMarkerData[] = diagnostics.filter(diagnostic => diagnostic.source === 'user' && diagnostic.line && diagnostic.line <= model.getLineCount()).map(diagnostic => ({
      severity: monaco.MarkerSeverity.Error, message: diagnostic.message, source: '本地运行',
      startLineNumber: diagnostic.line!, endLineNumber: Math.min(diagnostic.endLine ?? diagnostic.line!, model.getLineCount()),
      startColumn: Math.max(1, Math.min(diagnostic.column ?? 1, model.getLineMaxColumn(diagnostic.line!))),
      endColumn: Math.max(2, Math.min(diagnostic.endColumn ?? (diagnostic.column ?? 1) + 1, model.getLineMaxColumn(diagnostic.endLine ?? diagnostic.line!))),
    }));
    monaco.editor.setModelMarkers(model, 'algopractice-run', markers);
    hasMarkers.current = markers.length > 0;
  }, [diagnostics, code]);
  useEffect(() => { if (reveal && instance.current) { instance.current.revealLineInCenter(reveal.line); instance.current.setPosition({ lineNumber: reveal.line, column: reveal.column }); instance.current.focus(); } }, [reveal]);
  return <div className="editor-host" ref={host} aria-label="代码编辑器" />;
}
