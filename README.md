# Maison

Une petite application pour partager les tâches de la maison à deux : qui fait quoi, quand, et ce qui est fait.
Elle s'installe sur l'écran d'accueil de l'iPhone et d'Android, et se synchronise en temps réel entre vos deux téléphones.

**Ce qu'il y a dedans**
- **Accueil** : ta journée (ce qui est pour toi ou à deux, et ce qui est en retard), ce que l'autre a de prévu, la répartition de la semaine, les rappels et les notes.
- **Calendrier** : vue semaine et vue mois, une couleur par personne. On peut n'afficher que le calendrier de l'un ou de l'autre (« Tous » / prénom).
- **Catégories** : ménage, rendez-vous, administratif, budget, sport, courses. Une heure peut être ajoutée (facultatif).
- **Cadenas** dans la fiche : un élément pour soi peut être rendu privé. L'autre voit seulement « Privé » et l'heure.
- **Listes** : les courses, rangées par magasin.
- **Budget** : l'onglet est là, la page viendra plus tard.
- Répétitions : chaque jour, chaque semaine, toutes les 2 semaines, chaque mois, tous les 3 mois.
- Mode clair/sombre (Réglages), indicateur de sauvegarde en haut, copies automatiques, export/import.

---

## 1. Mise en place (une seule fois)

### Firebase
1. Projet créé sur [console.firebase.google.com](https://console.firebase.google.com) (forfait gratuit Spark, sans carte bancaire).
2. **Authentication** → méthode **E-mail/Mot de passe** activée → les deux comptes ajoutés à la main dans l'onglet **Utilisateurs**.
3. **Firestore Database** créée en **mode production**, emplacement `europe-west9 (Paris)`.
4. **Règles** : ouvrir *Firestore Database → Règles*, coller le contenu du fichier [`firestore.rules`](firestore.rules), remplacer `UID_PERSONNE_1` et `UID_PERSONNE_2` par vos deux UID (*Authentication → Utilisateurs*, colonne « UID utilisateur »), puis **Publier**.
   ⚠️ Les vrais UID restent uniquement dans la console Firebase, jamais dans ce dépôt.
5. **Configuration** : *Paramètres du projet → Vos applications → Web (`</>`)* → copier les valeurs de `firebaseConfig` dans [`firebase-config.js`](firebase-config.js).

### GitHub Pages
*Settings → Pages → Source : Deploy from a branch → Branch : `main` / `(root)` → Save.*
Au bout d'une minute, l'app est en ligne sur `https://aiko243.github.io/maison/`.

### Sur vos téléphones
- **iPhone** : ouvrir le lien dans **Safari** → bouton Partager → **Sur l'écran d'accueil**.
- **Android** : ouvrir le lien dans **Chrome** → menu ⋮ → **Installer l'application**.

Au premier lancement, chacun se connecte avec son e-mail et son mot de passe, puis choisit son prénom et sa couleur. Les prénoms sont enregistrés dans votre base, pas dans le code.

---

## 2. La sécurité, en clair

| Mesure | Ce que ça veut dire pour vous |
|---|---|
| Pas d'écran d'inscription | Les deux comptes ont été créés à la main. Personne ne peut s'inscrire depuis l'app. |
| Liste blanche dans les règles Firestore | Seuls vos deux comptes peuvent lire ou écrire. Un inconnu, même connecté, ne voit rien. C'est le vrai verrou. |
| Contrôle de chaque donnée | La base refuse tout ce qui n'a pas la bonne forme (titre trop long, date invalide, personne inconnue…). |
| Aucun effacement définitif | La base interdit de supprimer une tâche : elle est seulement masquée, donc récupérable. |
| Copies verrouillées | Une copie de sauvegarde ne peut jamais être modifiée, et ne peut être supprimée qu'après 35 jours. |
| Éléments privés | Le vrai titre d'un élément privé est rangé à part, et la base refuse de le montrer à l'autre compte. Ce n'est pas qu'un affichage : même en trafiquant l'app, il ne pourrait pas le lire. |
| Pas de secret dans le code | La « clé » de `firebase-config.js` n'est qu'un identifiant de projet, prévu pour être public. |
| HTTPS | GitHub Pages chiffre toutes les connexions. |
| Politique de contenu (CSP) | Le navigateur refuse d'exécuter du code venant d'un autre site que le vôtre et Firebase. |
| Textes affichés « tels quels » | Ce que vous tapez n'est jamais interprété comme du code (protection contre l'injection). |
| Mot de passe oublié | Lien de réinitialisation envoyé par e-mail, sans révéler si le compte existe. |

