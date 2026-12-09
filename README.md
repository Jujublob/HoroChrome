# HoroChrome

**Horde** — un agent IA (AI Horde) directement dans Chrome, sous forme de panneau latéral.
Horde lit les pages en **texte pur** (jamais d'image), clique avec une **souris virtuelle**, tape au clavier et navigue — **dans son propre espace de travail**, pendant que vous naviguez ailleurs en parallèle.

## Installation

1. Téléchargez ou clonez ce dépôt.
2. Ouvrez `chrome://extensions`, activez le **mode développeur**.
3. « Charger l'extension non empaquetée » → sélectionnez le dossier du projet.
4. Cliquez sur l'icône HoroChrome dans la barre d'outils : le panneau s'ouvre.

Aucune dépendance, aucun build : vanilla JS, Manifest V3, Chrome ≥ 116.

## Utilisation

1. Décrivez une tâche dans le panneau, par exemple :
   « ouvre duckduckgo.com, cherche un vol Paris–Rome en mai et garde le moins cher ouvert »
2. Horde crée automatiquement son **groupe d'onglets « 🐴 Horde »** (violet) et y travaille **en arrière-plan** — votre navigation n'est jamais dérangée.
3. Suivez les actions dans le journal du panneau ; la barre « Espace de Horde » liste ses onglets (cliquables).
4. Bouton **⇥** : confiez à Horde l'onglet que vous regardez — il travaillera dessus.

## Comment ça marche

- **Page → texte 100 %** : chaque élément interactif reçoit une étiquette (`A`, `B`, … `Z`, `AA`…). Horde répond uniquement par étiquettes — aucune coordonnée, aucune image envoyée à l'IA.
- **Souris virtuelle** : curseur animé indépendant de votre vraie souris, avec tooltip d'étiquette visée ; le clic réel est déclenché pour la page.
- **Écriture** : champs, zones de texte, listes déroulantes (choix par texte exact), `ECRIS+` pour ajouter.
- **Navigation** : action `OUVRE "https://…"` — la page s'ouvre dans un nouvel onglet de son espace ; les liens cliqués y naviguent naturellement.
- **Sécurité anti-changement de page** : chaque description porte un numéro de génération + une empreinte d'élément. Si la page change, les actions restantes sont annulées et Horde reçoit une description à jour (jamais de clic à l'aveugle).
- **Garde-fous** : refus matériel des champs mot de passe et fichier, limite de 15 étapes / 8 actions par tour, bouton d'arrêt toujours visible, clé API stockée localement.

## Version Violentmonkey (userscript)

Une version **userscript** de Horde est disponible : `violentmonkey/horde.user.js`.

1. Installez l'extension [Violentmonkey](https://violentmonkey.github.io/) (Chrome, Edge, Firefox).
2. Cliquez sur l'icône Violentmonkey → « Créer un nouveau script ».
3. Remplacez tout le contenu par celui de `violentmonkey/horde.user.js`, puis enregistrez (Ctrl+S).

Fonctionnement :

- Un bouton avec le **logo Horde** apparaît en bas à droite de chaque page : il ouvre le panneau de chat de Horde.
- Même protocole que l'extension : page en texte étiqueté, souris virtuelle, actions `CLIC`/`ECRIS`/`TOUCHE`/`OUVRE`/`SCROLL`/`FIN`, plus les délais et conditions : `ATTENDS 3` (vue de la page différée), `ATTENDS-CHANGEMENT` (attend que la page bouge, max 30 s) et `SI "texte" ALORS … FIN-SI` (n'exécute le bloc que si le texte visible correspond ; casse et accents ignorés, `PAS` inverse, version courte sur une ligne : `SI "réussi" ALORS CLIC G`).
- **Reprise de tâche après navigation** : quand Horde navigue (clic sur un lien ou `OUVRE`), l'état de la tâche est conservé par le gestionnaire de userscripts et la boucle reprend automatiquement sur la nouvelle page.
- Limites par rapport à l'extension : pas de groupe d'onglets dédié (Horde travaille dans l'onglet courant), pas de panneau latéral natif Chrome.

## Modèle IA

L'extension interroge l'API [AI Horde](https://aihorde.net) (`oai.aihorde.net`, compatible OpenAI). Par défaut, une clé anonyme est utilisée ; vous pouvez mettre votre propre clé dans les réglages du panneau (⚙) et choisir le modèle parmi ceux disponibles.

## Pont IA (userscript compagnon, pour IA Sidebar)

`violentmonkey/pont-ia.user.js` : fait le pont avec une IA qui voit la page (ex. l'extension AI Sidebar) sans accès au DOM de son panneau. Trois étapes en boucle :

1. **📋** copie le prompt (protocole JSON) dans le panneau de l'IA — une fois ; **📄** copie la liste numérotée des éléments de la page.
2. L'IA répond par un bloc JSON d'actions ; colle-le dans le petit panneau en bas à droite : validation, puis exécution (case « auto » pour enchaîner).
3. **🔄** renumérote après chaque action, et renvoie l'état à l'IA.

Capacités : `clic`, `ecrire` (+`ajoute`), `touche`, `entree`, `defiler`, `lire` (texte → presse-papiers), `aller` (URL, dernière action), `attendre`, `attendreChange` (attend que la page bouge, max 10 s), `si` (`{"type":"si","contient":"réussi","alors":[…],"pas":false}` — n'exécute « alors » que si le texte visible correspond, casse et accents ignorés), `"fini"`. Les éditeurs riches (Discord/Slate, Notion, Slack…) sont écrits par collage puis `insertText`, **avec vérification du DOM** ; l'Entrée bascule sur le bouton Envoyer si le texte reste dans le champ.

Sécurités anti-dérive (v0.3) : chaque action vérifie que l'élément porte toujours le même libellé qu'au moment de la numérotation — si la page a bougé, l'action est annulée au lieu de frapper le mauvais élément ; coller le JSON du Pont dans un champ de la page (ex. Discord) est intercepté et annulé ; l'Entrée refuse de partir si le champ contient du JSON ; `🔄` invalide un plan en attente. `{"type":"ecrire","cible":"textbox","texte":"..."}` vise la zone de message sans numéro. Un curseur animé montre en temps réel où l'IA agit (case « curseur » pour le désactiver), le panneau est déplaçable par sa barre de titre et protégé par Shadow DOM.

## Horde CLI (hors navigateur, Termux / Linux)

`termux/horde-cli.py` : le même cerveau IA dans le terminal, sans navigateur — idéal sur un Chromebook équipé de Termux. Python standard uniquement, aucune dépendance.

```bash
pkg install python
python termux/horde-cli.py
```

- Conversation multi-tours avec historique persistant (`~/.horde_cli_history.json`), commandes `/nouvelle` et `/quit`.
- Personnalisable par variables d'environnement : `HORDE_API_URL` (tout endpoint compatible OpenAI), `HORDE_KEY`, `HORDE_MODEL`.

## Confidentialité

- Aucune donnée n'est envoyée ailleurs qu'à l'API AI Horde choisie.
- La clé API reste dans le stockage local de votre navigateur.
- Les pages que Horde visite ne sont décrites à l'IA que sous forme de texte simplifié.
