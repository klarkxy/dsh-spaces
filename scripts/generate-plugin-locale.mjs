import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { en, zh } from '../src/shared/i18n/catalog/meta.ts';

export function pluginLocaleDocuments() {
  const wrap = catalog => ({ meta: { title: catalog.title, description: catalog.description } });
  return { en: wrap(en), zh: wrap(zh) };
}

export function renderPluginLocale(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function writePluginLocales(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const documents = pluginLocaleDocuments();
  for (const locale of ['en', 'zh']) {
    writeFileSync(resolve(root, 'packages/plugin/locale', `${locale}.json`), renderPluginLocale(documents[locale]), 'utf8');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writePluginLocales();
}
