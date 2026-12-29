import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { appRequest } from './app-projects.mjs';
import { openClient } from './codex-client.mjs';
import { fail, isObject } from './common.mjs';
import { evidence, summarize, validEvidence, weights } from './mcp-descriptions.mjs';
import { namespaceId } from './mcp-transcript.mjs';

const ttl = 24 * 60 * 60 * 1000;
const maxCacheBytes = 4 * 1024 * 1024;
const mcpCacheVersion = { format: 2, weights };
const digest = data => createHash('sha256').update(JSON.stringify(data, (_, value) =>
  isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)).digest('hex');
const namespace = name => 'mcp__' + name.replace(/[^a-zA-Z0-9_]/gu, '_');
const usable = name => namespaceId.test(name) && name.length <= 128 && name !== 'mcp__skill_router';

async function stamp(file) {
  try {
    const info = await stat(file);
    return [info.ino, info.size, info.mtimeMs];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// A compact hook has no app-server client. Recheck observable local identity
// and config revisions without reading credential files or starting Codex.
async function location(config, cwd) {
  const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
  const project = await realpath(cwd);
  const files = [join(home, 'auth.json'), join(home, 'config.toml')];
  for (let dir = project; ; dir = dirname(dir)) {
    files.push(join(dir, '.codex', 'config.toml'));
    if (dir === dirname(dir)) break;
  }
  const env = process.env;
  const local = digest([mcpCacheVersion, home, project, config.codexBin, env.CODEX_PROFILE,
    env.CODEX_APP_TOOLS_CALLER_HOST_ID || 'local', env.CODEX_ENVIRONMENT_ID, env.CODEX_ACCOUNT_ID,
    env.OPENAI_ORG_ID, env.OPENAI_API_KEY, env.CODEX_API_KEY, await Promise.all(files.map(stamp))]);
  return { local, file: join(config.dataDir, 'mcp', local + '.json') };
}

async function scopeFor(local, effective, client) {
  const account = await client.request('account/read', { refreshToken: false });
  if (!isObject(account?.account)) throw fail('SKILLS_MCP_ACCOUNT_INVALID');
  const { profile, apps, mcp_servers, plugins, features, model_provider, forced_chatgpt_workspace_id } = effective;
  return local + '.' + digest([account, profile, apps, mcp_servers, plugins, features, model_provider, forced_chatgpt_workspace_id]);
}

const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
function validRow(name, row) {
  return usable(name) && typeof row?.registration === 'string' && usable(row.registration) &&
    (!row.connector || hash(row.connector)) && (row.denied === true ||
      (hash(row.digest) && Number.isSafeInteger(row.verified) && validEvidence(row.facts)));
}

async function load(file) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxCacheBytes) return;
    const buffer = Buffer.alloc(info.size);
    if ((await handle.read(buffer)).bytesRead !== info.size) return;
    const data = JSON.parse(buffer.toString('utf8'));
    if (typeof data?.scope !== 'string' || !isObject(data.rows)) return;
    for (const [name, row] of Object.entries(data.rows)) if (!validRow(name, row)) delete data.rows[name];
    return data;
  } catch { /* Missing or invalid enrichment never blocks native discovery. */ }
  finally { await handle?.close(); }
}

async function save(file, data) {
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > maxCacheBytes) throw fail('SKILLS_MCP_CACHE_TOO_LARGE');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } finally { await unlink(tmp).catch(() => {}); }
}

function policies(effective) {
  const result = new Map();
  for (const [server, cfg] of Object.entries(effective?.mcp_servers ?? {})) {
    const id = namespace(server);
    // Ambiguous names are hashed by Codex. Never supply either server's
    // description for the undecorated name.
    result.set(id, result.has(id) ? { enabled: false } : cfg);
  }
  return result;
}

const limited = cfg => Array.isArray(cfg?.enabled_tools) || !!cfg?.disabled_tools?.length;
const disabled = cfg => cfg?.enabled === false || cfg?.enabled_tools?.length === 0;

