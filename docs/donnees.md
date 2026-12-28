# Conservation des données

Tout reste sur votre machine, dans `$DEVAGENT_HOME` (par défaut `~/.local/state/devagent`), avec un répertoire et une base réservés à votre compte. DevAgent n'envoie aucune télémétrie.

| Donnée | Pourquoi | Durée |
| --- | --- | --- |
| Contenu des fichiers admis dans B et des révisions | Diff, contrôles, reprise | Jusqu'à la purge de la session |
| Messages, arguments d'outils et résultats, expurgés | Reprise | Jusqu'à la purge de la session |
| Journal : décisions, durées, usage, preuves | Audit et reprise | Jusqu'à la purge de la session |
| Notes durables | Faits que vous avez validés | Jusqu'à leur suppression |
| Copies temporaires pour la recherche | ripgrep | Fin du pilotage. Un arrêt brutal peut les laisser dans le répertoire temporaire du système |
| Fichier `.devagent-*.tmp` dans le dépôt original | Écriture atomique par `apply` | Quelques millisecondes. Un arrêt brutal à cet instant peut en laisser un |

Ne sont pas conservés : clés d'API, fichiers exclus (seuls leur chemin et le motif le sont) et raisonnement du modèle.

## Effacer

`devagent purge <session>` efface une session, son journal et les contenus qui ne servent plus à aucune autre. `devagent purge --older-than 30` efface les sessions terminées depuis plus de trente jours. Il n'y a pas d'effacement automatique. `devagent memory remove <id>` retire une note de la table et de l'index.

SQLite remplace les pages effacées par des zéros (`secure_delete`). Cela ne couvre ni vos sauvegardes ni les copies gardées par un disque SSD.

## Partager une trace

`devagent export` ne contient ni message, ni contenu de fichier, ni diff. Il reste des chemins de fichiers, des noms de tests et des messages d'erreur : relisez-le avant de le publier.

## Web et serveurs MCP

Une page consultée voit son adresse et la vôtre. Un moteur de recherche reçoit les mots cherchés. Un serveur MCP reçoit les arguments de ses outils, et ce qu'il en fait dépend de lui. Les textes rendus sont conservés avec la session, comme les autres résultats.

## Modèle distant

Après votre accord, la demande, des extraits de fichiers et des sorties d'outils partent chez le fournisseur. L'adaptateur OpenAI demande `store: false`. La conservation effective dépend des conditions du fournisseur.
