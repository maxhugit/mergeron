# Documents unifiés et écriture directe

L’explorateur propose **Documents**, **Tâches** et **Sources**. Les anciennes
préférences Dossiers et Livrables ouvrent toutes deux Documents.

## Choisir l’emplacement

Le sélecteur propose l’espace local du projet et les copies Git prêtes appartenant
à cet agent, y compris ses branches de conversation. Les copies des autres agents
ne sont ni proposées ni acceptées par une requête fabriquée. Une copie configurée
en lecture seule reste consultable et ne peut pas être modifiée par cette API.
Le choix documentaire ne change pas le dossier d’exécution de l’agent.

**Activer la bibliothèque** crée `.mergeron-documents.json` à la racine choisie.
Le répertoire proposé est `documents-projet/`. L’activation refuse un répertoire
déjà rempli ; elle ne masque ni n’adopte implicitement ses fichiers. Une
bibliothèque déjà décrite par ce manifeste est reconnue automatiquement à
l’ouverture d’une copie, sans import dans un stockage miroir.

## Dossiers, livrables et étiquettes

Une entrée **Dossier** sert à distribuer des informations. Une entrée **Livrable**
ajoute un objectif, une vérification de contenu et une association éventuelle à
une tâche principale. Les associations passent par les services métier existants :
les règles de cardinalité et d’accès restent appliquées. La conversion d’un
livrable lié à des tâches en dossier est refusée tant que ses liens subsistent.
Les liens métier restent propres au projet ; ils ne sont pas réattribués à des
identifiants de tâches étrangers lorsqu’un dépôt est ouvert ailleurs.

Les fichiers d’une entrée sont à plat. Les étiquettes et leur affectation figurent
dans le manifeste Git et permettent la vue par groupes. Des fichiers ajoutés
directement dans le répertoire de l’entrée apparaissent au prochain rafraîchissement.
Les sous-répertoires préexistants sont signalés et conservés, jamais aplatis ou
supprimés silencieusement.

## Écritures et vérification

Les ajouts et modifications de texte écrivent directement les octets dans
`<répertoire>/<identifiant-entrée>/<nom-fichier>`. Il n’y a pas de synchronisation
à lancer pour cette bibliothèque. Commit et push restent des actions explicites
dans Sources. Les ajouts par l’interface sont limités à 20 Mio par fichier.
Les liens symboliques et les chemins sortant de la copie sont refusés.

Chaque écriture fournit la révision du manifeste et, pour un fichier, le SHA-256
lu avant modification. Un état devenu obsolète provoque un conflit au lieu
d’écraser la nouvelle version. Les mutations prennent le verrou existant sur
l’espace concerné ; un agent travaillant sur une autre copie isolée ne constitue
pas à lui seul un conflit.

La vérification porte sur les fichiers exacts, leur nom, leurs étiquettes et
l’objectif. Toute modification rend la vérification obsolète. Les preuves
acceptées sont conservées dans l’espace système du projet : une valeur
`approvedHash` écrite dans un dépôt ne constitue pas, à elle seule, une approbation
reconnue par Mergeron. Une copie ouverte sur une autre installation doit donc
être vérifiée à nouveau.

Avant de remplacer un fichier via l’API, son contenu antérieur est conservé par
empreinte dans l’espace système, hors de la copie Git. Les routes d’historique
permettent de consulter ces octets après un reset du dépôt. L’historique Git
reste nécessaire pour les modifications effectuées directement par les outils
de l’agent ou par un éditeur externe.

## Reprise sans destruction

**Documents existants et historique** conserve l’accès aux dossiers antérieurs,
aux documents versionnés, à OnlyOffice et aux historiques existants. **Reprendre
un livrable existant** copie ses versions courantes et ses étiquettes dans la
bibliothèque sélectionnée, en vérifiant les octets des versions immuables.
Les lignes originales, les anciennes versions, les validations et les liens de
tâches ne sont pas supprimés. Cette reprise est explicite, par livrable et par
copie ; ce n’est pas une migration destructive au démarrage.

Un livrable confidentiel ne peut pas être exporté par cette reprise simplifiée.
Une collision avec un fichier différent bloque la reprise. Une interruption peut
laisser des fichiers déjà copiés, mais pas une entrée partiellement publiée dans
le manifeste. Une nouvelle tentative vérifie les fichiers identiques et reprend ;
elle ne remplace pas une collision différente. L’ancienne bibliothèque et ses
options de synchronisation restent disponibles pendant cette transition. Éviter
de gérer la même production dans les deux modes simultanément.

```mermaid
flowchart TD
  A[Ouvrir Documents] --> B[Contrôler projet, agent et propriété de copie]
  B --> C[Lire le manifeste dans l'emplacement choisi]
  C --> D[Lire les fichiers réels et leurs empreintes]
  D --> E[Afficher dossiers, livrables et étiquettes]
  E -->|Ajouter ou modifier| F[Verrou de la copie et contrôle de révision]
  F --> G[Conserver les anciens octets hors Git]
  G --> H[Écrire directement fichier puis manifeste]
  H --> E
  E -->|Vérifier| I[Preuve locale liée aux empreintes]
  E -->|Actualiser ou 15 secondes| C
  J[Versions et dossiers existants conservés] -->|Reprise explicite vérifiée| H
```

## API et contrôles

Les routes sont sous `/api/projects/:projectId/documents` : lecture, commande,
lecture d’un fichier et lecture d’historique. Elles exigent le contexte d’un agent
du projet. Les écritures et la vérification exigent le droit d’exécution existant.
La commande est décrite dans OpenAPI ; les types de transport générés se trouvent
dans `web/src/generated/document-library.types.ts`. Les régénérer depuis un backend
de développement avec `node scripts/generate-document-library-types.mjs`.

Les tests couvrent la conservation binaire, la reprise de huit documents, les
conflits, les chemins dangereux, la propriété des copies, les approbations issues
d’un manifeste et les interfaces ordinateur/mobile dans Chromium et WebKit.
