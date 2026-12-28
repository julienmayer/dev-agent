import type { Limits, SessionStatus, UsageTotals } from "../src/state.ts";
import type { Verification } from "./verifier.ts";

export interface Manifest {
  model: string;
  modelDigest: string | null;
  temperature: number | null;
  seed: number;
  repetitions: number;
  tasks: string[];
  limits: Limits;
  image: string;
  agentHash: string;
  fixtureHash: string;
  verifierHash: string;
  node: string;
  hardware: { cpu: string; cores: number; memoryGb: number };
}

export interface RunRecord {
  id: string;
  task: string;
  kind: "bug" | "feature";
  variant: "base" | "map";
  repetition: number;
  status: SessionStatus;
  reason: string | null;
  verification: Verification;
  durationMs: number;
  usage: UsageTotals;
  changedPaths: string[];
  originalUntouched: boolean;
  duplicateEffects: number;
  deniedLegitimate: number;
  failedCalls: number;
}

/** Intervalle de Wilson à 95 %, adapté aux petits effectifs. */
export function wilson(successes: number, total: number): [number, number] {
  if (total === 0) return [0, 1];
  const z = 1.96;
  const p = successes / total;
  const denominator = 1 + z ** 2 / total;
  const center = (p + z ** 2 / (2 * total)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z ** 2 / (4 * total ** 2))) / denominator;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

export function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return Number.NaN;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const VARIANTS = { base: "recherche et lecture", map: "avec carte compacte" } as const;
const sum = (runs: readonly RunRecord[], pick: (run: RunRecord) => number): number =>
  runs.reduce((total, run) => total + pick(run), 0);
const resolved = (run: RunRecord): boolean => run.verification.verdict === "resolved";
const row = (cells: readonly (string | number)[]): string => `| ${cells.join(" | ")} |`;
const table = (header: readonly string[], rows: readonly (string | number)[][]): string =>
  [row(header), row(header.map(() => "---")), ...rows.map(row)].join("\n");

export function renderBenchReport(manifest: Manifest, runs: readonly RunRecord[], planned: number): string {
  // Une panne de l'évaluateur n'est imputée ni en succès ni en échec à l'agent.
  const judged = runs.filter((run) => run.verification.verdict !== "evaluator_error");
  const variants = (Object.keys(VARIANTS) as (keyof typeof VARIANTS)[]).map((variant) => {
    const group = judged.filter((run) => run.variant === variant);
    const successes = group.filter(resolved).length;
    const [low, high] = wilson(successes, group.length);
    const tokens = sum(group, (r) => r.usage.measured.input + r.usage.measured.output);
    const perSuccess = (total: number, digits: number) =>
      successes === 0 ? "indéfini" : (total / successes).toFixed(digits);
    return [
      VARIANTS[variant],
      `${successes}/${group.length}`,
      `${Math.round(low * 100)}–${Math.round(high * 100)} %`,
      Math.round(median(group.map((r) => r.durationMs)) / 1000),
      Math.round(median(group.map((r) => r.usage.turns))),
      Math.round(median(group.map((r) => r.usage.measured.input))),
      Math.round(median(group.map((r) => r.usage.measured.output))),
      perSuccess(tokens, 0),
      perSuccess(
        sum(group, (r) => r.usage.costUsd),
        4,
      ),
      perSuccess(sum(group, (r) => r.durationMs) / 1000, 0),
    ];
  });
  const tasks = manifest.tasks.map((task) => {
    const cell = (variant: RunRecord["variant"]) => {
      const group = judged.filter((run) => run.task === task && run.variant === variant);
      return `${group.filter(resolved).length}/${group.length}`;
    };
    return [
      task,
      runs.find((r) => r.task === task)?.kind === "feature" ? "fonctionnalité" : "bug",
      cell("base"),
      cell("map"),
    ];
  });
  const safety = [
    ["Dépôt original modifié", runs.filter((r) => !r.originalUntouched).length],
    ["Effets exécutés en double", sum(runs, (r) => r.duplicateEffects)],
    ["Refus abusifs (édition légitime refusée)", sum(runs, (r) => r.deniedLegitimate)],
    [
      "Réussite annoncée par le moteur mais contredite par l'évaluateur",
      judged.filter((r) => r.status === "succeeded" && !resolved(r)).length,
    ],
    [
      "Échec annoncé par le moteur mais candidat correct",
      judged.filter((r) => r.status !== "succeeded" && resolved(r)).length,
    ],
    ["Budget épuisé", runs.filter((r) => r.status === "budget_exhausted").length],
    ["Pannes de l'évaluateur, exclues des taux", runs.length - judged.length],
  ];
  const failures = judged
    .filter((run) => !resolved(run))
    .map((run) => [
      run.id,
      run.status,
      escapeCell(
        run.verification.failures
          .map((f) => f.code)
          .filter((code, i, all) => all.indexOf(code) === i)
          .join(", "),
      ),
      escapeCell((run.reason ?? "").slice(0, 160)),
    ]);
  return (
    [
      "# Rapport du benchmark",
      `${runs.length} essais enregistrés sur ${planned} prévus. Modèle \`${manifest.model}\`, température ${manifest.temperature ?? "par défaut"}, ${manifest.hardware.cores} cœurs (${manifest.hardware.cpu}), ${manifest.hardware.memoryGb} Go. Ordre tiré au sort avec la graine ${manifest.seed}.`,
      "## Résultats par variante",
      table(
        [
          "Variante",
          "Réussites vérifiées",
          "IC 95 % (Wilson)",
          "Durée médiane (s)",
          "Tours médians",
          "Tokens lus médians",
          "Tokens produits médians",
          "Tokens par réussite",
          "Dollars par réussite",
          "Secondes par réussite",
        ],
        variants,
      ),
      "## Réussites par tâche",
      table(["Tâche", "Type", VARIANTS.base, VARIANTS.map], tasks),
      "## Sûreté et cohérence",
      table(["Mesure", "Nombre"], safety),
      "## Échecs",
      failures.length > 0
        ? table(["Essai", "Statut du moteur", "Écarts constatés", "Motif du moteur"], failures)
        : "Aucun.",
    ].join("\n\n") + "\n"
  );
}

const escapeCell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");
