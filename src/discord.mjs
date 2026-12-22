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
// The connector has no permission data, so four read-only lookups for the
// Send Messages check (permissionTools below) are local Omega tools in the same
// registry and runtime: GET only, the token only in the Authorization header.
//
// Every method resolves {ok, content} or {ok: false, kind, status, error};
// nothing throws. kind: unauthorized (401), forbidden (403), not_found (404),
// rate_limited (429), unavailable (5xx, network, timeout), refused (approval),
// error (anything else).

import { createDiscordTools, DISCORD_API_BASE, OmegaRuntime, ProviderRegistry, tool, ToolRegistry } from '@future-agi/omega-core';

export const SEND_TOOL = 'discord_send_message';
const PROVIDER_ID = 'night-crew-direct-call';
const SNOWFLAKE = /^\d{5,25}$/;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Discord permission bits crew cares about. */
export const PERMISSIONS = Object.freeze({
  ADMINISTRATOR: 1n << 3n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  READ_MESSAGE_HISTORY: 1n << 16n,
});
const ALL_PERMISSIONS = (1n << 64n) - 1n;
const bits = (value) => {
  try {
    return BigInt(value ?? 0);
  } catch {
    return 0n;
  }
};

/**
 * The bot's permissions in one channel, the way Discord computes them: the
 * @everyone role (id = guild id) and the member's roles, ADMINISTRATOR grants
 * everything, then the channel's overwrites in order: @everyone, the member's
 * roles (all denies, then all allows), then the member itself.
 * roles: [{id, permissions}]; overwrites: [{id, type: 0 role | 1 member, allow, deny}].
 */
export function channelPermissions({ guildId, userId, memberRoles = [], roles = [], overwrites = [] }) {
  const roleBits = new Map(roles.map((r) => [String(r.id), bits(r.permissions)]));
  let perms = roleBits.get(String(guildId)) ?? 0n;
  for (const id of memberRoles) perms |= roleBits.get(String(id)) ?? 0n;
  if ((perms & PERMISSIONS.ADMINISTRATOR) !== 0n) return ALL_PERMISSIONS;
  const apply = (allow, deny) => {
    perms = (perms & ~deny) | allow;
  };
  const everyone = overwrites.find((o) => String(o.id) === String(guildId));
  if (everyone) apply(bits(everyone.allow), bits(everyone.deny));
  let allow = 0n;
  let deny = 0n;
  for (const o of overwrites) {
    if (Number(o.type) !== 0 || String(o.id) === String(guildId) || !memberRoles.map(String).includes(String(o.id))) continue;
    allow |= bits(o.allow);
    deny |= bits(o.deny);
  }
  apply(allow, deny);
  const own = overwrites.find((o) => Number(o.type) === 1 && String(o.id) === String(userId));
  if (own) apply(bits(own.allow), bits(own.deny));
  return perms;
}

/**
 * Read-only lookups the connector does not have (its channel records carry no
 * permissions): the bot user, a channel with its permission overwrites, a
 * member's roles, the server's roles. Local Omega tools in the same registry
 * and runtime as createDiscordTools; GET only, the token only in the
 * Authorization header, ids checked digit by digit, compact results.
 */
function permissionTools({ token, fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  async function get(name, apiPath) {
    const doFetch = fetch ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    let text;
    try {
      res = await doFetch(`${DISCORD_API_BASE}${apiPath}`, { method: 'GET', headers: { Authorization: `Bot ${token}` }, signal: controller.signal, redirect: 'manual' });
      text = await res.text();
    } catch {
      throw new Error(`Discord ${name} failed: the request did not complete.`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`Discord ${name} failed: HTTP ${res.status}.`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Discord ${name} failed: the response is not JSON.`);
    }
  }
  const id = (value, what) => {
    if (typeof value !== 'string' || !SNOWFLAKE.test(value)) throw new Error(`${what} must be a Discord id (digits only)`);
    return value;
  };
  const idProp = (description) => ({ type: 'string', description });
  const readOnly = (title) => ({ title, readOnly: true, idempotent: true, openWorld: true, risk: 'low' });
  return [
    tool({
      name: 'discord_get_bot_user',
      description: 'The bot user crew runs as: its id.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: readOnly('Get the Discord bot user'),
      execute: async () => {
        const me = await get('discord_get_bot_user', '/users/@me');
        return { id: String(me?.id ?? '') };
      },
    }),
    tool({
      name: 'discord_get_channel',
      description: 'One channel with its server and permission overwrites.',
      inputSchema: { type: 'object', properties: { channelId: idProp('The channel id.') }, required: ['channelId'], additionalProperties: false },
      annotations: readOnly('Get a Discord channel'),
      execute: async (input) => {
        const c = await get('discord_get_channel', `/channels/${id(input.channelId, 'channelId')}`);
        const overwrites = Array.isArray(c?.permission_overwrites) ? c.permission_overwrites : [];
        return {
          id: String(c?.id ?? ''),
          guildId: String(c?.guild_id ?? ''),
          name: String(c?.name ?? ''),
          permissionOverwrites: overwrites.map((o) => ({ id: String(o.id), type: Number(o.type), allow: String(o.allow ?? '0'), deny: String(o.deny ?? '0') })),
        };
      },
    }),
    tool({
      name: 'discord_get_member',
      description: "A server member's role ids.",
      inputSchema: { type: 'object', properties: { guildId: idProp('The server id.'), userId: idProp('The user id.') }, required: ['guildId', 'userId'], additionalProperties: false },
      annotations: readOnly('Get a Discord server member'),
      execute: async (input) => {
        const m = await get('discord_get_member', `/guilds/${id(input.guildId, 'guildId')}/members/${id(input.userId, 'userId')}`);
        return { roles: (Array.isArray(m?.roles) ? m.roles : []).map(String) };
      },
    }),
    tool({
      name: 'discord_list_roles',
      description: "The server's roles with their permissions.",
      inputSchema: { type: 'object', properties: { guildId: idProp('The server id.') }, required: ['guildId'], additionalProperties: false },
      annotations: readOnly('List Discord roles'),
      execute: async (input) => {
        const roles = await get('discord_list_roles', `/guilds/${id(input.guildId, 'guildId')}/roles`);
        return { roles: (Array.isArray(roles) ? roles : []).map((r) => ({ id: String(r.id), permissions: String(r.permissions ?? '0') })) };
      },
    }),
  ];
}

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
  for (const t of [...tools, ...permissionTools({ token, fetch, timeoutMs })]) registry.register(t);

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
    /** Read-only, for the permission check: the bot user, the channel, a member, the roles. */
    botUser: () => call('discord_get_bot_user', {}),
    getChannel: (id = channelId) => call('discord_get_channel', { channelId: id }),
    getMember: (guildId, userId) => call('discord_get_member', { guildId, userId }),
    listRoles: (guildId) => call('discord_list_roles', { guildId }),
  };
}
