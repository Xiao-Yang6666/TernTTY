import { basicSetup } from 'codemirror';
import { EditorView, keymap } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { syntaxHighlighting, HighlightStyle, StreamLanguage } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { indentWithTab } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { yaml } from '@codemirror/lang-yaml';
import { markdown } from '@codemirror/lang-markdown';
import { json } from '@codemirror/lang-json';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { xml } from '@codemirror/lang-xml';
import { rust } from '@codemirror/lang-rust';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import MarkdownIt from 'markdown-it';
const languages = [
  ['yaml yml', 'YAML', yaml],
  ['md markdown mdx', 'Markdown', markdown],
  ['json jsonl jsonc', 'JSON', json],
  ['toml', 'TOML', () => StreamLanguage.define(toml)],
  ['env ini conf cfg properties', '配置', () => StreamLanguage.define(properties)],
  ['sh bash zsh bashrc zshrc profile', 'Shell', () => StreamLanguage.define(shell)],
  ['js jsx cjs mjs', 'JavaScript', () => javascript({ jsx: true })],
  ['ts tsx', 'TypeScript', () => javascript({ typescript: true, jsx: true })],
  ['py', 'Python', python],
  ['sql', 'SQL', sql],
  ['htm html', 'HTML', html],
  ['css', 'CSS', css],
  ['xml svg', 'XML', xml],
  ['rs', 'Rust', rust],
];
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: 'var(--violet)' },
  { tag: [t.name, t.propertyName, t.attributeName, t.tagName], color: 'var(--blue)' },
  { tag: [t.string, t.regexp, t.url], color: 'var(--accent)' },
  { tag: [t.number, t.bool, t.atom, t.null, t.constant(t.name)], color: 'var(--warm)' },
  { tag: [t.heading, t.strong], color: 'var(--accent)', fontWeight: 'bold' },
  { tag: t.comment, color: 'var(--muted)', fontStyle: 'italic' },
  { tag: t.invalid, color: 'var(--red)' },
]);
const renderer = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: false,
  maxNesting: 30,
});
// Remote documents are inert: do not navigate, fetch embedded images, or execute HTML.
renderer.renderer.rules.image = (tokens, i) =>
  renderer.utils.escapeHtml('[图片 · ' + tokens[i].content + ']');
renderer.renderer.rules.link_open = () => '<span class="md-link">';
renderer.renderer.rules.link_close = () => '</span>';
export function create(parent, name, text, readonly, changed) {
  const ext = name.toLowerCase().split('.').pop();
  const [, label, lang] = languages.find(([keys]) => keys.split(' ').includes(ext)) || [
    '',
    '纯文本',
  ];
  const large = text.length > 512 * 1024;
  const view = new EditorView({
    parent,
    doc: text,
    extensions: [
      basicSetup,
      EditorView.lineWrapping,
      EditorState.tabSize.of(2),
      EditorState.readOnly.of(readonly),
      EditorView.editable.of(!readonly),
      EditorView.contentAttributes.of({ 'aria-label': '文件内容', spellcheck: 'false', translate: 'no', 'aria-readonly': String(readonly) }),
      EditorState.phrases.of({
        Find: '查找',
        Replace: '替换',
        next: '下一个',
        previous: '上一个',
        all: '全部',
        'match case': '区分大小写',
        regexp: '正则',
        'by word': '全词',
        replace: '替换',
        'replace all': '全部替换',
      }),
      keymap.of([indentWithTab]),
      syntaxHighlighting(highlight),
      ...(lang && !large ? [lang()] : []),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged && !update.selectionSet) return;
        const state = update.state,
          pos = state.selection.main.head,
          line = state.doc.lineAt(pos);
        changed(update.docChanged, line.number, pos - line.from + 1);
      }),
    ],
  });
  return {
    label: large ? '大文本' : label,
    preview:
      label === 'Markdown' && !large ? () => renderer.render(view.state.doc.toString()) : null,
    read: () => view.state.doc.toString(),
    document: () => view.state.doc,
    find: () => openSearchPanel(view),
    focus: () => {
      view.requestMeasure();
      view.focus();
    },
    destroy: () => view.destroy(),
  };
}
