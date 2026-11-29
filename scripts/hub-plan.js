'use strict';
// Offline planner: prints the hub-upload inputs for a batch (no network, no secrets, runs nothing). Usage: node scripts/hub-plan.js 2025-11 2026-10 [SYM,SYM] [chunkMonths]
const { plan, IDS } = require('../src/symbols');
const [a, b, ids, chunk] = process.argv.slice(2);
if (!a || !b) { console.error('usage: hub-plan.js FROM_MONTH TO_MONTH [IDS] [CHUNK]'); process.exit(2); }
const p = plan({ ids: ids ? ids.split(',') : IDS, fromMonth: a, toMonth: b, chunk: chunk ? +chunk : 3 });
for (const r of p.runs) console.log(JSON.stringify(r)); for (const s of p.skipped) console.error(`skipped ${s.month}: ${s.reason}`);
console.error(`${p.runs.length} runs planned`);
