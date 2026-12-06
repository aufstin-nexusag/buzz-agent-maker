#!/usr/bin/env node
// mcp-key.mjs: prints the bearer key for the optional MCP slot, read at call time from the environment variable
// named in ~/.buzz-agent-maker/config.json (mcp.keyEnv). Prints nothing when unset. The key is never stored in a
// file by this project. Point it at your own OS keychain instead if you prefer. Apache-2.0 (see LICENSE).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let name = "";
try {
  name = String(JSON.parse(readFileSync(join(homedir(), ".buzz-agent-maker", "config.json"), "utf8"))?.mcp?.keyEnv ?? "");
} catch {}
if (/^[A-Z_][A-Z0-9_]{0,63}$/.test(name) && process.env[name]) process.stdout.write(process.env[name]);
