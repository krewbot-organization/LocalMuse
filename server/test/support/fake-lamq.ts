#!/usr/bin/env bun
// A stand-in for LookAtMyQuant's `lamq serve` in tests, with the parts KrewBot uses, shaped as the real one (v0.6.2)
// answers: `serve <model folder> --port N`, the key from LAMQ_API_KEY required on every route (/health too), and a
// non-streamed /v1/chat/completions. It logs how it was started (arguments, the environment KrewBot sets, its working
// folder) and each chat request's body to fake-lamq.jsonl beside the model folder.
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const arg = (name: string) => args[args.indexOf(name) + 1]!;
const folder = args[1]!;
const key = process.env.LAMQ_API_KEY;
const log = (entry: unknown) => appendFileSync(join(dirname(folder), "fake-lamq.jsonl"), JSON.stringify(entry) + "\n");
log({ started: args, singleClient: process.env.LAMQ_SINGLE_CLIENT, offline: process.env.HF_HUB_OFFLINE, cwd: process.cwd() });

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(arg("--port")),
  async fetch(req) {
    if (req.headers.get("authorization") !== `Bearer ${key}`)
      return Response.json({ error: { message: "valid bearer authentication required" } }, { status: 401 });
    const path = new URL(req.url).pathname;
    if (path === "/health") return Response.json({ status: "ok" });
    if (path === "/v1/chat/completions") {
      log({ request: await req.json() });
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    }
    return Response.json({ error: { message: "not found" } }, { status: 404 });
  },
});
