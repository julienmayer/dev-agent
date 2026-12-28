import type { RepoFile } from "../workspace/paths.ts";

const BLOCK = 512;

/**
 * Archive tar minimale pour transmettre la copie jetable au conteneur par son
 * entrée standard : aucun répertoire de l'hôte n'a besoin d'être monté.
 */
export function createTar(files: Iterable<readonly [string, RepoFile]>): Buffer {
  const chunks: Buffer[] = [];
  for (const [path, file] of files) {
    const name = Buffer.from(path, "utf8");
    if (name.length > 100) {
      const longName = Buffer.concat([name, Buffer.from([0])]);
      chunks.push(header(Buffer.from("././@LongLink"), longName.length, 0o644, "L"), padded(longName));
    }
    chunks.push(
      header(name.subarray(0, 100), file.content.length, file.executable ? 0o755 : 0o644, "0"),
      padded(file.content),
    );
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}

function padded(content: Uint8Array): Buffer {
  const out = Buffer.alloc(Math.ceil(content.length / BLOCK) * BLOCK);
  out.set(content);
  return out;
}

function header(name: Uint8Array, size: number, mode: number, type: string): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, offset: number, width: number) =>
    block.write(`${value.toString(8).padStart(width - 1, "0")}\0`, offset, "ascii");
  block.set(name, 0);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  block.write("        ", 148, "ascii");
  block.write(type, 156, "ascii");
  block.write("ustar\0" + "00", 257, "ascii");
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}
