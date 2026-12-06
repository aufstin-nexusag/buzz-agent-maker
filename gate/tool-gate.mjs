#!/usr/bin/env node
// tool-gate.mjs: a Claude Code PreToolUse hook for the agents a Buzz host runs (Apache-2.0, see LICENSE).
// Put it in the hooks of the Claude config the host's agents use (see README). It allows only the tools listed
// here; the Agent Maker (config.makerPubkey) gets only its maker tools and Buzz's reply and member tools, and no
// other agent may call a maker tool. The agent is told by its working folder (.../.buzz/SUB_AGENTS/<provider>/
// <agent pubkey> for the Claude subscription harness). Any Buzz call whose input names a local file is refused.
import { readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".buzz-agent-maker");
const AGENT_ALLOW = new Set(["ToolSearch", "mcp__buzz__mcp_tools", "mcp__buzz__mcp_call", "mcp__buzz__send", "mcp__buzz__reply_in_subthread"]);
const MAKER_ALLOW = new Set(["ToolSearch", "mcp__buzz__maker_list", "mcp__buzz__maker_describe", "mcp__buzz__maker_propose", "mcp__buzz__maker_apply", "mcp__buzz__send", "mcp__buzz__reply_in_subthread", "mcp__buzz__member_add", "mcp__buzz__member_list", "mcp__buzz__channel_list"]);
const FILE_KEYS = /^(path|paths|file|files|filepath|filename|attachment|attachments|image|images|dir|directory|cwd)$/i;

const namesFile = (v, d = 0) => !!v && typeof v === "object" && d <= 6 && Object.entries(v).some(([k, inner]) => FILE_KEYS.test(k) || namesFile(inner, d + 1));
export function agentOf(cwd) {
  const parts = String(cwd ?? "").split(/[\\/]+/).filter(Boolean);
  const i = parts.findIndex((p) => p.toLowerCase() === "sub_agents");
  const key = i >= 0 ? parts[i + 2] ?? "" : "";
  return /^[0-9a-f]{64}$/i.test(key) && parts[i - 1]?.toLowerCase() === ".buzz" ? key.toLowerCase() : "";
}
const makerPubkey = () => {
  try {
    return String(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).makerPubkey ?? "").toLowerCase();
  } catch {
    return "";
  }
};

let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  let tool = "", args = {}, agent = "";
  try {
    const call = JSON.parse(input);
    tool = String(call.tool_name ?? "");
    args = call.tool_input ?? {};
    agent = agentOf(call.cwd);
  } catch {}
  const isMaker = Boolean(agent) && agent === makerPubkey();
  const fileCall = tool.startsWith("mcp__buzz__") && tool !== "mcp__buzz__mcp_call" && namesFile(args);
  const allowed = (isMaker ? MAKER_ALLOW.has(tool) : AGENT_ALLOW.has(tool)) && !fileCall;
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "tool-gate.log"), `${new Date().toISOString()} ${allowed ? "allow" : "deny"} ${tool}${agent ? ` agent=${agent.slice(0, 8)}` : ""}${fileCall ? " (names a file)" : ""}\n`);
  } catch {}
  if (allowed) process.exit(0);
  process.stderr.write(fileCall ? "Agents on this host never post or attach local files." : `${tool || "This tool"} is not open to agents on this host.`);
  process.exit(2);
});
