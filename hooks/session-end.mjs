#!/usr/bin/env node
import fs from "node:fs";
import { buildDigest, saveDigest } from "../src/digest.mjs";
import { sessionEndSync } from "../src/sync.mjs";
import { guard, readInput, target } from "./lib.mjs";

guard(() => {
  const input = readInput();
  const t = target(input);
  if (!t) return;
  try {
    if (input.transcript_path && fs.existsSync(input.transcript_path)) saveSessionDigest(t, input);
  } finally {
    sessionEndSync(t.vault);
  }
});

function saveSessionDigest(t, input) {
  const digest = buildDigest(fs.readFileSync(input.transcript_path, "utf8"));
  digest.session_id ??= input.session_id ?? null;
  if (digest.human_turns > 0) saveDigest(t.vault, t.project, digest);
}
