import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []

const entryDocs = ['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'catalog/README.md']
const linkRe = /!?\[[^\]]*\]\(([^)\s]+)\)/g

for (const rel of entryDocs) {
  const full = resolve(root, rel)
  if (!existsSync(full)) {
    errors.push(`Missing expected doc: ${rel}`)
    continue
  }
  const text = readFileSync(full, 'utf8').replace(/```[\s\S]*?```/g, '')
  for (const m of text.matchAll(linkRe)) {
    const raw = m[1]
    if (/^(https?:|mailto:|#)/.test(raw)) continue
    const target = raw.split('#')[0]
    if (!target) continue
    if (!existsSync(resolve(dirname(full), target))) {
      errors.push(`${rel}: broken relative link -> ${raw}`)
    }
  }
}

function walkMd(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'archive' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkMd(full, out)
    else if (entry.name.endsWith('.md')) out.push(full)
  }
  return out
}

const activeDocs = [...entryDocs.map((p) => resolve(root, p)), ...walkMd(resolve(root, 'docs')), ...walkMd(resolve(root, 'tasks'))]
for (const abs of activeDocs) {
  if (!existsSync(abs)) continue
  const text = readFileSync(abs, 'utf8')
  if (/\]\([^)]*(?:\.sandbox\/|dsh-spaces-checktmp)/i.test(text)) {
    errors.push(`${abs.slice(root.length + 1)}: links to untracked .sandbox/ or checktmp path`)
  }
}

if (errors.length > 0) {
  console.error('check-docs failed:\n' + errors.map((e) => `  - ${e}`).join('\n'))
  process.exit(1)
}
console.log(`check-docs OK (${activeDocs.length} active docs scanned)`)
