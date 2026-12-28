import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { AgentError, errorMessage } from "../errors.ts";
import {
  BoundedOutput,
  type Sandbox,
  type SandboxEnd,
  type SandboxRequest,
  type SandboxResult,
} from "./sandbox.ts";
import { createTar } from "./tar.ts";

const OUTPUT_HARD_LIMIT = 16 * 1024 * 1024;
const CONTROL_TIMEOUT_MS = 20_000;

/** Lanceur fixe : déballe la copie jetable reçue sur l'entrée standard, puis remplace le shell par la commande. */
const LAUNCHER = 'tar -xf - -C /work && exec "$@" </dev/null';

/** Restrictions appliquées à chaque conteneur. Vérifiées par test/docker/isolation.test.ts. */
const ISOLATION = [
  "--pull=never",
  "--network=none",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--user=65534:65534",
  "--ipc=none",
  "--pids-limit=128",
  "--memory=768m",
  "--memory-swap=768m",
  "--cpus=2",
  "--ulimit=nofile=1024:1024",
  "--ulimit=core=0:0",
  "--tmpfs=/work:rw,exec,nosuid,nodev,size=256m,mode=1777",
  "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
  "--log-driver=none",
  "--hostname=sandbox",
  "--workdir=/work",
  "--env=HOME=/tmp",
  "--env=CI=1",
  "--label=devagent=1",
] as const;

export class DockerSandbox implements Sandbox {
  /** Configuration vide : ni identifiants de registre ni proxys du client injectés dans le conteneur. */
  private readonly configDir = mkdtempSync(join(tmpdir(), "devagent-docker-"));
  private host: string | undefined;

  close(): void {
    rmSync(this.configDir, { recursive: true, force: true });
  }

  async unavailableReason(image: string): Promise<string | undefined> {
    try {
      const security = await this.control(["info", "--format", "{{json .SecurityOptions}}"]);
      if (security.code !== 0) {
        return `démon Docker injoignable : ${security.stderr.trim().split("\n").at(-1)}`;
      }
      if (!security.stdout.includes("name=seccomp") || security.stdout.includes("unconfined")) {
        return "le filtrage système seccomp n'est pas actif";
      }
      const inspect = await this.control(["image", "inspect", "--format", "{{.Id}}", image]);
      if (inspect.code !== 0) return `image absente localement : ${image} (aucun téléchargement implicite)`;
      return undefined;
    } catch (error) {
      return `Docker indisponible : ${errorMessage(error)}`;
    }
  }

  async run(request: SandboxRequest): Promise<SandboxResult> {
    const archive = createTar(request.files);
    if (request.signal.aborted) return emptyResult("cancelled");
    await this.create(request);
    try {
      return await this.runToEnd(request, archive);
    } finally {
      await this.remove(request.name);
    }
  }

  private async create({ name, image, argv }: SandboxRequest): Promise<void> {
    const launch = ["--entrypoint=/bin/sh", image, "-c", LAUNCHER, "sh", ...argv];
    const { code, stderr } = await this.control([
      "create",
      "--interactive",
      `--name=${name}`,
      ...ISOLATION,
      ...launch,
    ]);
    if (code !== 0) {
      throw new AgentError("sandbox_create", `création du conteneur impossible : ${stderr.trim()}`);
    }
  }

  private async runToEnd(request: SandboxRequest, archive: Buffer): Promise<SandboxResult> {
    const stdout = new BoundedOutput(64 * 1024, 192 * 1024);
    const stderr = new BoundedOutput(32 * 1024, 64 * 1024);
    const started = performance.now();
    const end = await this.attach(request, archive, stdout, stderr);
    return {
      ...(end === "exited" ? await this.exitState(request.name) : { end, exitCode: null }),
      stdout: stdout.toString(),
      stderr: stderr.toString(),
      truncated: stdout.truncated || stderr.truncated,
      durationMs: Math.round(performance.now() - started),
    };
  }

  private async exitState(name: string): Promise<Pick<SandboxResult, "end" | "exitCode">> {
    const { code, stdout } = await this.control([
      "inspect",
      "--format",
      "{{.State.ExitCode}} {{.State.OOMKilled}}",
      name,
    ]);
    const [exitCode, outOfMemory] = stdout.trim().split(" ");
    return {
      end: outOfMemory === "true" ? "out_of_memory" : "exited",
      exitCode: code === 0 ? Number(exitCode) : null,
    };
  }

  async remove(name: string): Promise<boolean> {
    const exists = async () => {
      const list = await this.control(["ps", "--all", "--quiet", "--filter", `name=^/${name}$`]);
      if (list.code !== 0) throw new AgentError("sandbox_unknown", "état du conteneur inconnu", "unknown");
      return list.stdout.trim() !== "";
    };
    if (!(await exists())) return false;
    await this.control(["rm", "--force", "--volumes", name]);
    if (await exists()) {
      throw new AgentError("sandbox_unknown", `le conteneur ${name} est toujours présent`, "unknown");
    }
    return true;
  }

  /** Envoie les fichiers, recueille la sortie et attend la fin, spontanée ou provoquée. */
  private async attach(
    request: SandboxRequest,
    archive: Buffer,
    stdout: BoundedOutput,
    stderr: BoundedOutput,
  ): Promise<SandboxEnd> {
    const { name, signal, timeoutMs } = request;
    const child = this.spawn(["start", "--attach", "--interactive", name]);
    let end: SandboxEnd = "exited";
    const stop = (reason: SandboxEnd) => {
      if (end !== "exited") return;
      end = reason;
      this.kill(name, child);
    };
    const cancel = () => stop("cancelled");
    const overflow = () => stop("output_limit");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    collect(child.stdout, stdout, overflow);
    collect(child.stderr, stderr, overflow);
    child.stdin.on("error", () => {}); // le conteneur peut se terminer avant d'avoir tout lu
    child.stdin.end(archive);
    try {
      await once(child, "close");
      return end;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }

  /** Tue le conteneur entier. Le client Docker se termine ensuite de lui-même, ou y est forcé. */
  private kill(name: string, client: ChildProcess): void {
    void this.control(["kill", name]).finally(() => setTimeout(() => client.kill("SIGKILL"), 2_000).unref());
  }

  private spawn(args: readonly string[]): ChildProcessWithoutNullStreams {
    const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "" };
    const host = this.host ?? process.env["DOCKER_HOST"];
    if (host) env["DOCKER_HOST"] = host;
    return spawn("docker", ["--config", this.configDir, ...args], { env, stdio: "pipe" });
  }

  private async control(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    this.host ??= process.env["DOCKER_HOST"] ?? (await contextHost());
    return capture(this.spawn(args));
  }
}

function collect(stream: Readable, output: BoundedOutput, onOverflow: () => void): void {
  stream.on("data", (chunk: Buffer) => {
    output.push(chunk);
    if (output.total > OUTPUT_HARD_LIMIT) onOverflow();
  });
}

/** La configuration étant isolée, l'adresse du démon vient du contexte actif de l'utilisateur. */
async function contextHost(): Promise<string> {
  const child = spawn("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
    stdio: "pipe",
  });
  const { code, stdout } = await capture(child);
  return code === 0 && stdout.trim() ? stdout.trim() : "unix:///var/run/docker.sock";
}

function capture(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const stdout = new BoundedOutput(64 * 1024, 0);
    const stderr = new BoundedOutput(64 * 1024, 0);
    const timer = setTimeout(() => child.kill("SIGKILL"), CONTROL_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin.end();
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
}

function emptyResult(end: SandboxEnd): SandboxResult {
  return { end, exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: 0 };
}
