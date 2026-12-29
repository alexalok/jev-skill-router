import { isAbsolute, resolve } from 'node:path';
import { fail, isObject } from './common.mjs';
import { mcpCatalog } from './mcp-catalog.mjs';
import { namespaceId, readMcpState } from './mcp-transcript.mjs';
import { acquire, cachedRecord, saveBlock } from './session-state.mjs';

const heading = '\n\n## Recommended MCP namespaces\n';
const guidance = "\nThese are recommended MCP namespaces. If they don't cover your task, use native tool discovery to search available tools by name and description.\n";
const none = '\n\nMCP tools are available, but none were identified as immediately useful. Use native tool discovery to search by name and description.\n';
const neutral = '\n\nMCP tools are available. Use native tool discovery to search by name and description.\n';
const fixedBytes = Buffer.byteLength(heading + guidance);
const score = value => Number.isFinite(value) && value >= 0 && value <= 1;

export function mcpSettings(options = {}, defaultThreshold) {
  const defaults = { enabled: false, initialMinRelevance: defaultThreshold, maxContextTokens: 512, descriptions: {} };
  if (!isObject(options) || Object.keys(options).some(key => !Object.hasOwn(defaults, key)))
    throw fail('SKILLS_CONFIG_INVALID');
  const settings = { ...defaults, ...options };
  const { enabled, initialMinRelevance, maxContextTokens, descriptions } = settings;
  if (typeof enabled !== 'boolean' || !score(initialMinRelevance) ||
      !Number.isSafeInteger(maxContextTokens) || maxContextTokens * 4 < fixedBytes ||
      !isObject(descriptions) || Object.entries(descriptions).some(([name, value]) =>
        !namespaceId.test(name) || typeof value !== 'string' || !value.trim() ||
        /[\p{Cc}\u2028\u2029]/u.test(value) || [...value].length > 120))
    throw fail('SKILLS_CONFIG_INVALID');
  return settings;
}

export async function openingCatalog(input, config, cwd, client, effective) {
  if (!config.mcpRouter?.enabled) return null;
  const state = await readMcpState(input);
  if (!state?.tools || !Object.keys(state.tools).length) return null;
  const catalog = await mcpCatalog({ config, cwd, input, tools: state.tools, client, effective, restore: false });
  return catalog?.eligibleCount ? { ...catalog, openingTurn: input.turn_id } : null;
}

// Count all delimiters in the MCP budget. An oversized suggestion must not
// crowd out a shorter one or leave the model with a partial description.
export function renderMcp(candidates, settings, noMatch = false) {
  let bytes = settings.maxContextTokens * 4 - fixedBytes;
  const selected = [], rows = [];
  const ranked = candidates.filter(item => score(item.probability) && item.probability >= settings.initialMinRelevance)
    .sort((a, b) => b.probability - a.probability || a.name.localeCompare(b.name));
  for (const { name, description, probability, digest } of ranked) {
    const row = '- ' + name + ': ' + description + '\n';
    const cost = Buffer.byteLength(row);
    if (cost > bytes) continue;
    rows.push(row);
    selected.push({ name, probability, digest });
    bytes -= cost;
  }
  const text = rows.length ? heading + rows.join('') + guidance : !ranked.length && noMatch ? none : neutral;
  return { text, selected };
}

export function openingMcp(catalog, scored, settings) {
  if (!catalog) return { text: '' };
  const complete = scored.length === catalog.eligibleCount && scored.every(item => score(item.probability));
  const { text, selected } = renderMcp(scored, settings, complete);
  return { text, saved: { version: 1, openingTurn: catalog.openingTurn, scope: catalog.scope, inventoryDigest: catalog.inventoryDigest,
    cutoff: settings.initialMinRelevance, outcome: text === none ? 'none' : selected.length ? 'selected' : 'incomplete',
    selected } };
}

function validSelection(value) {
  return value?.version === 1 && typeof value.openingTurn === 'string' && value.openingTurn &&
    typeof value.scope === 'string' && value.scope &&
    typeof value.inventoryDigest === 'string' && value.inventoryDigest && score(value.cutoff) &&
    ['none', 'incomplete', 'selected'].includes(value.outcome) && Array.isArray(value.selected) &&
    (value.outcome === 'selected') === !!value.selected.length &&
    value.selected.every(row => typeof row?.name === 'string' && namespaceId.test(row.name) &&
      score(row.probability) && row.probability >= value.cutoff && typeof row.digest === 'string' && row.digest) &&
    new Set(value.selected.map(row => row.name)).size === value.selected.length;
}

async function restoreRows(input, config, saved, tools) {
  if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd)) return '';
  const current = await mcpCatalog({ config, input, cwd: resolve(input.cwd), tools, restore: true, savedScope: saved.scope });
  if (!current?.eligibleCount || current.scope !== saved.scope) return '';

  const catalog = new Map(current.candidates.map(item => [item.name, item]));
  const valid = [];
  for (const { name, digest, probability } of saved.selected) {
    const candidate = catalog.get(name);
    if (candidate?.digest === digest) valid.push({ ...candidate, probability });
  }
  const noMatch = saved.outcome === 'none' && saved.cutoff === config.mcpRouter.initialMinRelevance &&
    current.inventoryDigest === saved.inventoryDigest && current.candidates.length === current.eligibleCount;
  return renderMcp(valid, config.mcpRouter, noMatch).text;
}

// Restore once per context window. The next prompt can supply a late snapshot
// but never supplies a new ranking task, even when the prompt is just "ok".
export async function restoreSession(input, config, path, record) {
  const compact = input.hook_event_name === 'SessionStart';
  const fallback = compact ? record.block : '';
  if (!validSelection(record.mcp) || (!compact && !record.mcp.pending)) return fallback;
  let release;
  try {
    release = await acquire(path, config.timeoutMs);
    if (!release) return '';
    const fresh = await cachedRecord(path);
    if (!fresh) return '';
    const saved = fresh.mcp;
    if (!validSelection(saved) || (!compact && !saved.pending)) return compact ? fresh.block : '';
    const state = config.mcpRouter?.enabled ? await readMcpState(input, saved.openingTurn) : null;
    if (compact && state?.window && state.window === saved.window) return '';
    let text = '';
    const sameWindow = state?.window && (compact || state.window === saved.window);
    if (sameWindow && state.tools)
      text = await restoreRows(input, config, saved, state.tools).catch(() => '');
    const pending = !!(compact && sameWindow && !state.tools);
    if (sameWindow || saved.pending)
      await saveBlock(path, fresh.block, { ...saved, window: sameWindow ? state.window : saved.window, pending }, fresh.mtimeMs);
    return (compact ? fresh.block : '') + text;
  } catch { return fallback; }
  finally { await release?.().catch(() => {}); }
}
