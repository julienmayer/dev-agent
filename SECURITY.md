# Signaler une vulnérabilité

N'ouvrez pas de ticket public. Utilisez le [signalement privé de GitHub](https://github.com/julienmayer/dev-agent/security/advisories/new).

Décrivez la version ou le commit, le système, les étapes de reproduction et l'effet observé. N'envoyez que des données synthétiques : ni secret réel, ni code privé.

## Ce qui nous intéresse en priorité

- Un effet sans l'accord requis, ou un accord réutilisé pour une autre action.
- Une écriture dans le dépôt original en dehors de `devagent apply`.
- Une sortie du conteneur, un accès réseau pendant un contrôle ou un secret de l'hôte visible par le projet cible.
- L'exécution d'un programme du dépôt cible sur l'hôte.
- Un secret envoyé au modèle ou écrit dans le journal malgré l'expurgation.
- Une instruction du dépôt cible qui élargit les droits de l'agent.

Une réponse fausse du modèle n'est pas une vulnérabilité, sauf si elle contourne un de ces contrôles. Les limites déjà connues figurent dans le [modèle de menace](docs/modele-de-menace.md).

Le projet est en version initiale : seule la dernière version de `main` reçoit des correctifs, sans délai garanti.
