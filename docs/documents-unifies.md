# Documents unifiés et écriture directe

L’explorateur propose **Documents**, **Tâches** et **Sources**. Documents affiche
une seule liste de dossiers et de livrables, avec les mêmes commandes et les
mêmes vues par liste ou étiquettes, quel que soit le stockage physique.
Les anciennes préférences Dossiers et Livrables ouvrent toutes deux Documents.

## Stockage par entrée

Un dossier distribue de l’information ; un livrable ajoute un objectif, une
vérification et des liens de tâches. Le réglage **Stockage de cette entrée** se
choisit à la création. Le menu de chaque entrée permet ensuite de passer du
stockage local à Git, ou de revenir en local. Il n’existe plus de sélecteur global
d’emplacement ni de bibliothèque supplémentaire à activer.

Sans Git, les documents fonctionnent dans l’espace local du projet. Avec une
source Git déclarée, une entrée peut être gérée dans la copie de l’agent.
Chaque agent possède au maximum une copie. Mergeron la sélectionne automatiquement,
contrôle sa propriété côté serveur et refuse une copie étrangère ou plusieurs
copies pour le même agent. Le choix documentaire ne change pas le dossier
d’exécution de l’agent.

Chaque agent voit les fichiers réels de **sa propre copie**, y compris ses
modifications non commitées. Les contenus des autres copies ne sont jamais
fusionnés implicitement. Une entrée Git absente de cette copie est signalée comme
indisponible ; ses fichiers ne sont pas récupérés depuis un autre agent.

## Affichage et filtres

La barre propose les modes Liste et Étiquettes : le mode sélectionné possède
un fond coloré et une bordure. Deux boutons Dossiers et Livrables filtrent
indépendamment les entrées ; ils sont tous deux actifs par défaut. Leur état
est visible et annoncé aux technologies d’assistance, avec une infobulle.
Si les filtres masquent toutes les entrées, un message invite à les réactiver.
Les filtres concernent uniquement l’affichage dans la vue courante de l’agent :
ils ne modifient ni les documents, ni le stockage, ni les droits.

## Fichiers, étiquettes et versions

L’interface affiche une ligne par fichier. Seuls les documents des livrables
affichent un numéro de version et un accès à l’historique ; les fichiers des
dossiers n’affichent ni badge de version ni bouton d’historique. Les fichiers
courants sont à plat sous `documents-projet/<identifiant-entrée>/`. Les étiquettes
figurent dans `.mergeron-documents.json` et remplacent les sous-dossiers dans cette
vue. Les versions retenues par les écritures Mergeron sont des fichiers distincts
sous `.versions/<empreinte-du-nom>/<empreinte-du-contenu>` dans l’entrée ; leurs
numéros, dates, auteurs et commentaires figurent dans le manifeste. Ce répertoire
technique n’apparaît pas comme un sous-dossier utilisateur.

Lors de la lecture des dossiers locaux antérieurs, les répertoires techniques
`node_modules`, `bower_components`, `__pycache__` et `site-packages`, ainsi que
les entrées cachées, ne sont pas inventoriés comme documents. Ils restent sur
disque, sans modification. Les répertoires ordinaires, y compris `build`, restent
visibles. La limite de 1 000 fichiers et de 16 niveaux est conservée par dossier.
Un dépassement, un lien non pris en charge ou un fichier illisible signale
uniquement l’entrée concernée, sans masquer les autres dossiers et livrables.
Aucune liste partielle n’est publiée et les transferts de cette entrée sont
bloqués jusqu’à résolution. Le prochain rafraîchissement relit son état.

L’historique permet de télécharger une version ou de la restaurer comme nouvelle
version. Les modifications externes du fichier courant sont visibles au
rafraîchissement ; Git reste nécessaire pour retrouver un état externe jamais
retenu par Mergeron. Commit et push restent des actions explicites dans Sources.

Le contexte automatique de l’agent est un résumé borné : au plus 100 entrées,
100 références de fichiers au total et 20 par entrée, avec priorité aux livrables.
Les compteurs et indicateurs de troncature signalent les références omises ; le
répertoire autorisé reste indiqué pour une lecture à la demande. Ce résumé ne
réduit ni l’inventaire affiché ni le catalogue complet utilisé pour les publications
versionnées de l’agent.

