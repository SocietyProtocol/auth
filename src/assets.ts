import { readdir, readFile } from 'node:fs/promises';
import { extname } from 'node:path';

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
};
/** Written by the build next to the files: which one is the script and which the style sheet. */
const MANIFEST = 'manifest.json';

export interface Assets {
  script: string;
  style: string;
  get(name: string): { body: Buffer; type: string } | undefined;
}

/** From the built files next to the bundle, or built now when running from source. */
export async function loadAssets(): Promise<Assets> {
  const files = import.meta.url.endsWith('.ts')
    ? await (await import('./build.ts')).buildClient()
    : await readFolder(new URL('./client/', import.meta.url));
  const { script, style } = JSON.parse(files.get(MANIFEST)!.toString());
  files.delete(MANIFEST);
  return {
    script,
    style,
    get(name) {
      const body = files.get(name);
      return body && { body, type: TYPES[extname(name)]! };
    },
  };
}

async function readFolder(folder: URL): Promise<Map<string, Buffer>> {
  const names = await readdir(folder);
  return new Map(
    await Promise.all(names.map(async (n) => [n, await readFile(new URL(n, folder))] as const)),
  );
}
