// Agent Maker for Buzz (agentmaker.host). Copyright 2026 the buzz-agent-maker authors. Apache-2.0 (see LICENSE).
// The member-mention relay below follows the pattern of Black 4's Buzz plugins (joeyblack4/black4-buzz,
// plugins/black4, "member mentions"), Apache-2.0; see NOTICE.
//
// Buzz lets only the computer holding an agent's key change that agent. Install this plugin in the Buzz of the
// computer that hosts your shared agents, and the community's admins, owners and named editors can make and change those agents from their
// own Buzz by asking one agent, the Agent Maker:
// - Only community admins, owners and roster members named as editors wake the Agent Maker, and only the Agent
//   Maker may use the maker tools.
// - Nothing changes until the person who asked replies "confirm <code>" in the same thread. The plugin reads that
//   reply from the relay itself; the model's word is never enough.
// - Agents are made, saved and deleted through Buzz's own agents service on this computer.
// - Buzz starts an agent's turn only for its owner's mentions; this plugin also wakes each made agent for the
//   people its wake list names (or any member), as recorded in the host's wake.json.
// - Optional MCP slot: give config.mcp.url and every agent here gets mcp_tools and mcp_call against that server,
//   with a bearer key read at call time by the host's mcp-key command (from an environment variable; never stored).
// Plain JS for Buzz plugin API v1: no build, no imports.
export const inject = ["agents", "host", "relay"];

const CONFIG_FILE = "~/.buzz-agent-maker/config.json";
const WAKE_FILE = "~/.buzz-agent-maker/wake.json";
const ROSTER_KIND = 13534;
const HEX64 = /^[0-9a-f]{64}$/;
const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];
const PROPOSAL_TTL_S = 30 * 60;
const CACHE_MS = 30 * 1000;
const QUOTE_LIMIT = 4000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const HOST_NOTE_MARK = "\n\n---\nHost notes (added by the Agent Maker)";

export function threadRoot(event) {
  const tags = event?.tags ?? [];
  const root = tags.find((t) => t[0] === "e" && t[3] === "root")?.[1] ?? tags.find((t) => t[0] === "e" && t[3] === "reply")?.[1];
  return HEX64.test(String(root ?? "").toLowerCase()) ? root.toLowerCase() : event?.id;
}

/** Roles from the relay-signed roster event (["member", pubkey, role] tags); null if not signed by the relay. */
export function rosterRoles(event, relayAuthor) {
  if (!event || event.kind !== ROSTER_KIND || !relayAuthor || event.pubkey !== relayAuthor) return null;
  const roles = new Map();
  for (const [name, pubkey, role] of event.tags ?? []) {
    if (name !== "member" || !HEX64.test(String(pubkey)) || roles.has(pubkey)) continue;
    roles.set(pubkey, ["owner", "admin"].includes(role) ? role : "member");
  }
  return roles;
}

export function mayChange(role, pubkey, editors) {
  if (role === "admin" || role === "owner") return role;
  if (!role || typeof pubkey !== "string" || !HEX64.test(pubkey.toLowerCase()) || !Array.isArray(editors)) return "";
  return editors.some((entry) => {
    const key = typeof entry === "string" ? entry : entry?.pubkey;
    return typeof key === "string" && key.toLowerCase() === pubkey.toLowerCase();
  }) ? "editor" : "";
}

/** "" when `event` is the asker's confirmation of `proposal`, else why not. */
export function confirms(event, proposal, nowS = Math.floor(Date.now() / 1000)) {
  if (!event || !proposal || event.kind !== 9) return "That message is not a chat message.";
  if (event.pubkey !== proposal.asker) return "Only the person who asked can confirm it.";
  if (!new RegExp(`\\bconfirm\\s+${proposal.code}\\b`, "i").test(String(event.content ?? ""))) return `That message does not say "confirm ${proposal.code}".`;
  if ((event.created_at ?? 0) < proposal.at) return "That confirmation is older than the proposal.";
  if (threadRoot(event) !== proposal.root) return "The confirmation must be in the thread where the change was asked for.";
  if (nowS - proposal.at > PROPOSAL_TTL_S) return "The proposal expired (30 minutes): ask again.";
  return "";
}

