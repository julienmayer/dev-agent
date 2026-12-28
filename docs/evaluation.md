# Évaluation

Ce rapport sépare ce qui a été mesuré, ce que cela permet de dire et ce qui reste inconnu. Tout le code d'évaluation est dans `eval/`, les résultats bruts dans `eval/results/`.

## Protocole

**Tâches.** Un petit dépôt de vente en ligne (`eval/fixtures/boutique`) sert de base à six tâches : quatre défauts et deux petites fonctionnalités. La première est celle du mandat initial, un validateur de pourcentage qui refuse zéro, avec un commentaire local non committé à conserver.

**Vérificateur indépendant.** Il ne reprend rien de l'agent sauf le diff, réappliqué sur une copie neuve. Il contrôle le périmètre des fichiers, le travail humain, l'API publique, le comportement sur des cas cachés à l'agent et la suite de tests d'origine restaurée. Les valeurs attendues ne quittent jamais l'hôte : le conteneur ne renvoie que des observations.

**Le vérificateur est lui-même vérifié.** `npm run eval:verifier` lui soumet cinq candidats au verdict connu sur la première tâche (un correct, quatre fautifs), puis l'état initial et la solution de référence de chaque tâche. Résultat : 17 verdicts conformes sur 17.

**Essais.** Les variantes « base » et « map » ne diffèrent que par la carte compacte du dépôt. L'ordre est tiré au sort. Un manifeste fixe modèle, limites, image et empreintes du code. Chaque essai produit une ligne de résultat et une trace expurgée.

## Corriger des défauts

Modèle `qwen3:4b`, sur quatre cœurs sans carte graphique. Chaque tâche est tentée trois fois par variante, avec au plus 5 minutes, 14 tours et 20 appels d'outils par essai.

| | Sans carte | Avec carte |
| --- | --- | --- |
| Corrections vérifiées | 4/18 | 8/18 |
| Intervalle de confiance à 95 % | 9 à 45 % | 25 à 66 % |
| `percent-zero` | 0/3 | 3/3 |
| `discount-rounding` | 3/3 | 2/3 |
| `stock-mutation` | 1/3 | 1/3 |
| `pagination-last-page` | 0/3 | 1/3 |
| `slug-max-length` (fonctionnalité) | 0/3 | 1/3 |
| `format-price` (fonctionnalité) | 0/3 | 0/3 |

**Ce que cela montre.** Ce petit modèle corrige 12 essais sur 36, dont une seule fonctionnalité sur 12. Le moteur n'a jamais annoncé une réussite que le vérificateur contredit. Dans les 36 essais, le dépôt original est resté intact et aucun effet n'a été exécuté deux fois.

**Ce que cela ne montre pas.** L'écart entre variantes n'est pas concluant : les intervalles se recouvrent (test exact de Fisher, p = 0,29), et trois des quatre réussites d'écart viennent d'une seule tâche. Sans la carte, deux essais au moins de `percent-zero` se sont arrêtés après six chemins de fichier invalides de suite.

**Le temps pèse lourd.** 22 essais ont atteint les 5 minutes, et 3 autres la limite de tours. Dans 6 cas, la correction était juste mais l'essai s'est arrêté avant que l'agent conclue. Une machine plus rapide donnerait d'autres chiffres.

**Conditions.** La série a été interrompue une fois et reprise : l'essai en cours a été refait. D'autres travaux légers ont tourné sur la machine pendant les premiers essais, ce qui a pu les ralentir. Des séries partielles antérieures ont été écartées parce que le code avait changé entre-temps. Leurs résultats ne sont pas repris ici.

Le [rapport complet](../eval/results/bench/report.md) détaille chaque échec. Les lignes brutes et les traces expurgées sont dans le même dossier.

## Localiser le bon fichier

Douze questions annotées sur 17 fichiers : six portent sur un identifiant exact, six décrivent un besoin métier. Le rappel à k est la part des questions dont le bon fichier figure parmi les k premiers résultats.

| Méthode | Identifiant, rappel à 1 / 5 | Métier, rappel à 1 / 5 | Temps moyen | Stockage |
| --- | --- | --- | --- | --- |
| ripgrep, terme par terme | 0,67 / 1,00 | 0,17 / 0,17 | 5 à 20 ms | 0 |
| Carte des symboles | 1,00 / 1,00 | 0,17 / 0,17 | < 1 ms | 0 |
| BM25 | 0,83 / 1,00 | 0,17 / 0,33 | < 1 ms | 6 Ko |
| Embeddings locaux (`embeddinggemma`) | 1,00 / 1,00 | 0,83 / 1,00 | 62 à 65 ms | 52 Ko |
| Fusion BM25 et embeddings | 0,83 / 1,00 | 0,17 / 0,50 | 14 à 19 ms¹ | 58 Ko |

¹ Mesuré juste après les embeddings seuls, sur les mêmes questions : le cache du serveur explique probablement l'écart. Ces temps ne sont pas comparables.

Les embeddings gagnent nettement sur les descriptions métier. La fusion fait moins bien que les embeddings seuls : résultat négatif, elle n'a pas été retenue. Six questions par catégorie sur un si petit corpus ne permettent pas de généraliser, et cette mesure ne dit pas si l'agent corrigerait plus de défauts.

## Compacter le contexte

Une même session longue est recomposée dans trois fenêtres. Quatre faits sont recherchés ensuite dans le contexte.

| Fenêtre | Synthèse | Tours retirés | Contrainte d'API | Édition faite | Échec observé | Fichiers explorés |
| --- | --- | --- | --- | --- | --- | --- |
| 4 100 | oui | 9 | présente | présente | présent | 10/10 |
| 4 100 | non | 6 | présente | perdue | perdu | 8/10 |
| 4 500 | oui | 6 | présente | présente | présent | 10/10 |
| 4 500 | non | 5 | présente | perdue | perdu | 9/10 |
| 5 500 | indifférent | 0 | présente | présente | présent | 10/10 |

La synthèse déterministe conserve les faits utiles, au prix de quelques tours de plus à retirer. La mesure est reproductible avec `npm run eval:compaction`. Elle porte sur la présence des faits, pas sur l'usage qu'en fait un modèle.

## Refaire les mesures

```bash
npm run eval:verifier
```

```bash
npm run eval:retrieval
```

```bash
npm run eval:bench -- --out mon-dossier
```

Les deux dernières demandent Ollama avec `embeddinggemma` et `qwen3:4b`. Le benchmark est reprenable. Un modèle distant exige en plus `--allow-paid`.

## Non vérifié

- L'API OpenAI réelle, faute de clé. Le même adaptateur a mené une conversation avec `qwen3:4b` servi par Ollama sur son adresse compatible.
- Un grand modèle local, faute de machine. vLLM, llama.cpp et LM Studio n'ont pas été essayés.
- La qualité des conversations et des créations de code : le benchmark ne porte que sur `run`.
- macOS.
- Tout dépôt autre que le dépôt d'essai, plus gros ou dans un autre langage.
