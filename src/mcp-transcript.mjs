import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isObject } from './common.mjs';

const headerLimit = 256 * 1024;
const tailLimit = 16 * 1024 * 1024;
export const namespaceId = /^mcp__[A-Za-z0-9_-]+$/u;

// Large rollouts can contain embedded tool results. Read the session header
// and a bounded suffix, never trusting a delta without its own full baseline.
async function readRegion(file, start, length) {
  const buffer = Buffer.alloc(length);
  for (let i = 0; i < length;) {
    const { bytesRead } = await file.read(buffer, i, length - i, start + i);
    if (!bytesRead) throw new Error('Transcript changed during read');
    i += bytesRead;
  }
  return buffer.toString('utf8');
}

function updateTools(tools, patch) {
  if (patch === null) return {};
  if (!isObject(patch)) throw new Error('Invalid namespace snapshot');
  for (const [name, value] of Object.entries(patch)) {
    if (!name.startsWith('mcp__') || name === 'mcp__skill_router') continue;
    if (!namespaceId.test(name) || (value !== null && typeof value !== 'string'))
      throw new Error('Invalid namespace entry');
    if (value === null) delete tools[name];
    // Codex reserves a leading space for display markers such as
    // " (listed by name)" and " (omitted from the names-only hint)".
    else tools[name] = value.startsWith(' ') ? '' : value;
  }
  return tools;
}

export async function readMcpState(input, openingTurn) {
  const { transcript_path: path, session_id: session, turn_id: turn } = input;
  const compact = input.hook_event_name === 'SessionStart' && input.source === 'compact';
  if (typeof path !== 'string' || !isAbsolute(path) || typeof session !== 'string' || !session ||
      (!compact && (typeof turn !== 'string' || !turn))) return null;

  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    const size = stat.size, offset = Math.max(0, size - tailLimit);
    const tail = await readRegion(file, offset, size - offset);
    const header = offset ? await readRegion(file, 0, headerLimit) : tail;
    const first = header.indexOf('\n');
    if (first < 0 || first > headerLimit) return null;
    const { type, payload: meta } = JSON.parse(header.slice(0, first));
    if (type !== 'session_meta' || (meta?.session_id ?? meta?.id) !== session ||
        (meta.id ?? meta.session_id) !== (input.agent_id ?? session)) return null;

    let tools = null, window = null, context, activeTurn, number = -1;
    // Ignore inherited checkpoints, including compactions from before a fork.
    // Restore must anchor to the child's original prompt even on a later turn.
    let inherited = meta.forked_from_id || meta.history_base;
    const anchor = openingTurn ?? (!compact && turn);
    for (const line of tail.slice(tail.indexOf('\n') + 1).split('\n')) {
      if (!line) continue;
      const { type, payload } = JSON.parse(line);
      if (type === 'session_meta') return null;
      const started = type === 'event_msg' && payload?.type === 'task_started';
      if (inherited) {
        if (!started || !anchor || payload.turn_id !== anchor) continue;
        inherited = false;
      }
      if (started) {
        activeTurn = payload.turn_id;
        context = undefined;
      } else if (type === 'compacted') {
        const { window_id: id, window_number: index } = payload;
        if (typeof id === 'string' && id) window = 'id:' + id;
        else if (Number.isSafeInteger(index) && index > number) window = 'number:' + index;
        else return null;
        if (Number.isSafeInteger(index)) number = index;
        tools = null;
        context = undefined;
      } else if (type === 'turn_context') {
        context = payload.turn_id;
      } else if (type === 'world_state') {
        if (typeof payload.full !== 'boolean' || !isObject(payload.state)) return null;
        if (payload.full) tools = {};
        if (tools && Object.hasOwn(payload.state, 'tools')) tools = updateTools(tools, payload.state.tools);
      }
    }
    if (compact ? !window : context !== turn || (activeTurn && activeTurn !== turn) || !tools) return null;
    return { window, tools };
  } catch { return null; }
  finally { await file?.close().catch(() => {}); }
}
