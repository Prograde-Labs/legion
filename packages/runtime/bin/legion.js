#!/usr/bin/env node
const args = process.argv.slice(2);
const dev = args.includes('--dev');
const flags = args.filter((arg) => arg !== '--dev');

if (flags[0] === 'db') {
  const { runDbCommand } = dev
    ? await import('../src/cli/db.js')
    : await import('../dist/cli/db.js');
  await runDbCommand(flags.slice(1));
} else {
  const { LegionProcess } = dev
    ? await import('../src/LegionProcess.js')
    : await import('../dist/LegionProcess.js');

  const workspaceRoot =
    process.env.LEGION_WORKSPACE ?? flags.find((arg) => !arg.startsWith('-')) ?? process.cwd();

  console.log(`Starting Legion runtime in: ${workspaceRoot}${dev ? ' [dev]' : ''}`);

  const lp = await LegionProcess.start(workspaceRoot, { dev });

  async function shutdown() {
    console.log('\nShutting down...');
    await lp.stop();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