export function withHostNote(text, name, note) {
  const own = String(text ?? "").split(HOST_NOTE_MARK)[0].trim();
  const body = String(note || "you are {name}, an agent hosted on this computer. Answer in text, in the thread you were asked in.").replaceAll("{name}", name);
  return `${own}${HOST_NOTE_MARK}: ${body}`;
}
const ownText = (instructions) => String(instructions ?? "").split(HOST_NOTE_MARK)[0].trim();

export function resolvePeople(names, members) {
  const out = [];
  for (const raw of names) {
    const spec = String(raw ?? "").trim();
    if (!spec) continue;
    if (HEX64.test(spec.toLowerCase())) {
      const pk = spec.toLowerCase();
      const m = members.find((x) => x.pubkey === pk);
      if (!m) throw new Error(`${pk.slice(0, 8)}... is not a member of this community.`);
      out.push({ pubkey: pk, name: m.name || pk.slice(0, 8) });
      continue;
    }
    const low = spec.toLowerCase();
    let hits = members.filter((m) => (m.name ?? "").toLowerCase() === low);
    if (!hits.length) hits = members.filter((m) => (m.name ?? "").toLowerCase().startsWith(low));
    if (hits.length !== 1) throw new Error(`"${spec}" matches ${hits.length} community members; use their full Buzz name.`);
    out.push({ pubkey: hits[0].pubkey, name: hits[0].name });
  }
  return [...new Map(out.map((p) => [p.pubkey, p])).values()];
}

/** Whether `author` may wake agent `pubkey` under wake.json (`{ agents: { <pubkey>: { wake: "community" } | { members: [...] } } }`). */
export function mayWake(wake, pubkey, author) {
  const rule = wake?.agents?.[pubkey];
  if (!rule || rule.paused) return false;
  if (rule.wake === "community") return true;
  return (rule.members ?? []).some((m) => String(m?.pubkey ?? m).toLowerCase() === author);
}

const describeWake = (w) => (!w ? "nobody but its owner" : w.mode === "community" ? "any community member" : (w.people ?? []).map((p) => p.name).join(", ") || "nobody but its owner");
const wakeOf = (rule) => (!rule ? undefined : rule.wake === "community" ? { mode: "community" } : { mode: "people", people: (rule.members ?? []).map((m) => ({ name: m.name, pubkey: m.pubkey })) });