export async function mcpCatalog({ config, cwd, tools, client, effective, restore, savedScope }) {
  const { local, file } = await location(config, cwd);
  const cache = await load(file);
  // Keep the opening scope stable if a first refresh arrives mid-session.
  // Without a verified account, local hints can only use a no-cache scope.
  const scope = restore ? savedScope : await scopeFor(local, effective, client)
    .catch(() => cache ? null : local + '.unverified.' + digest(effective));
  if (!scope?.startsWith(local + '.') || (restore && cache && cache.scope !== scope)) return null;
  const rows = cache?.scope === scope ? cache.rows : {};
  const policy = policies(effective);
  const candidates = [], inventory = [];
  const now = Date.now();
  for (const name of Object.keys(tools).sort()) {
    const cfg = policy.get(name);
    if (!usable(name) || disabled(cfg) || (name.startsWith('mcp__codex_apps__') && disabled(policy.get('mcp__codex_apps')))) continue;
    const row = rows[name];
    if (row?.denied) continue;
    const fresh = row && Number.isFinite(row.verified) && now >= row.verified && now - row.verified < ttl;
    const hint = tools[name].startsWith(' ') ? '' : tools[name].slice(0, 4096);
    const override = config.mcpRouter.descriptions?.[name];
    const id = digest([name, fresh ? row.digest : null, hint, override]);
    inventory.push([name, id]);
    if (!fresh && (row || limited(cfg) || (name.startsWith('mcp__codex_apps__') &&
      (limited(policy.get('mcp__codex_apps')) || Object.keys(effective?.apps ?? {}).length)))) continue;
    const description = summarize(fresh ? row.facts : null, hint, override);
    if (description) candidates.push({ name, description, digest: digest([id, description]) });
  }
  return { candidates, eligibleCount: inventory.length, inventoryDigest: digest(inventory), scope };
}

