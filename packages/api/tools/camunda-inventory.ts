// Rebuilds src/camunda/inventory.json, the documented Camunda 8.10 REST endpoint list, from the rendered HTML pages of
// docs.camunda.io only. It reads the sitemap, fetches each endpoint reference page and takes the method and path (the
// method badge and endpoint heading), the operation (the page heading), the group (the breadcrumb) and the URL. It never
// loads the site's JavaScript bundles, the OpenAPI download or the Camunda REST spec.
//
//   npx tsx tools/camunda-inventory.ts [--cache <dir>] [--check]
//
// --check compares the rebuilt list with the committed one and fails on any difference.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../../scripts/is-main.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src/camunda/inventory.json');
const SITEMAP = 'https://docs.camunda.io/sitemap.xml';
const PREFIX = 'https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/specifications/';

export interface DocumentedEndpoint {
  readonly group: string;
  readonly operation: string;
  readonly method: string;
  readonly path: string;
  readonly docs: string;
}

const decode = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();

/** The endpoint a rendered reference page documents, or undefined for a prose page. */
export function parseEndpointPage(url: string, html: string): DocumentedEndpoint | undefined {
  const endpoint = /<span class="badge badge--[a-z]+">([A-Z]+)<\/span> <h2 class=openapi__method-endpoint-path>([^<]+)<\/h2>/.exec(html);
  if (!endpoint) return undefined;
  const operation = decode(/<h1 class=openapi__heading>([^<]+)/.exec(html)?.[1] ?? '');
  const crumbs = [...html.matchAll(/<span class=breadcrumbs__link>([^<]+)<\/span>/g)].map((match) => decode(match[1] as string));
  const at = crumbs.indexOf('Specifications');
  const group = at >= 0 && crumbs.length > at + 2 ? (crumbs[at + 1] as string) : '';
  const scope = /badge--scope" title="([^"]*)"/.exec(html)?.[1] ?? '';
  const clusterWide = /whole cluster/i.test(scope);
  // Pages write parameters as :name; the inventory uses OpenAPI {name}. Cluster-wide pages already show /cluster/v2.
  const path = decode(endpoint[2] as string).replace(/:([A-Za-z0-9_]+)/g, '{$1}');
  const full = path.startsWith('/cluster/v2/') ? path : `${clusterWide ? '/cluster/v2' : '/v2'}${path}`;
  return { group, operation, method: endpoint[1] as string, path: full, docs: url };
}

async function main(args: readonly string[]): Promise<number> {
  const at = args.indexOf('--cache');
  const cache = at === -1 ? undefined : args[at + 1];
  if (cache) mkdirSync(cache, { recursive: true });
  const fetchText = async (url: string): Promise<string> => {
    const file = cache ? join(cache, `${url.replace(/[^A-Za-z0-9]+/g, '_')}.html`) : undefined;
    if (file && existsSync(file)) return readFileSync(file, 'utf8');
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    const text = await response.text();
    if (file) writeFileSync(file, text);
    return text;
  };
  const sitemap = await fetchText(SITEMAP);
  const urls = [...new Set([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1] as string).filter((url) => url.startsWith(PREFIX)))].sort();
  const rows: DocumentedEndpoint[] = [];
  for (let i = 0; i < urls.length; i += 8) {
    const pages = await Promise.all(urls.slice(i, i + 8).map(async (url) => [url, await fetchText(url)] as const));
    for (const [url, html] of pages) {
      const row = parseEndpointPage(url, html);
      if (row) rows.push(row);
    }
  }
  rows.sort((a, b) => a.group.localeCompare(b.group) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  const text = `${JSON.stringify(rows, null, 1)}\n`;
  if (args.includes('--check')) {
    const same = existsSync(OUT) && readFileSync(OUT, 'utf8') === text;
    console.log(same ? `camunda-inventory: ${rows.length} endpoints, unchanged` : 'camunda-inventory: differs from the committed inventory');
    return same ? 0 : 1;
  }
  writeFileSync(OUT, text);
  console.log(`camunda-inventory: wrote ${rows.length} endpoints from ${urls.length} pages`);
  return 0;
}

if (isMain(import.meta)) process.exitCode = await main(process.argv.slice(2));