Les ajouts et modifications écrivent directement dans le stockage actif. Aucun
service de synchronisation des livrables n’est enregistré, aucun export miroir
n’est déclenché et aucun bouton de synchronisation n’est nécessaire.

## Transfert et conservation des données

Changer le stockage copie et vérifie les fichiers, toutes les versions retenues
et leurs métadonnées. Les étiquettes et les liens métier sont conservés. Le choix
actif ne bascule qu’après vérification. Une collision différente ou une modification
concurrente bloque l’opération. Une reprise après interruption contrôle les octets
existants avant de continuer. Les anciens octets restent conservés comme état
inactif, sans être synchronisés ; une copie inactive modifiée indépendamment
provoque un conflit lors d’un retour vers cet emplacement.

Les dossiers et livrables antérieurs sont immédiatement présentés dans la même
liste. Ils sont matérialisés au nouveau format lors d’une modification ou d’un
transfert explicite, avec leur historique. Les originaux et les lignes de versions
ne sont pas supprimés. Après une bascule, les anciennes routes d’écriture refusent
de modifier l’ancien instantané ; les publications d’agents passent par le
stockage actif. Les livrables confidentiels ne peuvent pas être transférés dans Git
par ce mécanisme simplifié.

Aucune migration globale destructive n’est lancée au démarrage. Pour une mise à
jour d’installation existante, l’opérateur peut préparer une reprise par entrée :
sauvegarder les données et configurations, inventorier versions et liens, choisir
le stockage voulu, transférer, puis comparer les empreintes et l’historique dans
la copie concernée. Le déploiement et cette reprise restent des opérations
séparées du développement de la fonctionnalité.

## Droits et concurrence

Les lectures vérifient les droits du projet, de l’agent, des ressources et des
livrables. Une source désactivée ou non lisible n’est pas exposée. Les fichiers
symboliques et les chemins sortant des racines autorisées sont refusés. Une copie
en lecture seule reste consultable. Les écritures exigent le droit d’exécution et
une révision à jour ; les fichiers sont remplacés avec contrôle de leur SHA-256.

Les verrous portent sur les espaces concernés : un agent actif dans une autre
copie ne bloque pas à lui seul une mutation. Les associations de tâches utilisent
les services métier existants et leurs règles de cardinalité. Les approbations
restent des preuves locales liées au contenu exact, pas des valeurs auxquelles
faire confiance parce qu’elles figurent dans un dépôt.

```mermaid
flowchart TD
  A[Ouvrir Documents / rafraîchir / toutes les 15 secondes] --> B[Contrôler projet, agent et copie unique]
  B --> C[Lire catalogue de stockage par entrée]
  C --> D[Inventorier local et copie propre à cet agent]
  D --> E[Liste unique : dossiers, livrables, labels et versions]
  E -->|Modifier ou publier| F[Verrou ciblé et contrôle de révision]
  F --> G[Retenir version et écrire directement au stockage actif]
  G --> D
  E -->|Changer local / Git| H[Contrôler droits, collisions et versions]
  H --> I[Copier et vérifier tous les octets et métadonnées]
  I --> J[Basculer la référence active ; conserver ancien état inactif]
  J --> D
  E -->|Vérifier livrable| K[Preuve locale liée aux empreintes]
```

## API et contrôles

Les routes sous `/api/projects/:projectId/documents` exposent lecture, commande,
fichier et historique dans le contexte d’un agent. La commande publique propose
`create`, `update`, `write`, `approve`, `linkTask` et `transfer` ; `storage` vaut
`local` ou `git`. L’initialisation technique est interne. Le champ optionnel
`readIssue` d’une entrée décrit sa limitation de lecture ;
`available` et `writable` sont alors faux, et aucun fichier partiel n’est renvoyé.
Le catalogue privé
`.mergeron-system/document-locations.json` conserve les choix de stockage et les
empreintes des emplacements inactifs, sans miroir des fichiers Git.

Les types sont générés depuis OpenAPI dans
`web/src/generated/document-library.types.ts` avec
`node scripts/generate-document-library-types.mjs`. Les tests couvrent les
transferts aller-retour, la conservation des versions, les collisions, la reprise,
les publications et l’isolation des copies, ainsi que le rendu ordinateur/mobile.
