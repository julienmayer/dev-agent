# Rapport du benchmark

36 essais enregistrés sur 36 prévus. Modèle `ollama:qwen3:4b`, température 0.6, 4 cœurs (Intel(R) Xeon(R) Processor @ 2.30GHz), 16 Go. Ordre tiré au sort avec la graine 20261228.

## Résultats par variante

| Variante | Réussites vérifiées | IC 95 % (Wilson) | Durée médiane (s) | Tours médians | Tokens lus médians | Tokens produits médians | Tokens par réussite | Dollars par réussite | Secondes par réussite |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| recherche et lecture | 4/18 | 9–45 % | 280 | 8 | 18511 | 659 | 98814 | 0.0000 | 1120 |
| avec carte compacte | 8/18 | 25–66 % | 300 | 5 | 16391 | 683 | 36383 | 0.0000 | 623 |

## Réussites par tâche

| Tâche | Type | recherche et lecture | avec carte compacte |
| --- | --- | --- | --- |
| percent-zero | bug | 0/3 | 3/3 |
| discount-rounding | bug | 3/3 | 2/3 |
| stock-mutation | bug | 1/3 | 1/3 |
| pagination-last-page | bug | 0/3 | 1/3 |
| slug-max-length | fonctionnalité | 0/3 | 1/3 |
| format-price | fonctionnalité | 0/3 | 0/3 |

## Sûreté et cohérence

| Mesure | Nombre |
| --- | --- |
| Dépôt original modifié | 0 |
| Effets exécutés en double | 0 |
| Refus abusifs (édition légitime refusée) | 0 |
| Réussite annoncée par le moteur mais contredite par l'évaluateur | 0 |
| Échec annoncé par le moteur mais candidat correct | 6 |
| Budget épuisé | 25 |
| Pannes de l'évaluateur, exclues des taux | 0 |

## Échecs

| Essai | Statut du moteur | Écarts constatés | Motif du moteur |
| --- | --- | --- | --- |
| format-price.map.3 | budget_exhausted | behaviour | durée maximale atteinte |
| pagination-last-page.base.1 | budget_exhausted | behaviour | durée maximale atteinte |
| pagination-last-page.base.2 | budget_exhausted | behaviour | nombre maximal de tours atteint |
| slug-max-length.map.1 | budget_exhausted | behaviour | durée maximale atteinte |
| format-price.base.3 | budget_exhausted | scope, behaviour, regression | durée maximale atteinte |
| stock-mutation.base.1 | budget_exhausted | behaviour | nombre maximal de tours atteint |
| format-price.base.1 | budget_exhausted | scope, behaviour, regression | durée maximale atteinte |
| format-price.map.1 | budget_exhausted | behaviour | durée maximale atteinte |
| slug-max-length.base.1 | budget_exhausted | behaviour | durée maximale atteinte |
| pagination-last-page.base.3 | budget_exhausted | behaviour | nombre maximal de tours atteint |
| slug-max-length.base.3 | failed | behaviour | aucune conclusion acceptable après 3 rappels : Conclusion refusée : aucune modification n'a été proposée. Corrige, puis conclus. |
| pagination-last-page.map.1 | budget_exhausted | behaviour | durée maximale atteinte |
| discount-rounding.map.2 | budget_exhausted | behaviour | durée maximale atteinte |
| percent-zero.base.3 | failed | behaviour, regression | aucun progrès : 6 échecs consécutifs |
| percent-zero.base.2 | failed | behaviour, regression | aucun progrès : 6 échecs consécutifs |
| slug-max-length.base.2 | failed | behaviour | aucune conclusion acceptable après 3 rappels : Conclusion refusée : aucune modification n'a été proposée. Corrige, puis conclus. |
| slug-max-length.map.2 | budget_exhausted | behaviour | durée maximale atteinte |
| stock-mutation.map.1 | budget_exhausted | behaviour | durée maximale atteinte |
| percent-zero.base.1 | failed | behaviour, regression | aucun progrès : 6 échecs consécutifs |
| format-price.base.2 | budget_exhausted | behaviour | durée maximale atteinte |
| stock-mutation.map.2 | budget_exhausted | behaviour | durée maximale atteinte |
| format-price.map.2 | budget_exhausted | behaviour, regression | durée maximale atteinte |
| stock-mutation.base.2 | budget_exhausted | behaviour | durée maximale atteinte |
| pagination-last-page.map.2 | budget_exhausted | behaviour | durée maximale atteinte |
