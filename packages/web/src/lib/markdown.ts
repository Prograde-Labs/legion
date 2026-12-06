import MarkdownIt from 'markdown-it';
import { fromHighlighter } from '@shikijs/markdown-it/core';
import DOMPurify from 'dompurify';
import { createBundledHighlighter } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

const languages = {
  bash: () => import('@shikijs/langs/shellscript'),
  css: () => import('@shikijs/langs/css'),
  html: () => import('@shikijs/langs/html'),
  javascript: () => import('@shikijs/langs/javascript'),
  json: () => import('@shikijs/langs/json'),
  markdown: () => import('@shikijs/langs/markdown'),
  python: () => import('@shikijs/langs/python'),
  sql: () => import('@shikijs/langs/sql'),
  typescript: () => import('@shikijs/langs/typescript'),
  yaml: () => import('@shikijs/langs/yaml'),
};
const createHighlighter = createBundledHighlighter({
  langs: languages,
  themes: { 'github-dark': () => import('@shikijs/themes/github-dark') },
  engine: createJavaScriptRegexEngine,
});

let _md: MarkdownIt | null = null;
let _initPromise: Promise<void> | null = null;

export function ensureReady(): Promise<void> {
  if (_initPromise) return _initPromise;

  _initPromise = (async () => {
    try {
      const highlighter = await createHighlighter({
        themes: ['github-dark'],
        langs: Object.keys(languages) as (keyof typeof languages)[],
      });
      const loadedLanguages = new Set(highlighter.getLoadedLanguages());

      const md = new MarkdownIt({
        html: false,
        linkify: true,
        typographer: true,
        breaks: true,
      });

      md.use(
        fromHighlighter(highlighter, {
          theme: 'github-dark',
        }),
      );

      // Wrap Shiki's fence output with a .code-block div + copy button.
      // This must happen AFTER fromHighlighter() replaces the fence rule.
      const shikiFence = md.renderer.rules['fence'];
      if (shikiFence) {
        md.renderer.rules['fence'] = (tokens, idx, options, env, self) => {
          const token = tokens[idx];
          const lang = token?.info.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
          const shikiHtml = isLoadedLanguage(lang, loadedLanguages, highlighter.resolveLangAlias)
            ? shikiFence(tokens, idx, options, env, self)
            : renderPlainCodeBlock(token?.content ?? '', lang);

          return `<div class="code-block">${shikiHtml}<button type="button" class="copy-btn" data-copy-code>Copy</button></div>`;
        };
      }

      _md = md;
    } catch (err) {
      // Initialisation failed - render() will fall back to escaped plain text.
      console.error('[markdown] Failed to initialise Shiki:', err);
    }
  })();

  return _initPromise;
}

const ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (c) => ESC[c] ?? c);
}

function isLoadedLanguage(
  lang: string,
  loadedLanguages: Set<string>,
  resolveAlias: (lang: string) => string,
): boolean {
  if (!lang) return false;

  try {
    return loadedLanguages.has(lang) || loadedLanguages.has(resolveAlias(lang));
  } catch {
    return false;
  }
}

function renderPlainCodeBlock(code: string, lang: string): string {
  const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : '';

  return `<pre class="shiki github-dark" style="background-color:var(--color-bg);color:var(--color-text)" tabindex="0"><code${langClass}>${escapeHtml(code)}</code></pre>\n`;
}

const SANITIZE_OPTIONS = {
  USE_PROFILES: { html: true },
  ALLOW_DATA_ATTR: true,
  SANITIZE_NAMED_PROPS: true,
};

export function render(content: string): string {
  if (!_md) {
    // Fallback: plain escaped text before init completes (or if init failed).
    return `<p>${escapeHtml(content)}</p>`;
  }

  try {
    return DOMPurify.sanitize(_md.render(content), SANITIZE_OPTIONS);
  } catch {
    return `<p>${escapeHtml(content)}</p>`;
  }
}