export function apply(ctx) {
  const decoder = new TextDecoder();
  const pending = new Map();
  const seen = new Set();
  const startedAt = Math.floor(Date.now() / 1000);
  let config = { at: 0, value: {} };
  let wakeCache = { at: 0, value: { agents: {} } };
  let roster = { at: 0, key: "", value: null };
  let bootstrapping = false;
  let seq = 0;

  const readJson = async (path) => {
    try {
      return JSON.parse(decoder.decode(await ctx.host.readFile(path)));
    } catch {
      return undefined;
    }
  };
  const settings = async () => {
    if (Date.now() - config.at < 15000) return config.value;
    config = { at: Date.now(), value: (await readJson(CONFIG_FILE)) ?? {} };
    return config.value;
  };
  const wakeRules = async (fresh = false) => {
    if (!fresh && Date.now() - wakeCache.at < CACHE_MS) return wakeCache.value;
    wakeCache = { at: Date.now(), value: (await readJson(WAKE_FILE)) ?? { agents: {} } };
    return wakeCache.value;
  };
  const hostOp = async (request) => {
    const out = await ctx.host.runCommand("maker-host", JSON.stringify(request));
    let reply;
    try {
      reply = JSON.parse(String(out ?? ""));
    } catch {
      throw new Error(`The host step '${request.op}' gave no answer.`);
    }
    if (!reply.ok) throw new Error(`The host step '${request.op}' failed: ${reply.error ?? "unknown"}`);
    config.at = 0;
    wakeCache.at = 0;
    return reply;
  };
  const connection = () => {
    const c = ctx.relay.snapshot();
    if (c?.status !== "ready" || !c.session || !c.viewer) throw new Error("This Buzz is not connected to the community right now.");
    return c;
  };
  const hostAgents = () => {
    const c = connection();
    return (ctx.agents.snapshot?.().running ?? []).filter((a) => a.owner === c.viewer && !a.deleting);
  };
  const makerOf = async () => {
    const s = await settings();
    const agents = hostAgents();
    return agents.find((a) => s.makerPubkey && a.pubkey === s.makerPubkey) ?? agents.find((a) => a.name === (s.makerName ?? "Agent Maker"));
  };
  const roles = async () => {
    const c = connection();
    const key = `${c.scope}:${c.generation}`;
    if (roster.key === key && Date.now() - roster.at < CACHE_MS && roster.value) return roster.value;
    let value = null;
    try {
      const events = await c.session.read([{ kinds: [ROSTER_KIND], authors: [c.session.relayAuthor], limit: 1 }], { fresh: true });
      value = rosterRoles([...events].sort((a, b) => b.created_at - a.created_at)[0], c.session.relayAuthor);
    } catch (error) {
      console.warn(`[agentmaker] roster read failed: ${error?.message ?? error}`);
    }
    if (!value) value = new Map(((await settings()).admins ?? []).filter((pk) => HEX64.test(pk)).map((pk) => [pk, "admin"]));
    roster = { at: Date.now(), key, value };
    return value;
  };
  const nameOf = (session, pubkey) => {
    try {
      const p = session.profiles?.snapshot?.().get(pubkey);
      return p?.display_name || p?.displayName || p?.name || pubkey.slice(0, 8);
    } catch {
      return pubkey.slice(0, 8);
    }
  };
  const members = async () => {
    const c = connection();
    const all = [...(await roles()).keys()];
    try {
      await c.session.profiles?.ensure?.(all);
    } catch {}
    return all.map((pubkey) => ({ pubkey, name: nameOf(c.session, pubkey) }));
  };
  const readEvent = async (id) => {
    if (!HEX64.test(String(id ?? "").toLowerCase())) throw new Error("Give the message id from your wake note (64 hex).");
    const events = await connection().session.read([{ ids: [id.toLowerCase()], limit: 1 }], { fresh: true });
    const event = events.find((e) => e.id === id.toLowerCase());
    if (!event) throw new Error("That message was not found on the community relay.");
    return event;
  };
  const requireMaker = async (client) => {
    const maker = await makerOf();
    const caller = (ctx.agents.snapshot?.().running ?? []).find((a) => a.key === client?.key);
    if (!maker || !caller || caller.pubkey !== maker.pubkey) throw new Error("Only the Agent Maker may use the maker tools.");
    return maker;
  };
  const findAgent = (spec, maker, includeMaker = false) => {
    const low = String(spec ?? "").trim().toLowerCase();
    if (!low) throw new Error("Give the agent name or pubkey.");
    const hit = hostAgents().filter((a) => (includeMaker || a.pubkey !== maker.pubkey) && (a.pubkey === low || (low.length >= 8 && a.pubkey.startsWith(low)) || a.name.toLowerCase() === low));
    if (hit.length !== 1) throw new Error(`"${spec}" matches ${hit.length} of this host's agents (the Agent Maker itself is changed only on the host).`);
    return hit[0];
  };
  const newCode = () => {
    const bytes = new Uint8Array(5);
    crypto.getRandomValues(bytes);
    return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  };
  const modelOk = async (model) => {
    const pattern = (await settings()).models ?? "^(opus|sonnet|haiku)$";
    return new RegExp(pattern).test(model);
  };

  // ---- maker tools -------------------------------------------------------------------------------
  const agentRow = (a, maker, rules, limit) => ({
    name: a.name,
    pubkey: a.pubkey,
    type: a.type,
    model: a.config?.model ?? "",
    effort: a.config?.effort ?? "",
    instructions: limit ? ownText(a.config?.instructions).slice(0, limit) : String(a.config?.instructions ?? ""),
    wake: a.pubkey === maker.pubkey ? "community owners, admins and named editors (this is the Agent Maker)" : rules.agents?.[a.pubkey]?.paused ? "paused: nobody but its owner" : describeWake(wakeOf(rules.agents?.[a.pubkey])),
  });
  ctx.agents.addTool({
    name: "maker_list",
    description: "Agent Maker only: list this host's agents with their settings (model, effort, instructions, who may wake them, paused).",
    inputSchema: { type: "object", properties: {} },
    call: async (client) => {
      const maker = await requireMaker(client);
      const rules = await wakeRules(true);
      return JSON.stringify({
        agents: hostAgents().map((a) => agentRow(a, maker, rules, 1500)),
      });
    },
  });

  ctx.agents.addTool({
    name: "maker_describe",
    description: "Agent Maker only: explain a hosted agent's instructions, settings, wake rules, tools and how to change it. Read only.",
    inputSchema: { type: "object", properties: { agent: { type: "string" } }, required: ["agent"] },
    call: async (client, context, args) => {
      const maker = await requireMaker(client);
      const a = findAgent(args.agent, maker, true);
      const rules = await wakeRules(true);
      const isMaker = a.pubkey === maker.pubkey;
      return JSON.stringify({
        ...agentRow(a, maker, rules),
        paused: !isMaker && Boolean(rules.agents?.[a.pubkey]?.paused),
        buzzTools: isMaker
          ? ["ToolSearch", "maker_list", "maker_describe", "maker_propose", "maker_apply", "send", "reply_in_subthread", "member_add", "member_list", "channel_list"]
          : ["ToolSearch", "mcp_tools", "mcp_call", "send", "reply_in_subthread"],
        cannot: isMaker ? "No shell, files or web. It cannot change itself and changes other agents only after the asker confirms." : "No shell, files or web. It cannot change itself or other agents.",
        howToChange: isMaker ? "Change the Agent Maker on the host. With syncInstructions enabled, its instructions follow maker-instructions.md in the config folder." : "Ask the Agent Maker in chat to edit its name, instructions, model, effort or who may wake it, or to pause, resume or retire it. Confirm the proposal code in the same thread. The host logs the change and how to undo it.",
      });
    },
  });

  ctx.agents.addTool({
    name: "maker_propose",
    description: "Agent Maker only: draft a change asked for by an admin, owner or named editor (create, edit, pause, resume, retire). Nothing changes: it returns the change and a code the asker must confirm in this thread. Pass the asker's message id from your wake note as request_message.",
    inputSchema: {
      type: "object",
      properties: {
        request_message: { type: "string", description: "The id of the asker's message (64 hex, from your wake note)." },
        action: { type: "string", enum: ["create", "edit", "pause", "resume", "retire"] },
        agent: { type: "string", description: "edit, pause, resume, retire: the agent's name or pubkey." },
        name: { type: "string", description: "create: the new agent's name; edit: a new name." },
        instructions: { type: "string", description: "Its instructions, in full." },
        model: { type: "string", description: "A model this host's agent type offers (config.models lists the allowed pattern)." },
        effort: { type: "string", description: "low, medium, high or xhigh." },
        wake: { description: '"community" (any member), "admins" (today\'s admins, as a fixed list) or members\' names.', anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
      },
      required: ["request_message", "action"],
    },
    call: async (client, context, args) => {
      const maker = await requireMaker(client);
      const s = await settings();
      const c = connection();
      const request = await readEvent(args.request_message);
      const role = (await roles()).get(request.pubkey);
      if (request.kind !== 9 || !(request.tags ?? []).some((t) => t[0] === "p" && t[1] === maker.pubkey)) throw new Error("request_message must be the message that @mentioned you.");
      if (!mayChange(role, request.pubkey, s.editors)) throw new Error("Only community admins, owners and named editors may change this host's agents.");
      const askerName = nameOf(c.session, request.pubkey);
      const action = String(args.action ?? "");
      const rules = await wakeRules(true);
      const lines = [];
      const change = { action };
      let wake;
      if (args.wake !== undefined) {
        const w = args.wake;
        const word = typeof w === "string" ? w.trim().toLowerCase() : "";
        if (["community", "everyone", "anyone"].includes(word)) wake = { mode: "community" };
        else if (word === "admins") {
          const r = await roles();
          wake = { mode: "people", people: (await members()).filter((m) => ["admin", "owner"].includes(r.get(m.pubkey))) };
        } else wake = { mode: "people", people: resolvePeople(Array.isArray(w) ? w : String(w).split(","), await members()) };
      }
      const model = args.model === undefined ? undefined : String(args.model).trim();
      if (model !== undefined && !(await modelOk(model))) throw new Error("That model is not offered on this host.");
      const effort = args.effort === undefined ? undefined : String(args.effort).trim().toLowerCase();
      if (effort !== undefined && !EFFORTS.includes(effort)) throw new Error("effort must be low, medium, high or xhigh.");
      const instructions = args.instructions === undefined ? undefined : String(args.instructions).trim();
      if (instructions !== undefined && (!instructions || instructions.length > 18000)) throw new Error("instructions must be 1 to 18000 characters.");
      const nameOk = (n) => /^[A-Za-z0-9][A-Za-z0-9 .:_()-]{0,47}$/.test(n);

      if (action === "create") {
        const name = String(args.name ?? "").trim();
        if (!nameOk(name)) throw new Error("name: up to 48 letters, digits, spaces and . : _ ( ) -");
        if (hostAgents().some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new Error(`This host already has an agent named ${name}.`);
        if (!instructions) throw new Error("instructions: say what the agent does.");
        if (!wake) throw new Error('wake: say who may wake it ("community", "admins" or members\' names).');
        Object.assign(change, { name, instructions, model: model ?? s.defaultModel ?? "opus", effort: effort ?? s.defaultEffort ?? "high", wake });
        lines.push(`Make a new agent "${name}" (${s.agentType}), model ${change.model}, effort ${change.effort}.`);
        lines.push(`Who may wake it: ${describeWake(wake)}.`);
        lines.push(`Instructions (${instructions.length} characters): ${instructions.slice(0, 600)}${instructions.length > 600 ? " ..." : ""}`);
      } else {
        const target = findAgent(args.agent, maker);
        const rule = rules.agents?.[target.pubkey];
        Object.assign(change, { pubkey: target.pubkey, name: target.name });
        if (action === "edit") {
          const was = target.config ?? {};
          const newName = args.name === undefined ? undefined : String(args.name).trim();
          if (newName !== undefined && !nameOk(newName)) throw new Error("name: up to 48 letters, digits, spaces and . : _ ( ) -");
          if (newName && newName !== target.name) {
            if (hostAgents().some((a) => a.name.toLowerCase() === newName.toLowerCase())) throw new Error(`This host already has an agent named ${newName}.`);
            change.rename = newName;
            lines.push(`Name: ${target.name} -> ${newName}.`);
          }
          if (instructions !== undefined) { change.instructions = instructions; lines.push(`Instructions: replaced (${instructions.length} characters): ${instructions.slice(0, 600)}`); }
          if (model !== undefined && model !== was.model) { change.model = model; lines.push(`Model: ${was.model || "default"} -> ${model}.`); }
          if (effort !== undefined && effort !== (was.effort ?? "")) { change.effort = effort; lines.push(`Effort: ${was.effort || "default"} -> ${effort || "default"}.`); }
          if (wake) {
            if (rule?.paused) throw new Error(`${target.name} is paused: resume it first.`);
            change.wake = wake;
            lines.push(`Who may wake it: ${describeWake(wakeOf(rule))} -> ${describeWake(wake)}.`);
          }
          if (!lines.length) throw new Error("Nothing to change: give at least one new value.");
        } else if (action === "pause") {
          if (rule?.paused) throw new Error(`${target.name} is already paused.`);
          lines.push(`Pause ${target.name}: nobody but its owner can wake it until resumed.`);
        } else if (action === "resume") {
          if (!rule?.paused) throw new Error(`${target.name} is not paused.`);
          lines.push(`Resume ${target.name}: ${describeWake(wakeOf(rule))} may wake it again.`);
        } else if (action === "retire") {
          lines.push(`Retire ${target.name}: Buzz deletes it (it leaves its channels; its key is deleted). Its settings are saved on the host so it can be made again as a new agent.`);
        } else throw new Error("action must be create, edit, pause, resume or retire.");
      }
      for (const [code, p] of pending) if (Math.floor(Date.now() / 1000) - p.at > PROPOSAL_TTL_S) pending.delete(code);
      const code = newCode();
      pending.set(code, { code, asker: request.pubkey, askerName, root: threadRoot(request), channel: context?.channel, at: request.created_at, change });
      return [`Proposed change ${code}, for ${askerName}:`, ...lines.map((l) => `- ${l}`), `Nothing has changed yet. Ask ${askerName} to reply in this thread by mentioning ${maker.name}, followed by: confirm ${code}. Do not write the mention yourself (Buzz refuses a self-mention); if it is too long for everyone, send it as details with a one-line brief.`, "The code works once, for 30 minutes, and only from them."].join("\n");
    },
  });

  ctx.agents.addTool({
    name: "maker_apply",
    description: 'Agent Maker only: carry out a proposed change once the person who asked has replied "confirm <code>" in the same thread. Pass that reply\'s message id as confirm_message.',
    inputSchema: {
      type: "object",
      properties: { code: { type: "string" }, confirm_message: { type: "string", description: "The id of the asker's confirming message (64 hex)." } },
      required: ["code", "confirm_message"],
    },
    call: async (client, context, args) => {
      await requireMaker(client);
      const s = await settings();
      const code = String(args.code ?? "").trim().toUpperCase();
      const proposal = pending.get(code);
      if (!proposal) throw new Error(`No pending change ${code}: it was used, expired, or Buzz restarted. Propose it again.`);
      const problem = confirms(await readEvent(args.confirm_message), proposal);
      if (problem) throw new Error(problem);
      const role = (await roles()).get(proposal.asker);
      if (!mayChange(role, proposal.asker, s.editors)) throw new Error("The asker is no longer allowed to make changes.");
      pending.delete(code);
      const ch = proposal.change;
      const who = { asker: proposal.askerName, askerPubkey: proposal.asker, code };
      const steps = [];
      if (ch.action === "create") {
        const agent = await ctx.agents.create({ type: s.agentType, name: ch.name, config: { instructions: withHostNote(ch.instructions, ch.name, s.hostNote), model: ch.model, effort: ch.effort } });
        await hostOp({ op: "wake", ...who, pubkey: agent.pubkey, name: ch.name, wake: ch.wake, made: true });
        steps.push(`Made ${ch.name} (${agent.pubkey}).`);
        steps.push(`Next, you: add it to this channel with member_add (channel ${context?.channel ?? proposal.channel}, pubkeys [${agent.pubkey}]).`);
      } else {
        const agent = hostAgents().find((a) => a.pubkey === ch.pubkey);
        if (!agent) throw new Error(`${ch.name} is no longer on this host.`);
        if (ch.action === "edit") {
          const was = agent.config ?? {};
          const name = ch.rename ?? agent.name;
          if (ch.rename || ch.instructions !== undefined || ch.model !== undefined || ch.effort !== undefined) {
            await hostOp({ op: "note", ...who, pubkey: agent.pubkey, name: agent.name, before: { name: agent.name, model: was.model, effort: was.effort, instructions: ownText(was.instructions) } });
            const cfg = { ...was, ...(ch.model !== undefined ? { model: ch.model } : {}), ...(ch.effort !== undefined ? { effort: ch.effort } : {}) };
            if (ch.instructions !== undefined || ch.rename) cfg.instructions = withHostNote(ch.instructions ?? was.instructions, name, s.hostNote);
            await ctx.agents.save(agent.key, { ...(ch.rename ? { name: ch.rename } : {}), config: cfg });
            steps.push(`Saved ${name}'s settings in Buzz.`);
          }
          if (ch.wake || ch.rename) {
            await hostOp({ op: "wake", ...who, pubkey: agent.pubkey, name, wake: ch.wake });
            if (ch.wake) steps.push(`Who may wake it: ${describeWake(ch.wake)}.`);
          }
        } else if (ch.action === "pause" || ch.action === "resume") {
          await hostOp({ op: ch.action, ...who, pubkey: agent.pubkey, name: agent.name });
          steps.push(`${agent.name} is ${ch.action === "pause" ? "paused" : "back"}.`);
        } else if (ch.action === "retire") {
          const r = await hostOp({ op: "retire", ...who, pubkey: agent.pubkey, name: agent.name, config: { type: agent.type, model: agent.config?.model, effort: agent.config?.effort, instructions: ownText(agent.config?.instructions) } });
          await ctx.agents.remove(agent.key);
          steps.push(`${agent.name} is retired; its settings are saved at ${r.saved}.`);
        }
      }
      return [`Change ${code} done.`, ...steps.map((x) => `- ${x}`)].join("\n");
    },
  });

  // ---- optional MCP slot -------------------------------------------------------------------------
  const mcpCall = async (method, params) => {
    const s = await settings();
    if (!s.mcp?.url) throw new Error("No MCP server is set up on this host (config.mcp.url).");
    const key = String((await ctx.host.runCommand("mcp-key", "")) ?? "").trim();
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await ctx.host.request({ url: s.mcp.url, method: "POST", timeoutMs: 170000, headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) });
    if (res.status >= 400) throw new Error(`The MCP server answered HTTP ${res.status}.`);
    const body = String(res.body ?? "");
    const type = Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
    let message;
    if (String(type).includes("text/event-stream")) {
      const data = body.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).reverse();
      for (const d of data) {
        try {
          const m = JSON.parse(d);
          if (m.result || m.error) { message = m; break; }
        } catch {}
      }
    } else message = JSON.parse(body);
    if (!message) throw new Error("The MCP server sent no answer.");
    if (message.error) throw new Error(message.error.message ?? "MCP error");
    return message.result;
  };
  ctx.agents.addTool({
    name: "mcp_tools",
    description: "List the tools of this host's MCP server (config.mcp.url), with input schemas.",
    inputSchema: { type: "object", properties: {} },
    call: async () => JSON.stringify({ tools: ((await mcpCall("tools/list", {}))?.tools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }),
  });
  ctx.agents.addTool({
    name: "mcp_call",
    description: "Run one tool of this host's MCP server by name with its arguments.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name"] },
    call: async (client, context, args) => {
      const name = String(args?.name ?? "").trim();
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error("name must be a tool name from mcp_tools.");
      const result = await mcpCall("tools/call", { name, arguments: args?.arguments && typeof args.arguments === "object" ? args.arguments : {} });
      const text = (result?.content ?? []).filter((i) => i?.type === "text").map((i) => i.text).join("\n") || "(no content)";
      if (result?.isError) throw new Error(text);
      return text;
    },
  });

  // ---- waking: the Agent Maker for admins, made agents for their wake lists ----------------------
  let view;
  let stopView = () => {};
  let watching = "";
  const close = () => {
    stopView();
    stopView = () => {};
    view?.dispose?.();
    view = undefined;
    watching = "";
  };
  const makerInstructions = async () => decoder.decode(await ctx.host.readFile("~/.buzz-agent-maker/maker-instructions.md"));
  let syncingInstructions = false;
  const bootstrap = async () => {
    const s = await settings();
    if (!s.bootstrap || bootstrapping || !s.agentType) return;
    if (hostAgents().some((a) => a.name === (s.makerName ?? "Agent Maker"))) return;
    bootstrapping = true;
    try {
      const text = await makerInstructions();
      const agent = await ctx.agents.create({ type: s.agentType, name: s.makerName ?? "Agent Maker", config: { instructions: text, model: s.makerModel ?? s.defaultModel ?? "opus", effort: s.makerEffort ?? "high" } });
      await hostOp({ op: "set-maker", pubkey: agent.pubkey, name: agent.name });
    } catch (error) {
      console.warn(`[agentmaker] could not make the Agent Maker: ${error?.message ?? error}`);
    } finally {
      bootstrapping = false;
    }
  };
  const sync = () => {
    let c;
    try {
      c = ctx.relay.snapshot();
    } catch {
      return close();
    }
    if (c?.status !== "ready" || !c.session?.observe || !c.viewer) return close();
    void (async () => {
      await bootstrap();
      const maker = await makerOf().catch(() => undefined);
      if (maker && (await settings()).syncInstructions === true && !syncingInstructions) {
        syncingInstructions = true;
        try {
          const text = (await makerInstructions()).trim();
          if (text && text !== String(maker.config?.instructions ?? "").trim()) {
            await ctx.agents.save(maker.key, { config: { ...maker.config, instructions: text } });
          }
        } catch (error) {
          console.warn(`[agentmaker] instructions sync: ${error?.message ?? error}`);
        } finally {
          syncingInstructions = false;
        }
      }
      const agents = hostAgents();
      const pubkeys = agents.map((a) => a.pubkey).sort();
      const key = `${c.scope}:${c.generation}:${maker?.pubkey ?? ""}:${pubkeys.join(",")}`;
      if (key === watching) return;
      close();
      if (!pubkeys.length) return;
      watching = key;
      const session = c.session;
      view = session.observe([{ kinds: [9], "#p": pubkeys, since: startedAt, limit: 50 }]);
      const deliver = () => {
        for (const event of view?.snapshot?.().events ?? []) {
          if (!event?.id || seen.has(event.id) || (event.created_at ?? 0) < startedAt) continue;
          if (event.delivery === "sending" || event.delivery === "failed") continue;
          seen.add(event.id);
          if (event.pubkey === c.viewer || pubkeys.includes(event.pubkey) || (event.tags ?? []).some((t) => t[0] === "auth")) continue;
          const homes = (event.tags ?? []).filter((t) => t[0] === "h");
          if (homes.length !== 1) continue;
          const mentioned = new Set((event.tags ?? []).filter((t) => t[0] === "p").map((t) => t[1]));
          const author = String(event.pubkey).toLowerCase();
          void Promise.all([roles(), wakeRules(), settings()]).then(([r, rules, cfg]) => {
            const who = nameOf(session, event.pubkey);
            const content = String(event.content ?? "").slice(0, QUOTE_LIMIT);
            for (const agent of agents.filter((a) => mentioned.has(a.pubkey))) {
              const isMaker = maker && agent.pubkey === maker.pubkey;
              const access = mayChange(r.get(author), author, cfg.editors);
              if (isMaker ? !access : !mayWake(rules, agent.pubkey, author)) continue;
              ctx.agents.wake(agent.key, {
                channel: homes[0][1],
                root: threadRoot(event),
                text: isMaker
                  ? `${who} (nostr:${event.pubkey}), ${access === "editor" ? "a named editor" : `a community ${access}`}, @mentioned you in this thread (message ${event.id}).\nUse ${event.id} as request_message for maker_propose, or as confirm_message for maker_apply if it confirms a code.\nTheir message:\n${content}`
                  : `${who} (nostr:${event.pubkey}), a member this host lets reach you, @mentioned you in this thread (message ${event.id}). Answer them in this thread the way you would answer your owner.\nTheir message:\n${content}`,
              });
            }
          }, (error) => console.warn(`[agentmaker] ${error?.message ?? error}`));
        }
      };
      stopView = view.subscribe(deliver);
      deliver();
      void view.refresh?.();
    })().catch((error) => console.warn(`[agentmaker] ${error?.message ?? error}`));
  };
  ctx.effect(() => {
    sync();
    const offRelay = ctx.relay.subscribe(sync);
    const offAgents = ctx.agents.subscribe?.(sync) ?? (() => {});
    return () => {
      offRelay();
      offAgents();
      close();
    };
  });
}