**Conseils** : mots de passe longs (12 caractères minimum) et différents de vos autres comptes. Dans la console Firebase, *Authentication → Paramètres → Actions des utilisateurs* : décochez « Activer la création (inscription) » si l'option est proposée.

---

## 3. Les sauvegardes

| Niveau | Comment ça marche |
|---|---|
| **En ligne, en continu** | Chaque modification part sur Firebase en quelques secondes. Hors ligne, elle est gardée sur le téléphone et envoyée toute seule au retour du réseau. |
| **Copie automatique par jour** | À la première ouverture de la journée, l'app enregistre une copie complète (tâches, notes, rappels, actions, courses). Les 35 derniers jours sont conservés. (Les sauvegardes intégrées de Firebase sont payantes : c'est l'alternative gratuite.) |
| **Éléments privés** | Chacun a en plus sa propre copie du jour de ses éléments privés, que lui seul peut lire. Elle est remise en place quand on restaure la copie du même jour. |
| **Fichier sur l'appareil** | *⋯ → Télécharger une copie* : un fichier `.json` à garder dans Fichiers, Drive, etc. Indispensable en cas de problème avec le compte Firebase lui-même. Conseil : une fois par mois. |
| **Restaurer** | *⋯ → Copies en ligne → Restaurer*, ou *Importer un fichier*. Avant chaque restauration, une copie de l'état actuel est faite automatiquement : on peut toujours revenir en arrière. |

**En haut de l'écran** : le wi-fi (connexion), le nuage (sauvegarde) et la lune / le soleil pour passer en sombre ou en clair. Touchez le wi-fi ou le nuage pour le détail :
- 🟢 *Sauvegardé à 19:24* — tout est en ligne
- 🟠 *Enregistrement…* / *Hors ligne · en attente d'envoi* — gardé sur le téléphone, partira tout seul
- ⚪ *Hors ligne* — rien en attente
- 🔴 *Échec de l'enregistrement* — une modification a été refusée

**Notes partagées** : elles sont protégées comme le reste (visibles par vous deux uniquement), mais évitez d'y mettre des codes bancaires ou des mots de passe importants.

**Mises à jour de l'app** : le code est sur GitHub, les données sur Firebase. Mettre à jour l'un ne touche jamais l'autre. Les nouvelles versions ajouteront des informations aux tâches sans jamais en effacer.

---

## 4. Fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | Les écrans |
| `style.css` | L'apparence (clair et sombre) |
| `app.js` | Le fonctionnement |
| `firebase-config.js` | L'adresse de votre projet Firebase |
| `firestore.rules` | Modèle des règles de sécurité (à coller dans la console, à refaire quand ce fichier change) |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installation sur l'écran d'accueil et ouverture hors ligne |
| `fonts/` | Les polices (Literata, Barlow Semi Condensed, licence OFL), hébergées ici pour ne rien charger ailleurs |

À chaque modif du CSS ou du JS, augmenter le `?v=` dans `index.html` et la `VERSION` de `sw.js`, sinon les téléphones gardent l'ancienne version.

---

## 5. Passer à la version 3 (dans cet ordre)

1. **Règles d'abord** : Firestore → Règles, coller le nouveau `firestore.rules`, remettre vos deux UID, **Publier**. Sans ça, l'enregistrement des catégories, heures et éléments privés sera refusé.
2. **Ensuite le code** : fusionner la mise à jour sur `main` (GitHub Pages la met en ligne en une minute).
3. Sur chaque téléphone, fermer et rouvrir l'app une fois.

Vos tâches existantes ne bougent pas : elles sont rangées dans « Ménage » et gardent tout leur historique.
