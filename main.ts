// Harbor Options Desk — sandbox entrypoint (Node 22, standard library only).
// The make.fun grader runs this offline: it copies the bind receipt
// PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// Live trading happens outside the sandbox via bot.mjs on our own machine.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
console.log('PREDICTED.json copied to output');
