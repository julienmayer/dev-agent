# DevAgent

Petit projet personnel et pédagogique : construire un agent de développement en ligne de commande, dans l'esprit de Claude Code, pour comprendre comment ces outils fonctionnent. Il discute, lit un dépôt, écrit du code, lance des commandes, consulte le web et vérifie son travail, avec un modèle qui tourne sur votre machine.

Ce n'est pas un produit. Le code cherche surtout à être lisible : des modules courts, peu de dépendances, et des choix expliqués dans [l'architecture](docs/architecture.md).

Trois idées guident le code :

- **Le modèle propose, le moteur décide.** Droits, budgets, état de référence et critères de fin sont hors de portée du modèle.
- **Le dépôt n'est pas touché.** L'agent travaille sur une copie. L'appliquer à l'original demande un accord distinct.
- **Une affirmation n'est pas une preuve.** Une correction n'est réussie que si les contrôles exigés passent sur la révision finale, dans un conteneur isolé.

## Essayer en deux minutes, sans compte

Prérequis : Linux, Node.js ≥ 22.18, Git, [ripgrep](https://github.com/BurntSushi/ripgrep) et Docker. macOS devrait convenir mais n'a pas été testé.

```bash
npm ci
```

```bash
docker pull node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
```

```bash
npm run demo
```

La démonstration utilise un modèle scripté, donc déterministe. Tout le reste est réel : dépôt Git, conteneurs, base SQLite et arrêt brutal du processus. Elle montre trois choses.

**1. Une correction.** Un validateur de pourcentage refuse zéro. L'agent part du test en échec, suit la réexportation, écarte une fonction homonyme dans une démo et corrige la borne. Le commentaire local non committé est conservé.

```diff
-  return Number.isInteger(value) && value > 0 && value <= MAX_PERCENT;
+  return Number.isInteger(value) && value >= 0 && value <= MAX_PERCENT;
```

```text
Preuves
- état initial · test : failed · 9/11 tests réussis · en échec : accepte zéro ; additionne les lignes et le port
- révision 1 · test (test/percent.test.js) : passed · 3/3 tests réussis
- révision 1 · test : passed · 11/11 tests réussis
```

**2. Deux décisions de permission.** Écrire dans `test/`, chemin protégé par le contrat, est refusé sans question. Modifier la copie n'est pas couvert par le mandat : le diff exact est montré, et l'accord ne vaut que pour lui, une seule fois.

**3. Une reprise après panne.** Le processus est tué par `SIGKILL` une fois l'intention d'éditer enregistrée. Un second processus constate dans le journal qu'aucun effet n'a eu lieu, redemande l'accord et termine. L'édition existe une seule fois.

## Utiliser

```bash
npm run build
```

```bash
npm link
```

```bash
devagent doctor
```

### Discuter

```bash
devagent chat --model ollama:qwen3:4b
```

Chaque ligne est une demande : une question, une correction, un nouveau module. `/diff` montre les modifications proposées, `/appliquer` les écrit dans le dépôt après accord, `/quitter` termine. Ctrl+C arrête la réponse en cours. La conversation reste enregistrée et se reprend avec `devagent chat <session>`.

Sans mandat, l'agent demande avant chaque modification, contrôle, commande, page web ou appel MCP. `--allow edit,check,command,web,mcp` les accorde pour la session.

| L'agent peut | Outil |
| --- | --- |
| Explorer : carte, recherche, lecture, historique Git, notes | `repo_map`, `search`, `read_file`, `git_inspect`, `search_notes` |
| Créer, modifier, supprimer | `create_file`, `edit_file`, `delete_file` |
| Compiler, exécuter, essayer | `run_command`, dans un conteneur sans réseau |
| Lancer un contrôle déclaré, qui sert de preuve | `run_check` |
| Lire une page, chercher sur le web | `web_fetch`, `web_search` |
| Utiliser les outils d'un serveur MCP | `mcp__serveur__outil` |
| Suivre une méthode que vous avez écrite | `use_skill` |
| Suivre un plan en plusieurs étapes | `update_plan` |

### Brancher un modèle local

| Serveur | Modèle | Adresse |
| --- | --- | --- |
| Ollama | `ollama:NOM` | `DEVAGENT_OLLAMA_URL`, port 11434 par défaut |
| Serveur compatible avec l'API Responses d'OpenAI, comme vLLM | `local:NOM` | `DEVAGENT_LOCAL_URL`, `http://127.0.0.1:8000/v1` par défaut |

Le modèle doit savoir appeler des outils. Les limites par défaut conviennent à un petit modèle. Pour un modèle plus puissant, augmentez-les dans la configuration :

```json
{
  "model": "local:NOM_DU_MODELE",
  "limits": { "contextTokens": 128000, "outputTokens": 16000, "maxTurns": 200, "maxToolCalls": 400, "maxDurationMs": 7200000 }
}
```

### Ajouter le web, des serveurs MCP et des compétences

Tout se déclare dans `$DEVAGENT_HOME/config.json` :

```json
{
  "webSearchUrl": "http://127.0.0.1:8888/search",
  "mcpServers": {
    "local": { "command": "npx", "args": ["-y", "PAQUET_DU_SERVEUR"], "env": { "JETON": "${MON_JETON}" } },
    "distant": { "url": "https://exemple.fr/mcp", "headers": { "Authorization": "Bearer ${MON_JETON}" } }
  },
  "skillDirectories": ["/home/moi/.claude/skills"]
}
```

- **Web.** `web_fetch` lit une page publique sans réglage. `web_search` demande une instance [SearXNG](https://docs.searxng.org) dont le format JSON est activé. Une adresse locale est toujours refusée. Derrière un proxy, lancez DevAgent avec `NODE_USE_ENV_PROXY=1`.
- **MCP.** Un serveur est une commande locale ou une adresse HTTP. `${NOM}` est remplacé par la variable d'environnement. `devagent doctor` vérifie la connexion.
- **Compétences.** Une compétence est un dossier avec un fichier `SKILL.md`, au même format que celles de Claude Code. Celles de `$DEVAGENT_HOME/skills` sont toujours chargées. L'agent les choisit d'après leur description, ou vous l'imposez : `/nom demande`.

Dans `run` et `ask`, le web et MCP ne sont proposés à l'agent que si `--allow` les nomme.

### Confier une tâche précise

```bash
devagent run "Le validateur de pourcentage refuse zéro. Corrige-le." --model ollama:qwen3:4b --allow edit,check --preserve-api
```

```bash
devagent ask "Où sont calculés les frais de port ?" --model ollama:qwen3:4b
```

`run` propose un correctif vérifié. `ask` est en lecture seule : expliquer un module, localiser un symbole, relire un diff ou reproduire une panne. Le résumé final donne la commande à lancer ensuite :

```bash
devagent apply <session>
```

| Besoin | Commande |
| --- | --- |
| Reprendre après une interruption ou un budget épuisé | `devagent resume <session> [--max-turns 40]` |
| Répondre à une demande d'accord en attente | `devagent approve <session>` ou `devagent deny <session>` |
| Revoir diff, preuves et limites | `devagent show <session>` |
| Retenir, corriger, effacer un fait | `devagent memory add \| list \| search \| edit \| remove` |
| Exporter une trace sans contenu de fichier | `devagent export <session>` |
| Effacer | `devagent purge <session>` ou `devagent purge --older-than 30` |

`devagent --help` liste toutes les options. `--json` écrit un résultat structuré sur la sortie standard.

### Codes de sortie

| Code | Sens |
| --- | --- |
| 0 | Réussite |
| 1 | Échec, ou environnement incomplet pour `doctor` |
| 2 | Erreur d'usage |
| 3 | Accord attendu |
| 4 | Budget épuisé |
| 5 | Session à reprendre |
| 130 | Annulée |

### Configuration

| Variable | Rôle |
| --- | --- |
| `DEVAGENT_MODEL` | Modèle par défaut, par exemple `ollama:qwen3:4b` |
| `DEVAGENT_HOME` | État local et configuration (défaut : `~/.local/state/devagent`) |
| `DEVAGENT_OLLAMA_URL` | Adresse d'Ollama, obligatoirement locale |
| `DEVAGENT_LOCAL_URL` | Adresse du serveur compatible, obligatoirement locale |
| `OPENAI_API_KEY` | Clé de l'API distante, lue par le seul adaptateur OpenAI |
| `DEVAGENT_OPENAI_URL` | Autre adresse compatible avec l'API Responses |

`$DEVAGENT_HOME/config.json` déclare limites, extensions, image des commandes, profils de contrôle et prix. La configuration du dépôt cible n'est jamais lue, car elle n'est pas de confiance. Un modèle distant exige un prix déclaré, sans quoi le plafond de dépense ne voudrait rien dire :

```json
{
  "limits": { "maxCostUsd": 0.5 },
  "pricing": { "openai:NOM_DU_MODELE": { "input": 0, "cachedInput": 0, "output": 0 } }
}
```

Remplacez les zéros par les prix de votre fournisseur, en dollars par million de tokens.

**Dépendances du projet cible.** Contrôles et commandes s'exécutent sans réseau, dans une image Node par défaut. Pour un autre langage ou des paquets, préparez une image qui les contient, puis déclarez-la dans un profil et dans `commandImage`. [`examples/typescript-profile`](examples/typescript-profile) montre un profil de vérification de types.

## Comment ça marche

```mermaid
flowchart TD
    U[Demande et mandat] --> B[Instantané B<br/>fichiers de travail réels]
    B --> C0[Contrôle initial]
    C0 --> CTX[Contexte composé à neuf<br/>budget réservé]
    CTX --> M[Modèle<br/>scripté, local ou OpenAI]
    M -- appels d'outils --> P{Politique<br/>déterministe}
    P -- refuser --> R[Résultat corrélé]
    P -- demander --> H[Accord humain<br/>lié à l'action exacte]
    H --> I
    P -- autoriser --> I[Intention persistée]
    I --> E[Effet sur le candidat C<br/>ou exécution sur une copie T]
    E --> R
    R --> CTX
    M -- conclusion --> V{Contrôles et critères<br/>sur la révision finale}
    V -- insuffisant --> CTX
    V -- vérifié --> S[Diff, preuves, limites]
    S --> A[apply : accord distinct,<br/>empreintes comparées]
```

| Document | Contenu |
| --- | --- |
| [Architecture](docs/architecture.md) | Modules, contrats, reprise et compromis |
| [Modèle de menace](docs/modele-de-menace.md) | Ce qui est protégé, comment, et ce qui ne l'est pas |
| [Évaluation](docs/evaluation.md) | Protocole, mesures obtenues et limites |
| [Données](docs/donnees.md) | Ce qui est conservé, où, et comment l'effacer |
| [Signalement](SECURITY.md) | Signaler une vulnérabilité |

## Développer

```bash
npm run typecheck
```

```bash
npm run test:unit
```

```bash
npm run test:docker
```

`test:unit` n'exige ni Docker ni réseau. `test:docker` vérifie l'isolation sur de vrais conteneurs. La CI lance les deux, la démonstration et l'autotest du vérificateur. Elle ne vérifie ni l'API distante, ni Ollama, ni le benchmark.

## Limites connues

- Un dépôt dont la suite échoue déjà pour une autre raison ne peut pas obtenir le statut « réussie ». Les échecs préexistants sont signalés à part.
- Le contrôle de l'API publique est lexical et limité à JavaScript et TypeScript.
- Une seule session active par base et des actions séquentielles.
- Les fichiers écrits par une commande sont perdus : installer un paquet ou lancer un formateur ne modifie pas la proposition.
- Pas de sous-agents. Des serveurs MCP, seuls les outils sont pris en charge, sans connexion OAuth.
- `web_fetch` lit le texte envoyé par le site : une page construite par JavaScript paraît vide.
- Les scripts fournis avec une compétence peuvent être lus, pas exécutés.
- Une conversation part de l'état du dépôt à son premier message. Une modification faite ensuite à la main n'est pas vue, mais n'est jamais écrasée.
- Essayé avec un petit modèle local seulement. La qualité avec un grand modèle reste à mesurer.
- L'adaptateur OpenAI n'a été testé que contre un serveur local imitant l'API, faute de clé.
- Windows n'est pas pris en charge.

## Licence

[MIT](LICENSE)
