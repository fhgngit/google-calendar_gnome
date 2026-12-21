#!/bin/sh
# Calendar Week — construit le paquet .zip, et l'installe avec --install.
#
#   ./build.sh            → crée dist/calendar-week@local.shell-extension.zip
#   ./build.sh --install  → crée le paquet puis l'installe avec gnome-extensions
set -eu
cd "$(dirname "$0")"

UUID="calendar-week@local"
ZIP="dist/$UUID.shell-extension.zip"
SCHEMA_DIR="schemas"
COMPILED="$SCHEMA_DIR/gschemas.compiled"

# Vérifie le schéma (erreur claire si une clé est invalide).
glib-compile-schemas --strict --dry-run "$SCHEMA_DIR"

# Le fichier compilé est généré à la volée : on l'inclut dans le zip
# (compatible avec toute installation) puis on le supprime des sources.
glib-compile-schemas "$SCHEMA_DIR"
trap 'rm -f "$COMPILED"' EXIT

mkdir -p dist
rm -f "$ZIP"
zip -q -r "$ZIP" metadata.json extension.js utils.js prefs.js stylesheet.css "$SCHEMA_DIR"
echo "Paquet créé : $ZIP"

if [ "${1:-}" = "--install" ]; then
    gnome-extensions install --force "$ZIP"
    echo "Installé. Les changements de extension.js, utils.js et stylesheet.css"
    echo "ne sont pris en compte qu'après une nouvelle ouverture de session (Wayland)."
    echo "Les préférences (prefs.js) et les réglages s'appliquent immédiatement."
    gnome-extensions enable "$UUID" || true
fi
