import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_DOCS = ['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'catalog/README.md'];
const FORBIDDEN_LINK_RE = /(?:\.sandbox[\\/]|dsh-spaces-checktmp)/i;
const errors = [];

function stripFencedCode(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    if (!fence) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (m) {
        fence = m[1][0].repeat(m[1].length);
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fence[0] && closeMatch[1].length >= fence.length) {
        fence = null;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function stripAllCode(md) {
  return stripFencedCode(md).replace(/`+[^`\n]*`+/g, '');
}

function slugifyGitHubHeading(rawHeading) {
  // Preserve visible text of inline code and markdown links; keep underscores; map each space to '-'
  const plain = rawHeading
    .trim()
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]+>/g, '');
  return plain
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, '')
    .replace(/ /g, '-');
}

function collectAnchors(md) {
  const withoutFences = stripFencedCode(md);
  const anchors = new Set();
  const seen = new Map();
  for (const line of withoutFences.split(/\r?\n/)) {
    const h = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (h) {
      const base = slugifyGitHubHeading(h[1]);
      if (base) {
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        anchors.add(count === 0 ? base : `${base}-${count}`);
      }
    }
    const lineNoInlineCode = line.replace(/`+[^`\n]*`+/g, '');
    for (const a of lineNoInlineCode.matchAll(/<a\s+[^>]*?(?:id|name)=["']([^"']+)["']/gi)) {
      anchors.add(a[1]);
    }
  }
  return anchors;
}

function extractTargets(md) {
  const cleaned = stripAllCode(md);
  const targets = [];
  for (const m of cleaned.matchAll(/\[!\[[^\]]*\]\(([^)]+)\)\]\(([^)]+)\)/g)) {
    targets.push(m[1], m[2]);
  }
  const withoutNested = cleaned.replace(/\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)/g, '');
  for (const m of withoutNested.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    targets.push(m[1]);
  }
  for (const m of cleaned.matchAll(/^\s*\[[^\]]+\]:\s*(<[^>]+>|\S+)/gm)) {
    targets.push(m[1]);
  }
  return targets;
}

function normalizeTarget(raw) {
  const t = raw.trim();
  if (t.startsWith('<')) {
    const closeIdx = t.indexOf('>');
    if (closeIdx !== -1) return t.slice(1, closeIdx).trim();
  }
  const spaceIdx = t.search(/\s/);
  return spaceIdx === -1 ? t : t.slice(0, spaceIdx);
}

function walkActiveMarkdown(dirRel, out) {
  const absDir = join(ROOT, dirRel);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir)) {
    if (entry === 'archive' || entry === 'node_modules' || entry === '.git') continue;
    const rel = `${dirRel}/${entry}`;
    const abs = join(ROOT, rel);
    const st = statSync(abs);
    if (st.isDirectory()) {
      walkActiveMarkdown(rel, out);
    } else if (entry.endsWith('.md')) {
      out.push(rel);
    }
  }
}

const anchorCache = new Map();
function getAnchors(absPath) {
  if (!anchorCache.has(absPath)) {
    anchorCache.set(absPath, collectAnchors(readFileSync(absPath, 'utf8')));
  }
  return anchorCache.get(absPath);
}

// 1. Entry docs: strict link + anchor existence checks
for (const rel of ENTRY_DOCS) {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) {
    errors.push(`Missing doc file: ${rel}`);
    continue;
  }
  const raw = readFileSync(abs, 'utf8');
  for (const rawTarget of extractTargets(raw)) {
    const target = normalizeTarget(rawTarget);
    if (!target || /^(?:https?:|mailto:|tel:|data:)/i.test(target)) continue;
    if (FORBIDDEN_LINK_RE.test(target)) {
      errors.push(`${rel}: forbidden sandbox/temp link target "${target}"`);
      continue;
    }
    const hashIdx = target.indexOf('#');
    const pathPart = (hashIdx === -1 ? target : target.slice(0, hashIdx)).split('?')[0];
    const fragPart = hashIdx === -1 ? '' : target.slice(hashIdx + 1);

    let targetAbs = abs;
    if (pathPart) {
      let decoded;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        errors.push(`${rel}: invalid URL encoding in "${target}"`);
        continue;
      }
      targetAbs = resolve(dirname(abs), decoded);
      if (!existsSync(targetAbs)) {
        errors.push(`${rel}: broken relative link "${target}"`);
        continue;
      }
    }

    if (fragPart && targetAbs.endsWith('.md')) {
      let decodedFrag;
      try {
        decodedFrag = decodeURIComponent(fragPart);
      } catch {
        decodedFrag = fragPart;
      }
      const anchors = getAnchors(targetAbs);
      if (!anchors.has(decodedFrag)) {
        errors.push(`${rel}: broken anchor "#${fragPart}" in ${relative(ROOT, targetAbs).replaceAll('\\', '/')}`);
      }
    }
  }
}

// 2. All active docs (entry docs + non-archive docs/ & tasks/): forbid links to .sandbox/ or dsh-spaces-checktmp
const activeDocs = [...ENTRY_DOCS];
walkActiveMarkdown('docs', activeDocs);
walkActiveMarkdown('tasks', activeDocs);
const uniqueActiveDocs = [...new Set(activeDocs)];
for (const rel of uniqueActiveDocs) {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) continue;
  const raw = readFileSync(abs, 'utf8');
  for (const rawTarget of extractTargets(raw)) {
    const target = normalizeTarget(rawTarget);
    if (FORBIDDEN_LINK_RE.test(target)) {
      errors.push(`${rel}: forbidden sandbox/temp link target "${target}"`);
    }
  }
}

if (errors.length > 0) {
  console.error('check-docs failed:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log(`check-docs passed (${ENTRY_DOCS.length} entry docs + ${uniqueActiveDocs.length} active docs verified).`);
