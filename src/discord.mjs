// Discord for crew.mjs, through Omega's native connector (createDiscordTools).
//
// Every call goes through an OmegaRuntime tool loop, so Omega's approval gate
// runs: discord_send_message is a destructive, high-risk tool, and the
// approveTool handler below approves it only for the configured channel. The
// delete tool is never created (allowDelete: false), and no other write tool is
// ever asked for. The "model" is a fixed provider that issues exactly the one
// call crew asked for: no LLM is involved and no Discord text is sent to one.
//
// The token lives only in the connector's closure: Omega sends it in the
// Authorization header and keeps it out of URLs, results and errors.
//
// Every method resolves {ok, content} or {ok: false, kind, status, error};
// nothing throws. kind: unauthorized (401), forbidden (403), not_found (404),
// rate_limited (429), unavailable (5xx, network, timeout), refused (approval),
// error (anything else).

import { createDiscordTools, OmegaRuntime, ProviderRegistry, ToolRegistry } from '@future-agi/omega-core';

export const SEND_TOOL = 'discord_send_message';
const PROVIDER_ID = 'night-crew-direct-call';

function kindOf(error, status) {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  if (status) return 'error';
  if (/did not complete|timed out|timeout|abort/i.test(error)) return 'unavailable';
  return 'error';
}

/**
 * options: token, channelId (the only channel a message may be sent to), fetch
 * (default globalThis.fetch), timeoutMs.
 */
export function createDiscord({ token, channelId, fetch, timeoutMs } = {}) {
  const tools = createDiscordTools({
    token,
    allowDelete: false,
    maxResults: 200,
    ...(fetch ? { fetch } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  if (tools.some((t) => t.name === 'discord_delete_message')) throw new Error('the Discord delete tool must not exist');
  const registry = new ToolRegistry({ validateInput: true });
  for (const t of tools) registry.register(t);

  /** Only discord_send_message to the configured channel is approved. */
  const approveTool = async (request) => {
    if (request.toolName === SEND_TOOL && request.arguments?.channelId === channelId) {
      return { approved: true, reviewerId: 'night-crew', reason: 'a crew post to its own channel' };
    }
    return { approved: false, reviewerId: 'night-crew', reason: `night crew only sends messages to channel ${channelId}` };
  };

  async function call(name, args) {
    // One fixed call per run: the first turn asks for it, the next one ends the run.
    const provider = {
      id: PROVIDER_ID,
      supports: ['text'],
      async generate(request) {
        if (request.messages.some((m) => m.role === 'tool' || m.toolCalls?.length)) return { content: 'done' };
        return { content: '', toolCalls: [{ id: 'crew-call', name, arguments: args }] };
      },
    };
    const providers = new ProviderRegistry();
    providers.register(provider);
    const runtime = new OmegaRuntime({ tools: registry, providers, approveTool });
    let result;
    try {
      const out = await runtime.run({ id: 'night-crew-discord', name: 'Night crew Discord', instructions: 'Make the one Discord call.', model: PROVIDER_ID, tools: [name] }, { input: 'call' });
      result = out.toolResults?.find((r) => r.name === name) ?? out.toolResults?.[0];
    } catch (err) {
      return { ok: false, kind: 'error', status: undefined, error: `${name}: ${err?.message ?? err}` };
    }
    if (!result) return { ok: false, kind: 'error', status: undefined, error: `${name}: no result` };
    if (result.ok) return { ok: true, content: result.content };
    const error = String(result.error ?? 'failed');
    if (result.metadata?.approval) return { ok: false, kind: 'refused', status: undefined, error };
    const status = Number(/HTTP (\d{3})/.exec(error)?.[1]) || undefined;
    return { ok: false, kind: kindOf(error, status), status, error };
  }

  return {
    /** The newest messages of the channel (Discord's order: newest first). */
    read: ({ limit = 25 } = {}) => call('discord_read_messages', { channelId, limit }),
    /** The channels of a server. */
    listChannels: (guildId) => call('discord_list_channels', { guildId }),
    /** Post `content` (1 to 2000 characters) to the channel. */
    send: (content, { to = channelId } = {}) => call(SEND_TOOL, { channelId: to, content }),
  };
}
