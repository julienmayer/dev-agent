import type { RepoFile } from "../workspace/paths.ts";

export interface SandboxRequest {
  /** Nom déterministe : permet de retrouver le conteneur après une interruption. */
  name: string;
  image: string;
  files: Iterable<readonly [string, RepoFile]>;
  argv: readonly string[];
  timeoutMs: number;
  signal: AbortSignal;
}

export type SandboxEnd = "exited" | "timeout" | "cancelled" | "output_limit" | "out_of_memory";

export interface SandboxResult {
  end: SandboxEnd;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export interface Sandbox {
  /** `undefined` si l'isolation fonctionne pour cette image, sinon la raison. */
  unavailableReason(image: string): Promise<string | undefined>;
  run(request: SandboxRequest): Promise<SandboxResult>;
  /** Supprime un conteneur résiduel et vérifie son absence. Indique s'il existait. */
  remove(name: string): Promise<boolean>;
}

/** Collecteur borné : garde le début et la fin, compte le reste. */
export class BoundedOutput {
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  total = 0;
  private readonly headBytes: number;
  private readonly tailBytes: number;

  constructor(headBytes: number, tailBytes: number) {
    this.headBytes = headBytes;
    this.tailBytes = tailBytes;
  }

  push(chunk: Buffer): void {
    this.total += chunk.length;
    const room = this.headBytes - this.head.length;
    if (room > 0) this.head = Buffer.concat([this.head, chunk.subarray(0, room)]);
    if (chunk.length > room) {
      const tail = Buffer.concat([this.tail, chunk.subarray(Math.max(0, room))]);
      this.tail = tail.subarray(Math.max(0, tail.length - this.tailBytes));
    }
  }

  get truncated(): boolean {
    return this.total > this.head.length + this.tail.length;
  }

  toString(): string {
    const omitted = this.total - this.head.length - this.tail.length;
    const gap = omitted > 0 ? `\n[… ${omitted} octets omis …]\n` : "";
    return this.head.toString("utf8") + gap + this.tail.toString("utf8");
  }
}
