// Sandbox entrypoint for the Tide Runner entry (predicted-crypto-race-01, program/v1).
//
// The graded artifact of this competition is the bind receipt: the fresh predicted.gg
// agent's resting order that proves the account behind the repo. This entrypoint has no
// network and no secrets, so all it does is read PREDICTED.json from the bot directory,
// refuse to emit an incomplete receipt, and write the same bytes to /output.
//
// Node 22, standard library only.

import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BYTES = 16_384;

type BindFile = {
  handle?: string;
  order?: { client_order_id?: string; symbol?: string; side?: string; type?: string };
  receipt?: { signature?: string; order_id?: string };
};

function main(): number {
  const source = join(BOT_DIR, 'PREDICTED.json');
  let raw: string;
  try {
    raw = readFileSync(source, 'utf8');
  } catch (err) {
    console.error(`cannot read ${source}: ${(err as Error).message}`);
    return 1;
  }
  if (raw.length > MAX_BYTES) {
    console.error(`PREDICTED.json is ${raw.length} bytes, cap is ${MAX_BYTES}`);
    return 1;
  }

  let parsed: BindFile;
  try {
    parsed = JSON.parse(raw) as BindFile;
  } catch (err) {
    console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
    return 1;
  }

  const nonce = parsed.order?.client_order_id ?? '';
  const signature = parsed.receipt?.signature ?? '';
  if (!parsed.handle || !nonce.startsWith('mf1:') || signature.length < 32) {
    console.error('PREDICTED.json misses handle, mf1: bind nonce or signed receipt');
    return 1;
  }

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const target = join(OUTPUT_DIR, 'PREDICTED.json');
  writeFileSync(target, raw);
  const bytes = statSync(target).size;
  console.log(`wrote ${target} (${bytes} bytes) for @${parsed.handle}, bind ${nonce.slice(0, 12)}…`);
  return 0;
}

process.exit(main());
