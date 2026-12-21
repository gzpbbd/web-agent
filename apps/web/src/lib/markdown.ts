import MarkdownIt from "markdown-it";

const md = new MarkdownIt({
  html: false,
  breaks: true,
  linkify: true,
  typographer: false,
});

// Wrap fenced code blocks with a header (language + copy button) that matches
// the code-block treatment in DeepSeek Harness.
md.renderer.rules.fence = (tokens, index) => {
  const token = tokens[index]!;
  const info = token.info ? md.utils.unescapeAll(token.info).trim() : "";
  const language = info.split(/\s+/)[0] || "text";
  const raw = token.content.replace(/\n$/, "");
  const escaped = md.utils.escapeHtml(raw);
  return [
    '<div class="code-block">',
    '<div class="code-head">',
    `<span class="code-lang">${md.utils.escapeHtml(language)}</span>`,
    `<button type="button" class="code-copy" data-code="${md.utils.escapeHtml(raw)}" aria-label="复制代码">复制</button>`,
    "</div>",
    `<pre><code class="language-${md.utils.escapeHtml(language)}">${escaped}</code></pre>`,
    "</div>",
  ].join("");
};

// External links open in a new tab without leaking the opener.
const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, index, options, _env, self) => self.renderToken(tokens, index, options));

md.renderer.rules.link_open = (tokens, index, options, env, self) => {
  const token = tokens[index]!;
  token.attrSet("target", "_blank");
  token.attrSet("rel", "noopener noreferrer");
  return defaultLinkOpen(tokens, index, options, env, self);
};

export function renderMarkdown(source: string): string {
  return md.render(source);
}

export async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // Older browsers / insecure contexts: fall back to a hidden textarea.
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      return copied;
    } catch {
      return false;
    }
  }
}
