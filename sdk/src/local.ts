/**
 * Byte helpers that work the same in Node and in a browser, and Node-only file access loaded on first use, so the
 * SDK's other modules import nothing from Node and load in a browser. A browser passes bytes (or a store) where Node
 * callers pass paths; only the path options reach the file functions here.
 */

/** The bytes joined in order, in a fresh buffer. */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Same length and same bytes. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Standard base64 to bytes (`atob` is global in Node 16+ and in browsers). */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

let nodeModules: Promise<[typeof import("node:fs"), typeof import("node:path")]> | undefined;
/** node:fs and node:path, imported once and only when a path option is used. */
const node = () => (nodeModules ??= Promise.all([import("node:fs"), import("node:path")]));

/** Node only: the path's parts joined as `node:path` joins them. */
export async function joinPath(...parts: string[]): Promise<string> {
  const [, path] = await node();
  return path.join(...parts);
}

/** Node only: the file's bytes, in a fresh buffer. */
export async function readLocalFile(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const [fs] = await node();
  return new Uint8Array(fs.readFileSync(path));
}

/** Node only: writes the file, creating its folder first. */
export async function writeLocalFile(path: string, data: Uint8Array | string): Promise<void> {
  const [fs, nodePath] = await node();
  fs.mkdirSync(nodePath.dirname(path), { recursive: true });
  fs.writeFileSync(path, data);
}
