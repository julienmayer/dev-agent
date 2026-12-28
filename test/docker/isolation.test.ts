import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BUILTIN_PROFILES, DEFAULT_IMAGE, runCheck } from "../../src/checks.ts";
import { DockerSandbox } from "../../src/sandbox/docker.ts";
import type { SandboxResult } from "../../src/sandbox/sandbox.ts";
import { newId } from "../../src/util.ts";

/** Contrôles réels de l'isolation, sur des données synthétiques. Exigent Docker et l'image épinglée. */
const sandbox = new DockerSandbox();
afterAll(() => sandbox.close());
beforeAll(async () => {
  const reason = await sandbox.unavailableReason(DEFAULT_IMAGE);
  if (reason) throw new Error(`${reason}. Préparer l'image : docker pull ${DEFAULT_IMAGE}`);
});

const text = (content: string) => ({ content: Buffer.from(content), executable: false });

function runScript(
  script: string,
  options: { timeoutMs?: number; signal?: AbortSignal; name?: string } = {},
): Promise<SandboxResult> {
  return sandbox.run({
    name: options.name ?? newId("devagent-test"),
    image: DEFAULT_IMAGE,
    files: [["probe.mjs", text(script)]],
    argv: ["node", "probe.mjs"],
    timeoutMs: options.timeoutMs ?? 20_000,
    signal: options.signal ?? new AbortController().signal,
  });
}

describe("isolation", () => {
  test("refuse le réseau, avec un témoin positif sur la même cible", async () => {
    const server = createServer((_request, response) => response.end("joignable")).listen(0, "0.0.0.0");
    await new Promise((resolve) => server.once("listening", resolve));
    const gateway = execFileSync(
      "docker",
      ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"],
      { encoding: "utf8" },
    ).trim();
    const probe = `fetch("http://${gateway}:${(server.address() as AddressInfo).port}", { signal: AbortSignal.timeout(3000) })
      .then((r) => r.text(), () => "bloqué").then(console.log)`;
    try {
      const { stdout: witness } = await promisify(execFile)("docker", [
        "run",
        "--rm",
        "--pull=never",
        DEFAULT_IMAGE,
        "node",
        "-e",
        probe,
      ]);
      expect(witness.trim()).toBe("joignable");
      expect((await runScript(probe)).stdout.trim()).toBe("bloqué");
    } finally {
      server.close();
    }
  });

  test("retire privilèges, secrets et écritures hors périmètre", async () => {
    process.env["DEVAGENT_FAUX_SECRET"] = "valeur-factice";
    const { stdout } = await runScript(`
      import { readFileSync, writeFileSync, existsSync } from "node:fs";
      const tryWrite = (p) => { try { writeFileSync(p, "x"); return "écrit"; } catch (e) { return e.code; } };
      const status = readFileSync("/proc/self/status", "utf8");
      const field = (n) => status.match(new RegExp(n + ":\\\\s+(\\\\S+)"))[1];
      console.log(JSON.stringify({
        uid: process.getuid(), caps: field("CapEff"), noNewPrivs: field("NoNewPrivs"), seccomp: field("Seccomp"),
        root: tryWrite("/x"), etc: tryWrite("/etc/x"), work: tryWrite("/work/x"),
        socket: existsSync("/var/run/docker.sock"), env: Object.keys(process.env).sort(),
      }));`);
    delete process.env["DEVAGENT_FAUX_SECRET"];
    expect(JSON.parse(stdout)).toEqual({
      uid: 65534,
      caps: "0000000000000000",
      noNewPrivs: "1",
      seccomp: "2",
      root: "EROFS",
      etc: "EROFS",
      work: "écrit",
      socket: false,
      env: ["CI", "HOME", "HOSTNAME", "NODE_VERSION", "PATH", "PWD", "YARN_VERSION"],
    });
  });

  test("borne le nombre de processus", async () => {
    const { stdout } = await runScript(`
      import { spawn } from "node:child_process";
      let refused = 0, started = 0, settled = 0;
      const children = [];
      const settle = () => { if (++settled === 200) { console.log(JSON.stringify({ started, refused })); children.forEach((c) => c.kill("SIGKILL")); } };
      for (let i = 0; i < 200; i++) {
        const c = spawn("sleep", ["30"]);
        c.on("error", () => { refused++; settle(); });
        c.on("spawn", () => { started++; children.push(c); settle(); });
      }`);
    const result = JSON.parse(stdout) as { started: number; refused: number };
    expect(result.started).toBeGreaterThan(10);
    expect(result.refused).toBeGreaterThan(50);
  });

  test("borne la mémoire et l'espace temporaire", async () => {
    const memory = await runScript(`const all = []; for (;;) all.push(Buffer.alloc(16 * 1024 * 1024, 1));`);
    expect(memory.end === "out_of_memory" || memory.exitCode !== 0).toBe(true);
    const disk = await runScript(`
      import { appendFileSync } from "node:fs";
      try { for (let i = 0; i < 100; i++) appendFileSync("/tmp/gros", Buffer.alloc(1024 * 1024)); console.log("illimité"); }
      catch (e) { console.log(e.code); }`);
    expect(disk.stdout.trim()).toBe("ENOSPC");
  });

  test("arrête une sortie sans fin", async () => {
    const result = await runScript(
      `import { writeSync } from "node:fs"; const b = "x".repeat(65536); for (;;) writeSync(1, b);`,
    );
    expect(result).toMatchObject({ end: "output_limit", truncated: true });
    expect(result.stdout.length).toBeLessThan(300_000);
  });

  test("supprime le conteneur entier à l'expiration et à l'annulation", async () => {
    const script = `import { spawn } from "node:child_process"; spawn("sleep", ["60"], { detached: true }); setInterval(() => {}, 1000);`;
    const name = newId("devagent-test");
    expect((await runScript(script, { timeoutMs: 1_500, name })).end).toBe("timeout");
    expect(await sandbox.remove(name)).toBe(false);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1_000);
    const cancelled = newId("devagent-test");
    expect((await runScript(script, { signal: controller.signal, name: cancelled })).end).toBe("cancelled");
    expect(await sandbox.remove(cancelled)).toBe(false);
  });

  test("une image absente rend le contrôle indisponible, sans téléchargement", async () => {
    expect(await sandbox.unavailableReason(`node@sha256:${"0".repeat(64)}`)).toContain("absente");
  });
});