// A failed cursor chain is never a complete replacement. Keep observed
// revocations but do not renew entries from an incomplete response.
async function pages(client, method, params) {
  const seen = new Set(), data = [];
  let cursor;
  try {
    do {
      const page = await client.request(method, { ...params, cursor });
      if (!Array.isArray(page?.data)) break;
      for (const item of page.data) if (isObject(item)) data.push(item);
      if (page.data.some(item => !isObject(item))) break;
      cursor = page.nextCursor;
      if (cursor == null) return { data, complete: true };
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (seen.size < 100);
  } catch { /* The caller reports partial coverage. */ }
  return { data, complete: false };
}

function allowed(tool, cfg, app) {
  if (cfg?.enabled_tools && !cfg.enabled_tools.includes(tool.name)) return false;
  if (cfg?.disabled_tools?.includes(tool.name)) return false;
  if (app?.destructive_enabled === false && !tool.annotations?.readOnlyHint && tool.annotations?.destructiveHint !== false) return false;
  if (app?.open_world_enabled === false && tool.annotations?.openWorldHint !== false) return false;
  // Codex Apps exposes qualified names like "github.search" in the tool
  // catalog. Policy can be written against that name or the connector action.
  const exact = app?.tools?.[tool.name]?.enabled;
  const action = app?.tools?.[tool.name.replace(/^[^.]+\./u, '')]?.enabled;
  if (exact === false || action === false) return false;
  return exact ?? action ?? app?.default_tools_enabled ?? true;
}

function group(groups, name, source, server, restricted) {
  if (!groups.has(name)) groups.set(name, { source, server, restricted, tools: new Map() });
  const row = groups.get(name);
  if (row.source !== source) row.denied = true;
  return row;
}

function collect(groups, status, effective, apps, incomplete) {
  const { name, serverInfo, pluginId, environmentId, httpOrigin } = status;
  const cfg = effective.mcp_servers?.[name], shared = name === 'codex_apps';
  const source = digest([name, serverInfo, pluginId, environmentId, httpOrigin, status.httpUrl, status.serverCapabilities,
    status.toolListMeta, cfg, mcpCacheVersion]);
  let count = 0;
  for (const [key, tool] of Object.entries(status.tools ?? {})) {
    const meta = tool?._meta ?? tool?.meta;
    const connector = shared ? meta?.connector_id ?? meta?.connectorId : null;
    const app = apps.get(connector);
    const title = meta?.connector_name ?? meta?.connectorName ?? app?.name;
    const label = typeof title === 'string' && title.length <= 128 && title.toLowerCase();
    const id = shared ? label && namespace(name + '__' + label) : namespace(name);
    if (!id || !usable(id) || !key || tool?.name !== key || (shared && label !== app?.name.toLowerCase())) {
      // Quarantine only identifiable partial groups, even when a different
      // tool in that group had enough metadata to join successfully.
      if (id) incomplete.add(id);
      if (connector) incomplete.add(digest(connector));
      continue;
    }
    const policy = shared ? { ...effective.apps?._default, ...Object.fromEntries(
      Object.entries(effective.apps?.[connector] ?? {}).filter(([, value]) => value != null)) } : null;
    const identity = shared ? digest([source, connector, title, app.description, app.appMetadata?.version, policy]) : source;
    const row = group(groups, id, identity, shared ? app.description : serverInfo?.description,
      limited(cfg) || !!policy?.tools || policy?.default_tools_enabled === false ||
      policy?.destructive_enabled === false || policy?.open_world_enabled === false);
    if (shared) row.connector = digest(connector);
    row.registration = namespace(name);
    count++;
    if (shared && (!app.isAccessible || !app.isEnabled || policy.enabled === false ||
        policy.omit_tools_from?.includes('deferred'))) {
      row.denied = true;
      continue;
    }
    if (!allowed(tool, cfg, policy)) continue;
    if (row.tools.has(key) && digest(row.tools.get(key)) !== digest(tool)) row.denied = true;
    row.tools.set(key, tool);
  }
  return count;
}

async function desktopStatus() {
  if (!process.env.CODEX_APP_TOOLS_PIPE_PATH) return;
  const result = await appRequest('tools/list', { threadStartKind: 'all' }).catch(() => null);
  if (!Array.isArray(result?.tools)) return;
  const tools = result.tools.filter(t => t?.namespace === 'codex_app' && typeof t.name === 'string');
  if (tools.length) return { name: 'codex_app', tools: Object.fromEntries(tools.map(t => [t.name, t])) };
}

async function refreshSnapshot(client, config, effective, rows) {
  const revision = client.inventoryRevision();
  const statuses = await pages(client, 'mcpServerStatus/list', { detail: 'toolsAndAuthOnly' });
  const apps = statuses.data.some(s => s.name === 'codex_apps')
    ? await pages(client, 'app/list', { forceRefetch: true }) : { data: [], complete: true };
  const connectors = new Map();
  for (const app of apps.data) {
    if (typeof app.id !== 'string' || !app.id || typeof app.name !== 'string') continue;
    const previous = connectors.get(app.id);
    if (previous && digest(previous) !== digest(app)) app.isEnabled = false;
    connectors.set(app.id, app);
  }
  const standalone = statuses.data.some(s => s.name === 'codex_app' && Object.keys(s.tools ?? {}).length);
  const desktop = standalone ? null : await desktopStatus();
  const desktopGap = !standalone && !desktop && !!process.env.CODEX_APP_TOOLS_PIPE_PATH;
  if (desktop) statuses.data.push(desktop);

  const changed = revision !== client.inventoryRevision();
  const groups = new Map(), revoked = new Set(), ready = new Set();
  const incomplete = new Set(), unmapped = new Set();
  let skipped = Number(desktopGap), updated = 0;
  const inaccessible = new Set([...connectors.values()].filter(a => !a.isAccessible || !a.isEnabled).map(a => digest(a.id)));
  for (const status of statuses.data) {
    if (typeof status.name !== 'string' || !status.name || status.name.length > 128) { skipped++; continue; }
    const registration = namespace(status.name);
    if (!usable(registration)) continue;
    if (disabled(effective.mcp_servers?.[status.name]) || effective.plugins?.[status.pluginId]?.enabled === false ||
        ['disabled', 'authenticationRequired'].includes(status.runtimeStatus) || status.authStatus === 'notLoggedIn') {
      revoked.add(registration);
      if (status.name !== 'codex_apps') rows[registration] = { registration, denied: true };
      continue;
    }
    const count = isObject(status.tools) ? Object.keys(status.tools).length : 0;
    if (!count && (desktop || desktopGap) && status.name === 'codex_app') continue;
    if (status.toolsError || !isObject(status.tools) || ['failed', 'starting', 'cancelled'].includes(status.runtimeStatus)) {
      incomplete.add(registration);
      skipped++; continue;
    }
    if (collect(groups, status, effective, connectors, incomplete) !== count) {
      // Unknown connectors preclude deletion of unseen siblings, but do not
      // block complete, independently identified groups.
      unmapped.add(registration);
      skipped++;
      continue;
    }
    if (status.runtimeStatus === 'connected' || (status.toolsError === null && status.serverInfo))
      ready.add(registration);
    else if (!count) skipped++;
  }

  // Preserve positive results on early/partial responses without renewing them.
  // Revocations take effect even on a failed page. A change notification with
  // no reliable namespace identity makes every old positive unverifiable.
  const complete = (name, { registration, connector }) => !changed && statuses.complete &&
    (!connector || apps.complete) && !incomplete.has(registration) && !incomplete.has(name) && !incomplete.has(connector);
  for (const [name, row] of Object.entries(rows)) {
    if (changed && !row.denied) row.verified = 0;
    if (revoked.has(row.registration) || inaccessible.has(row.connector) ||
        (complete(name, row) && ready.has(row.registration) && !unmapped.has(row.registration) && !groups.has(name)))
      rows[name] = { registration: row.registration, connector: row.connector, denied: true };
  }
  const verified = Date.now();
  for (const [name, row] of groups) {
    const { registration, connector } = row;
    if (row.denied || (!row.tools.size && complete(name, row)) || revoked.has(registration) || inaccessible.has(connector)) {
      rows[name] = { registration, connector, denied: true };
      skipped++; continue;
    }
    if (!complete(name, row)) continue;
    const tools = [...row.tools.keys()].sort().map(key => row.tools.get(key));
    const fingerprint = digest([row.source, name, tools, config.mcpRouter.descriptions?.[name]]);
    const previous = rows[name];
    const facts = !previous?.denied && previous?.digest === fingerprint ? previous.facts : evidence(row.server, tools, row.restricted);
    rows[name] = { registration, connector, digest: fingerprint, facts, verified };
    updated++;
  }
  return { updated, skipped, changed, partial: changed || !!skipped || !statuses.complete || !apps.complete };
}

// Only this explicit operation asks for an independent inventory. A hook may
// join these summaries onto the current thread's keys, never add new keys.
export async function refreshMcp(config, cwd) {
  const client = await openClient(config, cwd);
  try {
    const effective = await client.readConfig(cwd);
    const { file, local } = await location(config, cwd);
    const scope = await scopeFor(local, effective, client);
    const cache = await load(file);
    const rows = cache?.scope === scope ? cache.rows : {};
    let snapshot = await refreshSnapshot(client, config, effective, rows);
    if (snapshot.changed) snapshot = await refreshSnapshot(client, config, effective, rows);
    await save(file, { scope, rows });
    const { updated, skipped, partial } = snapshot;
    return { updated, skipped, partial };
  } finally { client.close(); }
}
