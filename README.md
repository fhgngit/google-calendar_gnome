# Calendar Week

Extension GNOME Shell qui affiche un agenda (mois, semaine, jour, liste) dans une bulle de la barre supérieure, avec une **barre rouge indiquant l'heure actuelle**.

Elle lit les calendriers exposés par `org.gnome.Shell.CalendarServer`, donc tous ceux configurés dans GNOME (Comptes en ligne → Google, Nextcloud, etc.). Aucune authentification n'est gérée par l'extension : elle est en lecture seule.

## Compatibilité

GNOME Shell 46 (testé sur le principe, Wayland). Les autres versions ne sont pas vérifiées.

## Installation

```sh
./build.sh --install
```

Puis ouvre une nouvelle session (déconnexion / reconnexion). Le paquet est créé dans `dist/`.

> Sous Wayland, GNOME Shell met le code des extensions en cache : `disable` puis `enable` ne recharge **pas** `extension.js`. Les réglages et `prefs.js`, eux, s'appliquent immédiatement.

## Fonctionnalités

- Vues Mois, Semaine, Jour et Événements (liste groupée par jour).
- Barre de l'heure actuelle (trait, point, pastille d'heure), mise à jour toutes les 30 s, avec centrage automatique à l'ouverture.
- Événements locaux ajoutables depuis la bulle (stockés dans GSettings, jamais envoyés).
- Clic sur un jour (en-tête ou case du mois) → vue Jour.

## Réglages

Ouvre les préférences : `gnome-extensions prefs calendar-week@local`.

| Page | Réglages |
| --- | --- |
| Général | zone/position du bouton, numéro de semaine dans la barre, vue par défaut, retour à aujourd'hui, centrage sur l'heure, premier jour, week-end, format 24 h |
| Apparence | thème sombre/clair/auto, couleur de fond, accent, couleur des événements locaux, barre « maintenant » (activation, couleur), atténuation des événements passés, plage horaire, hauteur d'une heure, largeur, durée par défaut, langue |
| Calendriers | pour chaque calendrier : nom affiché, couleur, visibilité |
| Avancé | actualiser, supprimer les événements locaux, tout réinitialiser |

Pour voir un calendrier dans la page « Calendriers », ouvre la bulle une fois.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `extension.js` | logique de l'extension et rendu |
| `utils.js` | fonctions pures (couleurs, dates, chevauchements), partagées avec `prefs.js` |
| `prefs.js` | fenêtre de préférences |
| `stylesheet.css` | styles (thèmes sombre et clair) |
| `schemas/*.gschema.xml` | définition des réglages |
| `build.sh` | construit (et installe) le paquet |
