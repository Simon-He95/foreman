#!/usr/bin/env node
import fs from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--effort")) {
  console.error("Unknown argument: --effort");
  process.exit(1);
}
if (process.env.FOREMAN_FAKE_DIM_ARGS) {
  fs.writeFileSync(process.env.FOREMAN_FAKE_DIM_ARGS, JSON.stringify(args));
}
console.log(JSON.stringify({ reply: "dim without effort", actions: [] }));
