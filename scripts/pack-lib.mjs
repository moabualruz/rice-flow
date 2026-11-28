// pack-lib.mjs: the pure parts of scripts/pack-check.mjs, so they can be tested without packing anything.

export function consumerRegistryMode(registryOnly = false) {
  return registryOnly ? 'always' : 'npmjs';
}

// redactRegistry: a registry address does not belong in a report that travels with the tarballs; the whole URL and its bare host become the variable name.
export function redactRegistry(text, registry) {
  if (typeof text !== 'string' || !registry || !URL.canParse(registry)) return text;
  return text.split(registry).join('<RICE_UI_PUBLISH_REGISTRY>').split(new URL(registry).host).join('<RICE_UI_PUBLISH_REGISTRY>');
}

// consumerInstallArgs: the npm flags of a consumer fixture install. The host-replacement mode is a flag, not only the fixture .npmrc, because
// `npm run` hands the root .npmrc value (always) to its children as npm_config_replace_registry_host, and the environment outranks a project file.
export function consumerInstallArgs(registry) {
  return [`--replace-registry-host=${consumerRegistryMode(Boolean(registry))}`, ...(registry ? [`--registry=${registry}`, `--@moabualruz:registry=${registry}`] : [])];
}

// globToRegExp: `*` matches within a path segment, `**` across segments (and an optional following slash).
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// checkFileList compares a tarball's file list with its allow-list entry: every file must match an allowed pattern,
// every required file must be present. Returns the problems as strings (empty when the tarball is acceptable).
export function checkFileList(name, files, rules) {
  if (!rules) return [`${name}: no entry in the allow-list`];
  const problems = [];
  const allowed = rules.allowed.map(globToRegExp);
  for (const f of files) if (!allowed.some((re) => re.test(f))) problems.push(`${name}: unexpected file in the tarball: ${f}`);
  for (const f of rules.required) if (!files.includes(f)) problems.push(`${name}: required file missing from the tarball: ${f}`);
  return problems;
}

// extractJson returns the first complete top-level JSON object or array in text that npm printed. `npm pack --json`
// shares stdout with lifecycle script output (`> pkg postpack` banners in some npm versions), so the whole stream is not
// always valid JSON. Returns undefined when no complete value is found.
export function extractJson(text) {
  for (let start = 0; start < text.length; start++) {
    const open = text[start];
    if (open !== '{' && open !== '[') continue;
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}

// packEntries normalizes the two shapes of `npm pack --json` for several workspaces: an object keyed by package name
// (npm 11 and 12) or an array of entries with a `name` field (other versions), into a Map name -> entry.
export function packEntries(value) {
  const map = new Map();
  if (Array.isArray(value)) for (const e of value) map.set(e.name, e);
  else if (value && typeof value === 'object') for (const [k, e] of Object.entries(value)) map.set(e?.name ?? k, e);
  return map;
}
