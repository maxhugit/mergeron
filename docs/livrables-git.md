# Documents et Git

L’ancien mode de synchronisation des livrables est remplacé par
[Documents unifiés et écriture directe](documents-unifies.md).

Le stockage se choisit par dossier ou livrable : local ou copie Git de l’agent.
Il n’y a plus d’export automatique, de comparaison entre deux stockages actifs,
ni de synchronisation à confirmer. Chaque agent voit sa propre copie.

Les documents et versions existants sont conservés. Un changement de stockage
transfère les fichiers, historiques, étiquettes et liens de tâches après contrôle
des collisions. Les anciens fichiers `livrable.json` et
`.mergeron-deliverables.json` ne sont pas supprimés automatiquement. Leur reprise
sur une installation existante se prépare lors de la mise à jour, après sauvegarde
et inventaire, sans traiter une ancienne copie comme référence pour tous les agents.

Consulter le guide Documents pour le format `.mergeron-documents.json`, les
versions physiques `.versions`, les droits, les verrous et le schéma de fonctionnement.
