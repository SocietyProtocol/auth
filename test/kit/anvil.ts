import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

/** The program itself, not the package's wrapper script, so that stopping it leaves nothing behind. */
function anvilPath(): string {
  // The platform package is a dependency of @foundry-rs/anvil, so it is only visible from there.
  const from = createRequire(
    createRequire(import.meta.url).resolve('@foundry-rs/anvil/package.json'),
  );
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const name = `@foundry-rs/anvil-${process.platform}-${arch}`;
  try {
    return from.resolve(`${name}/bin/anvil`);
  } catch (e) {
    throw new Error(`anvil is missing: run pnpm install on this machine (needs ${name})`, {
      cause: e,
    });
  }
}

export async function startAnvil(): Promise<{ url: string; stop(): Promise<void> }> {
  const child = spawn(anvilPath(), ['--port', '0', '--chain-id', '31337'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  const kill = () => void child.kill('SIGKILL');
  process.once('exit', kill);
  void exited.then(() => process.off('exit', kill));

  const url = await new Promise<string>((resolve, reject) => {
    let output = '';
    const read = (chunk: Buffer) => {
      output += chunk;
      const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(output)?.[1];
      if (port) resolve(`http://127.0.0.1:${port}`);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('error', reject);
    void exited.then(() => reject(new Error(`anvil did not start:\n${output}`)));
  });
  // Keep emptying the pipes, or anvil blocks once they are full.
  for (const pipe of [child.stdout, child.stderr]) pipe.removeAllListeners('data').resume();
  return {
    url,
    stop: () => {
      kill();
      return exited;
    },
  };
}
