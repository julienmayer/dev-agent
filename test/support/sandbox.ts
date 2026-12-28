import type { Sandbox, SandboxRequest, SandboxResult } from "../../src/sandbox/sandbox.ts";

export function tapResult(tests: { passed?: string[]; failed?: string[] }): SandboxResult {
  const passed = tests.passed ?? [];
  const failed = tests.failed ?? [];
  const lines = [
    "TAP version 13",
    ...passed.map((name, i) => `ok ${i + 1} - ${name}`),
    ...failed.map(
      (name, i) => `not ok ${passed.length + i + 1} - ${name}\n  ---\n  code: 'ERR_ASSERTION'\n  ...`,
    ),
    `# tests ${passed.length + failed.length}`,
    "# suites 0",
    `# pass ${passed.length}`,
    `# fail ${failed.length}`,
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "# duration_ms 1",
    "",
  ];
  return {
    end: "exited",
    exitCode: failed.length > 0 ? 1 : 0,
    stdout: lines.join("\n"),
    stderr: "",
    truncated: false,
    durationMs: 1,
  };
}

/** Bac à sable en mémoire : `verdict` décide du résultat d'après les fichiers reçus. */
export class FakeSandbox implements Sandbox {
  unavailable: string | undefined;
  readonly runs: { name: string; argv: readonly string[]; files: Map<string, string> }[] = [];
  readonly removed: string[] = [];
  verdict: (files: Map<string, string>, request: SandboxRequest) => SandboxResult | Promise<SandboxResult> =
    () => tapResult({ passed: ["ok"] });

  async unavailableReason(): Promise<string | undefined> {
    return this.unavailable;
  }

  async run(request: SandboxRequest): Promise<SandboxResult> {
    const files = new Map(
      [...request.files].map(([path, file]) => [path, Buffer.from(file.content).toString("utf8")]),
    );
    this.runs.push({ name: request.name, argv: request.argv, files });
    return this.verdict(files, request);
  }

  async remove(name: string): Promise<boolean> {
    this.removed.push(name);
    return false;
  }
}
