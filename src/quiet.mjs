// node:sqlite prints an experimental notice on every import. Drop that one warning and let
// every other warning through. Import this before anything that loads node:sqlite.
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w?.name === "ExperimentalWarning" && /SQLite/i.test(w.message)) return;
  process.stderr.write(`(node:${process.pid}) ${w?.name ?? "Warning"}: ${w?.message ?? w}\n`);
});
