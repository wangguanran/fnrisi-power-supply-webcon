const execFile = require('node:util').promisify(require('node:child_process').execFile);

(async () => {
  const { preview } = await import('vite');
  const server = await preview({ preview: { host: '127.0.0.1', port: 4173 } });
  const [url] = server.resolvedUrls.local;
  try {
    for (const file of ['smoke', 'power', 'updates', 'rates', 'scripts']) {
      const { stdout } = await execFile(process.execPath, [`e2e/${file}.cjs`], {
        env: { ...process.env, DPS150_PREVIEW_URL: url },
      });
      process.stdout.write(stdout);
    }
  } finally {
    await server.close();
  }
  const { stdout } = await execFile(process.execPath, ['e2e/sequence.cjs']);
  process.stdout.write(stdout);
})();
