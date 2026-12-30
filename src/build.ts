import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The browser script, style sheet and font, by file name. Names carry a hash of the content. */
export async function buildClient(): Promise<Map<string, Buffer>> {
  const entries = { script: 'client/main.ts', style: 'client/style.css' };
  const { outputFiles, metafile } = await build({
    absWorkingDir: here('.'),
    entryPoints: Object.values(entries),
    outdir: here('../dist/client'),
    publicPath: '/assets',
    entryNames: '[name]-[hash]',
    chunkNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    loader: { '.woff2': 'file' },
    bundle: true,
    splitting: true, // WalletConnect is only loaded when someone picks it
    format: 'esm',
    target: 'es2022',
    minify: true,
    external: ['@reown/*'], // WalletConnect's own window, which we do not use
    define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
    legalComments: 'none',
    logLevel: 'error',
    metafile: true,
    write: false,
  });
  const nameOf = (entry: string) =>
    basename(Object.entries(metafile.outputs).find(([, o]) => o.entryPoint === entry)![0]);
  const files = new Map(outputFiles.map((f) => [basename(f.path), Buffer.from(f.contents)]));
  const manifest = { script: nameOf(entries.script), style: nameOf(entries.style) };
  return files.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
}

/** `node src/build.ts`: everything the service needs, in dist. Start it with `node dist/main.js`. */
async function buildAll() {
  const dist = here('../dist');
  await rm(dist, { recursive: true, force: true });
  await mkdir(`${dist}/client`, { recursive: true });
  for (const [name, body] of await buildClient()) await writeFile(`${dist}/client/${name}`, body);
  await cp(here('../migrations'), `${dist}/migrations`, { recursive: true });
  await build({
    entryPoints: ['main.ts', 'migrate.ts', 'check.ts'].map(here),
    outdir: dist,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['./build.ts', 'pg-native'],
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
    logLevel: 'error',
  });
}

if (import.meta.main) await buildAll();
