import { candidateDiff } from "../candidate.ts";
import { appliedRevision, applyToOriginal } from "../engine/apply.ts";
import { Engine, type StartOptions } from "../engine/engine.ts";
import { addRequest } from "../engine/exchange.ts";
import { skillBody } from "../extensions/skills.ts";
import { Suspended, type EngineDependencies } from "../engine/runtime.ts";
import type { ModelAdapter } from "../models/adapter.ts";
import { AgentError, errorMessage } from "../errors.ts";
import { redact } from "../secrets.ts";
import type { Limits, Session } from "../state.ts";
import { escapeControl } from "../util.ts";
import { renderDiff } from "../workspace/diff.ts";
import { print } from "./command.ts";
import type { Interruption } from "./interruption.ts";
import { EXIT_CODES } from "./report.ts";
import type { Terminal } from "./terminal.ts";

export interface ChatOptions {
  deps: EngineDependencies;
  adapter: ModelAdapter;
  terminal: Terminal;
  interruption: Interruption;
  limits: Limits;
  /** Conversation à poursuivre. Absente, la première demande en crée une. */
  sessionId?: string;
  start: (objective: string) => StartOptions;
}

const COMMANDS_HELP = `/diff       voir les modifications proposées
/appliquer  les écrire dans le dépôt, après accord
/aide       afficher cette aide
/quitter    terminer, la conversation reste enregistrée`;

/** Conversation au terminal. Chaque ligne est une demande, ou une commande si elle commence par « / ». */
export class Chat {
  private readonly options: ChatOptions;
  private readonly engine: Engine;
  private sessionId: string | undefined;

  constructor(options: ChatOptions) {
    this.options = options;
    this.engine = new Engine(options.deps, options.adapter);
    this.sessionId = options.sessionId;
  }

  async run(): Promise<number> {
    if (this.isInterrupted()) await this.answer();
    while (!this.isSuspended()) {
      const line = await this.nextLine();
      if (line === undefined || line === "/quitter") break;
      if (line) await this.handle(line).catch(showError);
    }
    return this.leave();
  }

  private nextLine(): Promise<string | undefined> {
    const { terminal, interruption } = this.options;
    return terminal.ask("\n› ", interruption.renew()).then((line) => line?.trim());
  }

  private async handle(line: string): Promise<void> {
    switch (line) {
      case "/aide":
        return print(escapeControl(this.help()));
      case "/diff":
        return this.showDiff();
      case "/appliquer":
        return this.apply();
      default:
        await this.request(this.expandSkill(line));
        return this.answer();
    }
  }

  /** `/nom demande` charge une compétence avec la demande. */
  private expandSkill(line: string): string {
    const [, name, demand = ""] = /^\/([\w-]+)(?:\s+(.*))?$/.exec(line) ?? [];
    if (name === undefined) return line;
    const skill = this.options.deps.skills?.find((known) => known.name === name);
    if (!skill) throw new AgentError("usage", `commande ou compétence inconnue : /${name}, voir /aide`);
    return `Suis la compétence « ${name} ».\n\n${skillBody(skill)}\n\nDemande : ${demand || "applique-la"}`;
  }

  private help(): string {
    const skills = this.options.deps.skills ?? [];
    return [COMMANDS_HELP, ...skills.map(({ name, description }) => `/${name}  ${description}`)].join("\n");
  }

  private async request(text: string): Promise<void> {
    const { deps, limits, start, interruption } = this.options;
    if (this.sessionId) return addRequest(deps.store, this.sessionId, text, limits);
    this.sessionId = (await this.engine.create(start(text), interruption.signal)).id;
  }

  private async answer(): Promise<void> {
    const { deps, interruption } = this.options;
    const before = this.session!.revision;
    const { id, reason, revision } = await this.engine.drive(this.session!.id, interruption.signal);
    const last = deps.store.messages(id).at(-1);
    // Le flux est déjà affiché sur la sortie d'erreur : seule la réponse finale va sur la sortie standard.
    if (!this.options.terminal.interactive && last?.role === "assistant")
      print(escapeControl(last.content ?? ""));
    process.stderr.write(escapeControl(`\n[${reason}]\n`));
    if (revision !== before) process.stderr.write("Modifications en attente : /diff, puis /appliquer\n");
  }

  private showDiff(): void {
    const { session } = this;
    const { store } = this.options.deps;
    const changes = session
      ? candidateDiff(store, session.id, session.revision, appliedRevision(store, session.id))
      : [];
    print(escapeControl(renderDiff(changes)) || "aucune modification en attente");
  }

  private async apply(): Promise<void> {
    if (!this.sessionId) throw new AgentError("no_change", "aucune modification à appliquer");
    const { deps, interruption } = this.options;
    try {
      print(escapeControl((await applyToOriginal(deps, this.sessionId, interruption.signal)).content));
    } catch (error) {
      if (!(error instanceof Suspended)) throw error;
      print(`accord attendu : devagent approve ${this.sessionId}, puis devagent apply ${this.sessionId}`);
    }
  }

  private leave(): number {
    const { session } = this;
    if (!session) return 0;
    if (this.isSuspended()) {
      print(`accord attendu : devagent approve ${session.id} ou devagent deny ${session.id}`);
    }
    process.stderr.write(`\nReprendre : devagent chat ${session.id}\n`);
    return EXIT_CODES[session.status];
  }

  private get session(): Session | undefined {
    return this.sessionId === undefined ? undefined : this.options.deps.store.session(this.sessionId);
  }

  private isInterrupted(): boolean {
    return this.session !== undefined && this.session.status !== "awaiting_user";
  }

  private isSuspended(): boolean {
    return this.session?.status === "awaiting_approval";
  }
}

const showError = (error: unknown): void =>
  void process.stderr.write(`erreur : ${escapeControl(redact(errorMessage(error)))}\n`);
