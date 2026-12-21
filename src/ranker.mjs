import { fail, isObject } from './common.mjs';

function scoreSchema(ids) {
  const properties = Object.fromEntries(ids.map(id => [id, { type: 'number', minimum: 0, maximum: 1 }]));
  return { type: 'object', additionalProperties: false, required: ['scores'], properties: {
    scores: { type: 'object', additionalProperties: false, required: ids, properties }
  } };
}

export function makeBatches(task, skills) {
  if (Buffer.byteLength(task) > 24000) throw fail('SKILLS_PROMPT_TOO_LARGE');
  const header = 'Task (data): ' + JSON.stringify(task) + '\nSkills (id | name | description):\n';
  const batches = [];
  let batch, bytes;
  for (const [index, { name, description }] of skills.entries()) {
    const line = `s${index} | ${JSON.stringify(name)} | ${JSON.stringify(description)}\n`;
    const size = Buffer.byteLength(line);
    if (!batch || bytes + size > 60000) {
      batch = { text: header, ids: [] }; bytes = Buffer.byteLength(header);
      if (bytes + size > 60000) throw fail('SKILLS_DESCRIPTION_TOO_LARGE');
      batches.push(batch);
    }
    batch.text += line; batch.ids.push('s' + index); bytes += size;
  }
  return batches;
}

function validate(output, ids) {
  const expected = ids.length;
  let body;
  try { body = JSON.parse(output); } catch { return { reason: 'json', expected }; }
  if (!isObject(body?.scores) || Object.keys(body).length !== 1) return { reason: 'shape', expected };
  const values = Object.entries(body.scores);
  if (values.some(([, n]) => !Number.isFinite(n) || n < 0 || n > 1))
    return { reason: 'range', expected, received: values.length };

  // JSON.parse collapses repeated keys. A flat numeric map has one colon
  // per entry plus the wrapper. Exclude colons inside quoted keys.
  const received = output.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length - 2;
  const duplicates = received - values.length;
  const missing = ids.filter(id => !Object.hasOwn(body.scores, id)).length;
  const unknown = values.length > expected - missing;
  const reason = duplicates ? 'duplicate' : unknown ? 'unknown' : missing ? 'missing' : null;
  return reason ? { reason, expected, received, missing, duplicates } : { values: new Map(values) };
}

async function scoreBatch({ text, ids }, client, settings, effective, failures) {
  const schema = scoreSchema(ids);
  // Reuse the client and its original timeout across both attempts.
  for (let attempt = 0; attempt < 2; attempt++) {
    let output;
    try {
      output = await client.structuredTurn(text, schema, settings, effective);
    } catch (error) {
      if (error.code !== 'SKILLS_RESPONSE_INVALID') throw error;
      failures.push({ reason: error.reason ?? 'protocol', expected: ids.length });
      if (!error.reason) throw error; // Malformed RPC closed the shared client.
      continue;
    }
    const result = validate(output, ids);
    if (result.values) return result.values;
    failures.push(result);
  }
  throw fail('SKILLS_RESPONSE_INVALID');
}

export async function rank(task, skills, client, settings, effective, threshold, failures = []) {
  const batches = makeBatches(task, skills), ranked = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(3, batches.length) }, async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      const values = await scoreBatch(batch, client, settings, effective, failures);
      for (const id of batch.ids) {
        const probability = values.get(id);
        if (probability >= threshold) ranked.push({ ...skills[Number(id.slice(1))], probability });
      }
    }
  });
  try { await Promise.all(workers); }
  catch (error) { next = batches.length; client.close(); await Promise.allSettled(workers); throw error; }
  return ranked.sort((a, b) => b.probability - a.probability || a.path.localeCompare(b.path));
}
