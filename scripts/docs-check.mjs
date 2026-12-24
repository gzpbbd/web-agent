#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docsDir = path.join(root, "docs");
const indexFile = path.join(docsDir, "index.md");
const errors = [];

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(full);
  }
  return files;
}

const files = walk(docsDir).sort();
const rel = (file) => path.relative(docsDir, file).split(path.sep).join("/");
const indexText = readFileSync(indexFile, "utf8");
const wikiLink = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]+)?\]\]/g;

for (const file of files) {
  const text = readFileSync(file, "utf8");
  // Ignore fenced code blocks and inline code when scanning for Wiki links.
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  for (const match of prose.matchAll(wikiLink)) {
    const target = match[1].trim();
    const resolved = path.resolve(docsDir, target);
    const inside = resolved.startsWith(docsDir + path.sep);
    if (!inside || !files.includes(resolved)) {
      errors.push(`${rel(file)}: 链接目标不存在: [[${target}]]`);
    }
  }
  if (file !== indexFile && !indexText.includes(`[[${rel(file)}`)) {
    errors.push(`docs/index.md 缺少条目: [[${rel(file)}|...]]`);
  }
}

if (errors.length > 0) {
  console.error("docs check failed:");
  for (const error of errors) console.error(` - ${error}`);
  process.exit(1);
}
console.log(`docs check ok: ${files.length} files`);
