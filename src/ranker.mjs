import { fail, isObject } from './common.mjs';

function scoreSchema(ids) {
  const properties = Object.fromEntries(ids.map(id => [id, { type: 'number', minimum: 0, maximum: 1 }]));
  return { type: 'object', additionalProperties: false, required: ['scores'], properties: {
    scores: { type: 'object', additionalProperties: false, required: ids, properties }
  } };
}

const batchLimit = 60000;
const lineFor = (id, { name, description }) => `${id} | ${JSON.stringify(name)} | ${JSON.stringify(description)}\n`;

export function makeBatches(task, skills, candidates = []) {
  if (Buffer.byteLength(task) > 24000) throw fail('SKILLS_PROMPT_TOO_LARGE');
  const header = 'Task (data): ' + JSON.stringify(task) + '\nSkills (id | name | description):\n';
  const batches = [];
  let batch, bytes;
  for (const [index, skill] of skills.entries()) {
    const line = lineFor('s' + index, skill);
    const size = Buffer.byteLength(line);
    if (!batch || bytes + size > batchLimit) {
      batch = { text: header, ids: [] }; bytes = Buffer.byteLength(header);
      if (bytes + size > batchLimit) throw fail('SKILLS_DESCRIPTION_TOO_LARGE');
      batches.push(batch);
    }
    batch.text += line; batch.ids.push('s' + index); bytes += size;
  }
  // Fill spare capacity only after all skill batches are fixed. An oversized
  // namespace cannot displace a skill or prevent a later, shorter row fitting.
  if (!batches.length || !candidates.length) return batches;
  const heading = 'MCP namespaces (id | name | description):\n';
  const available = batches.map(b => batchLimit - Buffer.byteLength(b.text + heading));
  for (const [index, candidate] of candidates.entries()) {
    const id = 'm' + index, line = lineFor(id, candidate), size = Buffer.byteLength(line);
    const slot = available.findIndex(room => room >= size);
    if (slot < 0) continue;
    const target = batches[slot];
    if (!target.mcpIds) { target.text += heading; target.mcpIds = []; }
    target.text += line; target.mcpIds.push(id); available[slot] -= size;
  }
  return batches;
}

const validScore = n => Number.isFinite(n) && n >= 0 && n <= 1;
const mcpId = id => /^m\d+$/u.test(id);

// JSON.parse collapses repeated keys. Count only wrapper and score keys,
// ignoring strings and nested objects inside a malformed MCP value.
function keyCounts(output, joint) {
  const mcps = new Map();
  let depth = 0, received = -1; // Discount one "scores" wrapper.
  for (const [token] of output.matchAll(/[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/gu)) {
    if (token === '{') depth++;
    else if (token === '}') depth--;
    else if (depth <= 2 && token.endsWith(':')) {
      const key = joint && depth === 2 && JSON.parse(token.slice(0, -1));
      if (key && mcpId(key)) mcps.set(key, (mcps.get(key) ?? 0) + 1);
      else received++;
    }
  }
  return { received, mcps };
}

function validate(output, ids, mcpIds) {
  const expected = ids.length;
  let body;
  try { body = JSON.parse(output); } catch { return { reason: 'json', expected }; }
  if (!isObject(body?.scores) || Object.keys(body).length !== 1) return { reason: 'shape', expected };
  const values = Object.entries(body.scores).filter(([id]) => !mcpIds.length || !mcpId(id));
  if (values.some(([, n]) => !validScore(n)))
    return { reason: 'range', expected, received: values.length };

  const { received, mcps } = keyCounts(output, mcpIds.length > 0);
  const duplicates = received - values.length;
  const missing = ids.filter(id => !Object.hasOwn(body.scores, id)).length;
  const unknown = values.length > expected - missing;
  const reason = duplicates ? 'duplicate' : unknown ? 'unknown' : missing ? 'missing' : null;
  if (reason) return { reason, expected, received, missing, duplicates };

  // Only skill errors trigger a retry. Missing/invalid MCP scores fall back
  // locally without discarding valid results or accepting unexpected IDs.
  const scores = new Map(values);
  for (const id of mcpIds) {
    if (mcps.get(id) === 1 && validScore(body.scores[id])) scores.set(id, body.scores[id]);
  }
  return { values: scores };
}

async function scoreBatch({ text, ids, mcpIds = [] }, client, settings, effective, failures) {
  const schema = scoreSchema([...ids, ...mcpIds]);
  // Reuse the client and its original timeout across both attempts.
  for (let attempt = 0; attempt < 2; attempt++) {
    let output;
    try {
      output = await client.structuredTurn(text, schema, settings, effective, mcpIds.length > 0);
    } catch (error) {
      if (error.code !== 'SKILLS_RESPONSE_INVALID') throw error;
      failures.push({ reason: error.reason ?? 'protocol', expected: ids.length });
      if (!error.reason) throw error; // Malformed RPC closed the shared client.
      continue;
    }
    const result = validate(output, ids, mcpIds);
    if (result.values) return result.values;
    failures.push(result);
  }
  throw fail('SKILLS_RESPONSE_INVALID');
}

export async function rank(task, skills, client, settings, effective, threshold, failures = []) {
  return (await rankOpening(task, skills, client, settings, effective, threshold, failures)).skills;
}

// For rows without a helper score, prefer explicit namespace mentions or
// two distinct matching terms. A one-term task only needs a single match.
const commonWords = new Set('the and that this with from for into please can you use my find search list show'.split(' '));
function terms(text) {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter(w => w.length > 1 && !commonWords.has(w)));
}
function localScore(task, { name, description }) {
  const label = terms(name.replace(/^mcp__(?:codex_apps__)?/u, ''));
  if (label.size && [...label].every(term => task.has(term))) return 1;
  const overlap = [...terms(description)].filter(term => task.has(term)).length;
  return Math.min(1, overlap / Math.max(1, Math.min(task.size, 2)));
}

export async function rankOpening(task, skills, client, settings, effective, threshold, failures = [], candidates = []) {
  const batches = makeBatches(task, skills, candidates), ranked = [], scores = new Map();
  let next = 0;
  const workers = Array.from({ length: Math.min(3, batches.length) }, async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      const values = await scoreBatch(batch, client, settings, effective, failures);
      for (const id of batch.mcpIds ?? []) if (values.has(id)) scores.set(id, values.get(id));
      for (const id of batch.ids) {
        const probability = values.get(id);
        if (probability >= threshold) ranked.push({ ...skills[Number(id.slice(1))], probability });
      }
    }
  });
  try { await Promise.all(workers); }
  catch (error) { next = batches.length; client.close(); await Promise.allSettled(workers); throw error; }
  const words = candidates.length && terms(task);
  const mcps = candidates.map((candidate, i) => ({
    ...candidate, probability: scores.get('m' + i) ?? localScore(words, candidate)
  }));
  ranked.sort((a, b) => b.probability - a.probability || a.path.localeCompare(b.path));
  mcps.sort((a, b) => b.probability - a.probability || a.name.localeCompare(b.name));
  return { skills: ranked, mcps };
}