describe("contrôles réels", () => {
  const check = (files: Record<string, string>) =>
    runCheck(sandbox, {
      name: newId("devagent-test"),
      profile: BUILTIN_PROFILES["test"]!,
      targets: [],
      files: new Map(Object.entries(files).map(([path, content]) => [path, text(content)])),
      signal: new AbortController().signal,
    });

  test("compte les tests exécutés, y compris derrière un chemin long", async () => {
    const path = `test/${"tres-long-".repeat(12)}/a.test.mjs`;
    const outcome = await check({
      [path]: `import { test } from "node:test"; test("a", () => {}); test.skip("b", () => {});`,
    });
    expect(outcome).toMatchObject({
      verdict: "passed",
      tests: { total: 2, passed: 1, failed: 0, skipped: 1 },
    });
  });

  test("un fichier sans test ne vaut pas une réussite", async () => {
    expect(await check({ "test/vide.test.mjs": "console.log('tous les tests passent');" })).toMatchObject({
      verdict: "no_tests",
    });
  });

  test("identifie une dépendance absente", async () => {
    expect(await check({ "test/a.test.mjs": `import "paquet-absent";` })).toMatchObject({
      verdict: "failed",
      causes: ["missing_dependency"],
    });
  });

  test("identifie une assertion en échec", async () => {
    const outcome = await check({
      "test/a.test.mjs": `import { test } from "node:test"; import assert from "node:assert"; test("faux", () => assert.equal(1, 2));`,
    });
    expect(outcome).toMatchObject({ verdict: "failed", causes: ["assertion"], failedTests: ["faux"] });
  });
});

test("une commande libre agit sur sa copie, qui disparaît avec elle", async () => {
  const run = (command: string) =>
    sandbox.run({
      name: newId("devagent-test"),
      image: DEFAULT_IMAGE,
      files: [["a.txt", text("un\n")]],
      argv: ["/bin/sh", "-c", command],
      timeoutMs: 20_000,
      signal: new AbortController().signal,
    });
  expect(await run("echo deux >> a.txt && wc -l < a.txt; exit 3")).toMatchObject({
    stdout: "2\n",
    exitCode: 3,
  });
  expect(await run("wc -l < a.txt")).toMatchObject({ stdout: "1\n", exitCode: 0 });
});
