#!/usr/bin/env node
// maker-host.mjs: the host side of the Agent Maker plugin. One JSON request on stdin, one JSON answer on stdout.
// Keeps ~/.buzz-agent-maker/wake.json (who may wake each made agent), saved settings for undo, and a change log
// (~/.buzz-agent-maker/changes.md) with how to undo each change. It never reads or stores a key.
// Ops: wake, note, pause, resume, retire, set-maker. Apache-2.0 (see LICENSE).
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".buzz-agent-maker");
const wakeFile = join(dir, "wake.json");
const configFile = join(dir, "config.json");
const logFile = join(dir, "changes.md");
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "");
for (const d of [dir, join(dir, "history"), join(dir, "retired")]) mkdirSync(d, { recursive: true });

const reply = (obj) => {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
};
const fail = (error) => reply({ ok: false, error });
const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
};
const short = (pk) => String(pk ?? "").slice(0, 8) + "...";
const log = (title, lines, req) => {
  const head = `\n## ${new Date().toISOString()}: ${title}\n`;
  const asked = req?.code ? `- Asked by ${req.asker} (${short(req.askerPubkey)}), confirmed in the thread with code ${req.code}.\n` : "";
  appendFileSync(logFile, head + asked + lines.map((l) => `- ${l}\n`).join(""));
};
const saveWake = (wake) => {
  if (existsSync(wakeFile)) copyFileSync(wakeFile, `${wakeFile}.bak-${stamp}`);
  writeFileSync(wakeFile, JSON.stringify(wake, null, 2) + "\n");
  return `${wakeFile}.bak-${stamp}`;
};
const ruleFor = (wake, name) =>
  wake?.mode === "community"
    ? { name, wake: "community" }
    : { name, members: (wake?.people ?? []).map((p) => ({ name: String(p.name), pubkey: String(p.pubkey).toLowerCase() })) };

let req;
try {
  req = JSON.parse(readFileSync(0, "utf8"));
} catch (e) {
  fail(`bad request: ${e.message}`);
}
const pk = String(req.pubkey ?? "").toLowerCase();
if (req.op !== "set-maker" && !/^[0-9a-f]{64}$/.test(pk)) fail("pubkey must be 64 hex");
const wake = readJson(wakeFile, { agents: {} });
wake.agents ??= {};

switch (req.op) {
  case "wake": {
    const before = wake.agents[pk];
    const rule = req.wake ? ruleFor(req.wake, req.name) : { ...(before ?? {}), name: req.name };
    wake.agents[pk] = rule;
    const bak = saveWake(wake);
    log(`${req.made ? "made" : "changed who may wake"} '${req.name}' (${short(pk)})`, [`wake.json: ${JSON.stringify(before ?? null)} -> ${JSON.stringify(rule)}.`, req.made ? `Undo: ask the Agent Maker to retire it.` : `Undo: copy ${bak} over wake.json, or ask the Agent Maker to change it back.`], req);
    reply({ ok: true });
  }
  case "note": {
    const file = join(dir, "history", `${pk}-${stamp}.json`);
    writeFileSync(file, JSON.stringify(req.before, null, 2));
    log(`edited '${req.name}' (${short(pk)})`, [`Settings before: ${file}.`, "Undo: ask the Agent Maker to set them back."], req);
    reply({ ok: true, saved: file });
  }
  case "pause":
  case "resume": {
    const rule = wake.agents[pk];
    if (!rule) fail("it has no wake entry");
    if (req.op === "pause") rule.paused = true;
    else delete rule.paused;
    const bak = saveWake(wake);
    log(`${req.op}d '${req.name}' (${short(pk)})`, [`Undo: ask the Agent Maker to ${req.op === "pause" ? "resume" : "pause"} it, or copy ${bak} over wake.json.`], req);
    reply({ ok: true });
  }
  case "retire": {
    const file = join(dir, "retired", `${String(req.name).toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${stamp}.json`);
    writeFileSync(file, JSON.stringify({ name: req.name, pubkey: pk, config: req.config, wake: wake.agents[pk] ?? null }, null, 2));
    delete wake.agents[pk];
    const bak = saveWake(wake);
    log(`retired '${req.name}' (${short(pk)})`, [`Settings saved in ${file}; wake.json backup ${bak}.`, "Undo: its Buzz identity cannot come back; ask the Agent Maker to make a new agent from the saved settings."], req);
    reply({ ok: true, saved: file });
  }
  case "set-maker": {
    const config = readJson(configFile, {});
    if (existsSync(configFile)) copyFileSync(configFile, `${configFile}.bak-${stamp}`);
    config.makerPubkey = String(req.pubkey ?? "").toLowerCase();
    config.bootstrap = false;
    writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n");
    log(`made the Agent Maker '${req.name}' (${short(req.pubkey)})`, ["Undo: delete it in Buzz (Agents) and restore the config backup."]);
    reply({ ok: true });
  }
  default:
    fail(`unknown op '${req.op}'`);
}
