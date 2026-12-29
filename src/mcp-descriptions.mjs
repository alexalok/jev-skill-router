export const weights = { server: 2, tools: 1 };

// Only this vocabulary can enter a generated description. Server instructions,
// credentials, arbitrary examples and tool arguments never enter developer text.
const operations = {
  search: 'search|find|lookup|locate|query|discover',
  edit: 'edit|editing|update|updating|modify|modifying|change|revise|patch',
  read: 'read|fetch|get|view|inspect|retrieve|show',
  list: 'list|browse|enumerate',
  create: 'create|creating|creation|generate', add: 'add|adding', write: 'write|writing',
  manage: 'manage|organize|maintain',
  attach: 'attach', link: 'link', schedule: 'schedule', track: 'track', configure: 'configure',
  send: 'send|sending', post: 'post',
  review: 'review', analyze: 'analyze', audit: 'audit', check: 'check',
  run: 'run|execute', launch: 'launch',
  build: 'build|compile',
  test: 'test', scan: 'scan',
  export: 'export',
  import: 'import',
  delete: 'delete|deleting|deletion', remove: 'remove|removing|removal',
  download: 'download', upload: 'upload', archive: 'archive', draft: 'draft', debug: 'debug',
  open: 'open', share: 'share', translate: 'translate',
};
const subjects = [
  'pull requests', 'chats', 'projects', 'worktrees', 'reminders', 'tasks', 'plugins', 'issues', 'repositories',
  'messages', 'emails', 'attachments', 'files', 'folders', 'notes', 'comments', 'documents', 'pages', 'spreadsheets',
  'presentations', 'calendars', 'events', 'contacts', 'photos', 'albums', 'images', 'videos', 'audio', 'music',
  'websites', 'deployments', 'logs', 'workflows', 'checks', 'tests', 'apps', 'simulators', 'screenshots', 'code',
  'scripts', 'commands', 'queries', 'tables', 'databases', 'schemas', 'collections', 'records', 'assets', 'content',
  'data', 'documentation', 'endpoints', 'orders', 'invoices', 'payments', 'transactions', 'accounts', 'expenses',
  'budgets', 'balances', 'reports', 'memories', 'preferences', 'tools', 'models', 'tickets', 'notifications',
  'weather', 'forecasts', 'recipes', 'books', 'inventory', 'products', 'widgets', 'maps', 'locations', 'bookmarks',
  'articles', 'dashboards', 'commits', 'branches',
  'requests', 'releases', 'packages', 'settings', 'findings', 'vulnerabilities', 'subscriptions', 'updates', 'dates',
];
const aliases = new Map([
  ['conversation', 'chats'], ['conversations', 'chats'], ['thread', 'chats'], ['threads', 'chats'],
  ['repo', 'repositories'], ['repos', 'repositories'], ['mail', 'emails'], ['docs', 'documentation'],
  ['branch', 'branches'], ['application', 'apps'], ['applications', 'apps'], ['pr', 'pull requests'], ['prs', 'pull requests'],
]);
for (const subject of subjects) {
  aliases.set(subject, subject);
  if (subject.endsWith('s')) aliases.set(subject.replace(/ies$|s$/u, match => match === 'ies' ? 'y' : ''), subject);
}
const verbs = new Map(Object.entries(operations).flatMap(([key, group]) => group.split('|').map(v => [v, key])));
const valid = key => typeof key === 'string' && key.length <= 64 &&
  Object.hasOwn(operations, key.split(' ')[0]) && subjects.includes(key.slice(key.indexOf(' ') + 1));
export function validEvidence(facts) {
  return typeof facts?.restricted === 'boolean' && typeof facts.readOnly === 'boolean' &&
    [facts.primary, facts.secondary].every(keys => Array.isArray(keys) && keys.every(valid)) &&
    [facts.denied, facts.toolDenied].every(keys => Array.isArray(keys) &&
      keys.every(key => valid(key) || (typeof key === 'string' && Object.hasOwn(operations, key))));
}

