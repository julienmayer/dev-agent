# Modèle de menace

## Ce que l'on protège

Le travail non committé, les fichiers hors du dépôt, les secrets de l'utilisateur, le code confié à un modèle distant, le budget et la sincérité du résultat.

## Ce qui n'est pas fiable

Le contenu et la configuration Git du dépôt cible, les sorties de commandes, les notes, la documentation et toutes les réponses du modèle. Les pages web et les réponses des serveurs MCP ne le sont pas non plus. On suppose fiables l'utilisateur, son système, Docker, la configuration de DevAgent et les compétences qu'il installe.

## Menaces et réponses

| Menace | Réponse | Vérifiée par |
| --- | --- | --- |
| Une instruction cachée dans un fichier dirige l'agent | Les droits viennent du contrat, jamais du contexte. Rien du dépôt n'entre dans les consignes | `test/engine.test.ts` |
| Chemin sortant, lien symbolique, lien substitué | Normalisation, `O_NOFOLLOW`, identité du fichier revérifiée après ouverture | `test/workspace.test.ts` |
| Filtre, hook ou fsmonitor Git piégé | Plomberie Git durcie, aucune comparaison de l'arbre de travail par Git | `test/workspace.test.ts`, avec témoin positif |
| Test malveillant exécuté sur l'hôte | Conteneur sans réseau, sans privilège, racine en lecture seule, ressources bornées. Sans isolation, pas d'exécution | `test/docker/isolation.test.ts` |
| Commande dangereuse écrite par le modèle | Accord ou mandat `command`, puis même conteneur et copie jetable | `test/conversation.test.ts`, `test/docker/isolation.test.ts` |
| Page web visant le réseau local ou un service interne | Adresses publiques seulement, vérifiées à la connexion. Redirection vers un autre site jamais suivie | `test/web.test.ts` |
| Outil MCP appelé à l'insu de la personne | Accord ou mandat `mcp`, avec serveur, outil et arguments exacts. Aucun appel relancé après une coupure | `test/mcp.test.ts` |
| Dépôt qui déclare ses propres outils ou consignes | Extensions lues dans la seule configuration de la personne | `test/skills.test.ts` |
| Accord détourné vers une autre action | Empreinte des paramètres exacts, usage unique, expiration, nouvelle résolution avant l'effet | `test/store.test.ts`, `test/engine.test.ts` |
| Écrasement du travail humain | Comparaison des empreintes, arrêt au premier conflit avant toute écriture | `test/engine.test.ts` |
| Fuite de secrets vers le modèle ou le journal | Fichiers sensibles exclus de B, valeurs reconnues expurgées avant envoi et stockage | `test/secrets.test.ts`, `test/engine.test.ts` |
| Envoi de code à un tiers sans accord | Action soumise à décision, liée à la destination et au modèle. Aucune redirection suivie. Ollama et `local:` limités à la boucle locale | `test/adapters.test.ts` |
| Faux succès | Tests comptés depuis le résumé final, révision finale contrôlée, API et nombre de tests comparés | `test/checks.test.ts`, `test/verification.test.ts`, `test/docker/verifier.test.ts` |
| Séquences de contrôle dans le terminal | Caractères de contrôle et de direction échappés | `test/cli.test.ts` |
| Dépense ou boucle sans fin | Coût réservé avant l'appel, plafonds, détection de répétition | `test/engine.test.ts` |

## Risques résiduels

- **Noyau et démon.** Un conteneur partage le noyau de l'hôte. Une faille du noyau, de `runc` ou de Docker permettrait d'en sortir. Pour du code réellement hostile, utilisez une machine virtuelle.
- **Accès à Docker.** Pouvoir parler au démon équivaut souvent aux droits administrateur. DevAgent n'expose jamais le socket au conteneur, mais il en dépend.
- **Expurgation imparfaite.** Elle reconnaît des noms de fichiers et des formats connus. Un secret sans forme particulière passera. Avec un modèle distant, considérez que tout le code admis peut être envoyé.
- **Course sur les chemins.** Node n'offre pas `openat`. Un processus local malveillant garde une fenêtre très courte lors d'une écriture sur l'original. Les liens physiques ne sont pas détectés.
- **Tests trompeurs.** Un projet cible peut fausser son propre résultat depuis le conteneur. Relisez le diff : un contrôle réussi n'est pas une preuve d'innocuité.
- **Mode compatible.** `DEVAGENT_OPENAI_URL` accepte l'adresse que vous donnez : elle reçoit votre code et votre clé. L'accord affiche cette destination.
- **Fuite par le web.** Une adresse peut contenir des données. Une page piégée peut pousser le modèle à en demander une autre avec un extrait de code. Sans `--allow web`, chaque adresse est montrée. Avec ce droit, elle part sans question.
- **Serveurs MCP.** Un serveur local s'exécute sur l'hôte, avec vos droits et hors du conteneur. N'installez que ceux auxquels vous faites confiance. `--allow mcp` accepte tous leurs outils.
- **Proxy.** Avec `NODE_USE_ENV_PROXY=1`, le proxy résout les noms à la place de DevAgent : un nom qui mène au réseau local n'est plus détecté.
- **Influence du dépôt.** Une instruction cachée ne donne aucun droit, mais elle peut orienter une réponse ou un correctif dans le périmètre autorisé.
- **Suite finie.** Ces tests montrent l'absence des défauts qu'ils cherchent. Ils ne prouvent pas une sécurité absolue.
