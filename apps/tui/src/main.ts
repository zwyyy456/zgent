import { createInterface } from 'node:readline';
import { Local } from './client.ts';
import { Tui } from './store.ts';

const args = process.argv.slice(2);
if (args[0] === '--help' || args[0] === '-h') {
  console.log('zgent [Git 路径] | zgent daemon status | zgent daemon stop');
} else if (args[0] === 'daemon') {
  const local = new Local();
  if (args[1] === 'status') console.log(await local.running() ? 'Daemon 运行中。' : 'Daemon 已停止。');
  else if (args[1] === 'stop') { if (await local.running()) await local.api('/daemon/stop', {}); console.log('已请求停止 Daemon。'); }
  else throw new Error('用 zgent daemon status 或 zgent daemon stop。');
} else if (process.stdin.isTTY && process.stdout.isTTY && typeof process.stdin.setRawMode === 'function') {
  const { interactive } = await import('./interactive.js');
  await interactive(args[0]);
} else {
  const store = new Tui();
  const lines = createInterface({ input: process.stdin, terminal: false });
  const input = lines[Symbol.asyncIterator]();
  try {
    await store.start(args[0]);
    for await (const raw of input) {
      const line = raw.trim();
      if (line === '/quit') break;
      try { if (line) await store.line(line); }
      catch (error) { store.print(String(error)); }
    }
  } finally { lines.close(); store.stop(); }
}
