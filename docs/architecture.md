# Architecture

Un processus Node.js pilote la CLI, la boucle, les permissions et l'état. Le code du dépôt cible ne s'exécute que dans un conteneur.

## Modules

| Module | Responsabilité |
| --- | --- |
| `src/types.ts` | Contrat de conversation et cohérence de l'historique. Aucun type de fournisseur |
| `src/models/` | Contrat d'adaptateur, faux modèle, Ollama natif, protocole Responses (OpenAI ou serveur local) |
| `src/engine/engine.ts` | Boucle, tours, fin de tâche |
| `src/engine/generation.ts` | Réservation du coût, relances, usage |
| `src/engine/execution.ts` | Réconciliation, intention, effet, reçu |
| `src/engine/authorization.ts` | Politique, puis accord d'une personne |
| `src/engine/exchange.ts` | Demandes successives d'une conversation |
| `src/engine/context.ts` | Composition et synthèse du contexte |
| `src/engine/verification.ts` | Critères de fin, fonction pure |
| `src/engine/apply.ts` | Écriture sur l'original |
| `src/policy.ts` | Autoriser, demander ou refuser un effet résolu |
| `src/tools/` | Carte, recherche, lecture, édition, suppression, Git, notes, plan, contrôle, commande libre |
| `src/web/` | Adresses publiques, lecture et conversion d'une page |
| `src/extensions/` | Serveurs MCP et compétences de la personne |
| `src/workspace/` | Chemins sûrs, Git en lecture seule, instantané, diff |
| `src/sandbox/` | Conteneur Docker jetable |
| `src/cli/chat.ts` | Conversation au terminal |
| `src/store.ts` | SQLite : journal, vue courante, révisions, accords |
| `eval/` | Tâches, vérificateur indépendant, mesures |

## Trois états du code

- **B** est l'instantané initial : les fichiers de travail tels qu'ils existent, modifications locales et suppressions comprises.
- **C** est le candidat. Chaque édition crée une révision dans SQLite.
- **T** est la copie jetable d'une révision précise, envoyée au conteneur par son entrée standard. Aucun répertoire de l'hôte n'est monté.

## Un tour

1. Les actions en suspens sont traitées d'abord. Une reprise n'est donc pas un cas à part.
2. Le contexte est recomposé depuis l'état de référence. Le coût maximal de la génération est réservé.
3. Seule une issue `complete` permet d'exécuter des appels. Un flux coupé ou tronqué n'en déclenche aucun, même si ses arguments paraissent entiers.
4. Chaque outil commence par *planifier* : il résout sa cible et décrit l'effet exact, sans rien faire. La politique juge cet effet.
5. Après un accord, l'action est planifiée à nouveau. Si l'effet diffère, l'accord ne s'applique plus.
6. L'intention est persistée, l'effet exécuté, puis le reçu et le message de résultat sont enregistrés dans une même transaction.

## Conversation

`run` et `ask` finissent par un verdict. `chat` rend la main après chaque réponse et la même boucle repart au message suivant.

- Tours, appels et durée sont comptés par message. La dépense se cumule sur toute la conversation.
- Un refus vaut jusqu'à la demande suivante de la personne : le modèle ne peut pas insister, elle peut changer d'avis.
- Une erreur ou Ctrl+C arrête la réponse en cours, pas la conversation.
- Quand la fenêtre est pleine, la demande en cours, les demandes précédentes et le plan restent dans le contexte.
- `/appliquer` n'écrit que la différence depuis la dernière application.

Deux façons d'exécuter du code cohabitent. Un *contrôle* est un profil déclaré par la personne, dont le verdict compte comme preuve. Une *commande* est écrite par le modèle : elle sert à compiler ou à essayer, mais ne prouve rien au moteur.

## Extensions

Une page web, un outil MCP et une compétence sont des outils comme les autres : ils décrivent leur effet, la politique le juge, le journal garde un reçu. Le moteur ne connaît aucun des trois en particulier.

Seule la configuration de la personne en déclare. Un `.mcp.json` ou un dossier de compétences présent dans le dépôt cible est ignoré.

Une compétence n'occupe que deux lignes du contexte tant qu'elle ne sert pas. Son texte complet se charge à la demande.

## Reprise

| Action interrompue | Observation avant toute relance |
| --- | --- |
| Lecture | Aucune : sans effet |
| Édition | Révision et reçu partagent une transaction. Sans reçu, il n'y a pas eu d'effet |
| Contrôle ou commande | Le conteneur porte un nom déduit de l'action. Il est supprimé, son absence vérifiée, puis l'action est relancée |
| Page web | Aucune : la lecture est refaite |
| Appel MCP | Son effet ne peut pas être observé. Il n'est pas relancé et le modèle en est averti |
| Application à l'original | Chaque fichier est comparé aux empreintes de B et de C. Si tout est écrit, seul le reçu manque |
| Génération | La réservation devient une dépense d'usage inconnu |

Si l'observation est impossible, par exemple parce que Docker ne répond plus, la session reste « en réconciliation » et rien n'est relancé.

## Choix et compromis

| Choix | Gain | Prix à payer |
| --- | --- | --- |
| `node:sqlite` | Aucune dépendance native | Module encore expérimental dans Node 22 |
| Candidat stocké dans SQLite | Édition et reçu atomiques | Le dépôt est copié dans la base, avec des plafonds de taille |
| Statut et diff Git recalculés par DevAgent | Aucun filtre ni hook du dépôt exécuté sur l'hôte | Conversions de fin de ligne non prises en compte : un fichier CRLF normalisé par Git paraît modifié |
| Synthèse de contexte tirée du journal | Aucun fait inventé, aucun coût | Moins souple qu'un résumé écrit par un modèle |
| Symboles et API par expressions régulières | Simple, sans service de langage | Approximatif. Les formes d'export inhabituelles échappent au contrôle |
| `read_file` et `search` plutôt qu'un résolveur d'imports | Peu de code | Le modèle suit lui-même les réexportations |
| Estimation d'un token pour trois octets | Prudente et indépendante du modèle | Une partie de la fenêtre reste inutilisée |
| Commande libre sur une copie jetable | Toute écriture durable passe par un diff relu | Un formateur ou un générateur de code ne modifie pas le candidat |
| Client MCP officiel plutôt qu'un client maison | Protocole suivi, transports local et HTTP | Une dizaine de paquets indirects |
| Recherche web par SearXNG | Ni compte ni clé | Une instance à lancer soi-même |
| Raisonnement chiffré d'OpenAI gardé en mémoire seulement | Jamais écrit sur disque | Perdu lors d'une reprise |

Il n'y a ni LangChain, ni multi-agent, ni routage dynamique. Les embeddings locaux localisent mieux les descriptions métier, mais rien ne montre encore qu'ils font réussir davantage de corrections : ils restent dans l'[évaluation](evaluation.md), pas dans le produit.

## Ajouter un fournisseur

Implémenter `ModelAdapter` : `describe` vérifie les capacités réelles et `generate` rend une issue terminale unique ou lève `ModelError`. Ajouter ensuite l'adaptateur à `test/portability.test.ts`, qui rejoue les mêmes scénarios sur chacun.