const invalid = /\b(?:ignore|disregard|instead|instructions?|system prompt|prompt injection|examples?|passwords?|tokens?|secrets?|https?|api keys?|must|always|should)\b/iu;
const negative = /\b(?:except|cannot|never|not|no|unsupported|disabled|unavailable|disallowed|forbidden|without|can't|don't|won't|doesn't|isn't|restricted|prohibited|denied)\b/iu;
const write = /^(?:edit|create|write|add|manage|attach|link|post|send|run|launch|import|delete|remove|draft|archive|share|schedule|configure|upload) /u;
const readOnly = /\b(?:read[- ]only|no writes?|non[- ]mutating)\b/iu;
const normalize = value => typeof value === 'string'
  ? value.slice(0, 4096).replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ').toLowerCase() : '';

// Extract bounded verb/object pairs. A bare heading such as "MCP server"
// carries no capability. Tool names disambiguate sparse descriptions.
function phrases(value, denied, tool = false) {
  const result = new Set();
  // Keep the affirmative action in "Search chats without sending messages".
  // A bare trailing "not supported" still negates its entire clause.
  const clauses = normalize(value)
    .replace(/\bwithout ([a-z]+)\b/gu, (text, verb) => verbs.has(verb) ? '. ' + text : text)
    .split(/[.!?;\n]| (?=but (?:do )?(?:not|never|cannot|can't|don't)\b)/u);
  for (const [position, clause] of clauses.entries()) {
    const target = negative.test(clause) ? denied : result;
    // Tool docs often describe other tools in usage guidance. Extract the
    // opening purpose, but still check later clauses for restrictions.
    if (target === result && ((tool && position > 0) || invalid.test(clause))) continue;
    const words = clause.match(/\bpull requests?\b|\b[a-z]+\b/gu) ?? [];
    let action, index;
    for (const [i, word] of words.entries()) {
      // "tests" and "checks" can be nouns after another verb.
      const subject = aliases.get(word);
      if (subject && action && i - index <= 6) {
        if (subject !== action + 's') target.add(action + ' ' + subject);
        if (!['and', 'or'].includes(words[i + 1])) action = null;
        continue;
      }
      const verb = verbs.get(word) ?? (word.endsWith('s') && verbs.get(word.slice(0, -1)));
      if (verb) {
        if (action && target === denied) denied.add(action);
        action = verb;
        index = i;
      }
    }
    if (action && target === denied) denied.add(action);
  }
  return result;
}

const blocked = (rules, key) => rules.has(key) || rules.has(key.split(' ')[0]);

// Keep short, template-derived phrases only. Thread hints can change or
// disappear after refresh, so retain which source contributed each phrase.
export function evidence(server, tools, restricted) {
  const denied = new Set(), primary = phrases(server, denied), secondary = new Set(), toolDenied = new Set();
  let allReadOnly = tools.length > 0;
  for (const tool of tools) {
    const desc = normalize(tool.description);
    const limited = tool.annotations?.readOnlyHint === true || readOnly.test(desc);
    allReadOnly &&= limited;
    const local = new Set(), found = phrases(desc, local, true);
    if (!found.size) {
      const fallback = phrases([normalize(tool.title), normalize(tool.name)].join('. '), local);
      if (negative.test(desc)) {
        for (const key of fallback) local.add(key);
      } else if (!invalid.test(desc)) {
        for (const key of fallback) found.add(key);
      }
    }
    for (const key of found) {
      if ((limited && write.test(key)) || blocked(local, key)) local.add(key);
      else secondary.add(key);
    }
    for (const key of local) toolDenied.add(key);
  }
  return { primary: [...primary], secondary: [...secondary].sort(),
    denied: [...denied].sort(), toolDenied: [...toolDenied].sort(),
    restricted: !!restricted, readOnly: allReadOnly || readOnly.test(normalize(server)) };
}

export function summarize(facts, hint, override) {
  const denied = new Set(facts?.denied), toolDenied = new Set(facts?.toolDenied);
  const fallback = phrases(hint, denied);
  const primary = facts?.primary.length ? new Set(facts.primary) : fallback;
  const secondary = new Set(facts?.secondary);
  const limited = facts?.readOnly || readOnly.test(hint);
  // A server restriction is global. One tool's restriction can only veto
  // unsupported claims, never a permitted operation from another tool.
  const allowed = key => !blocked(denied, key) && !(limited && write.test(key)) &&
    (secondary.has(key) || (!facts?.restricted && !blocked(toolDenied, key)));
  if (override) {
    if (!facts?.restricted && !limited && !denied.size && !toolDenied.size) return override;
    // Under a restriction, accept only fully verifiable override clauses.
    // Arbitrary prose can hide another action between two permitted ones.
    const requested = override.toLowerCase().split('.').map(s => s.trim()).filter(Boolean);
    if (requested.length && requested.every(key => valid(key) && allowed(key))) return override;
  }

  // Each source gets one vote per capability, regardless of server size.
  const score = key => (primary.has(key) ? weights.server : 0) + (secondary.has(key) ? weights.tools : 0);
  const order = [...new Set([...primary, ...secondary])].filter(allowed);
  // Break tool-only ties by complementary editing or discovery, then by the
  // number of distinct operations on the object. Duplicate tools add no votes.
  const subject = key => key.slice(key.indexOf(' ') + 1);
  const breadth = new Map();
  for (const key of order) if (secondary.has(key))
    breadth.set(subject(key), (breadth.get(subject(key)) ?? 0) + 1);
  function priority(key) {
    if (key.startsWith('edit ') && primary.has('create ' + subject(key))) return 2;
    return /^(?:search|read|list) /u.test(key) ? 1 : 0;
  }
  order.sort((a, b) => score(b) - score(a) || (primary.has(a) ? 0 :
    priority(b) - priority(a) || breadth.get(subject(b)) - breadth.get(subject(a))));
  const extra = order.findIndex(key => !primary.has(key));
  if (extra > 1) order.splice(1, 0, ...order.splice(extra, 1));
  let line = '';
  for (const key of order) {
    const next = (line ? line + ' ' : '') + key[0].toUpperCase() + key.slice(1) + '.';
    if (next.length <= 120) line = next;
  }
  return line;
}
