/**
 * Calendar Week — fenêtre de préférences (libadwaita).
 *
 * Quatre pages : Général, Apparence, Calendriers, Avancé.
 * Tous les réglages sont appliqués immédiatement par l'extension, sans
 * redémarrage : elle écoute les changements de GSettings.
 */
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {validHex, paletteColor, shortId} from './utils.js';

/* ------------------------------------------------------------------ */
/* Fabriques de lignes                                                 */
/* ------------------------------------------------------------------ */

/** Gdk.RGBA → '#rrggbb'. */
function rgbaToHex(rgba) {
    return '#' + [rgba.red, rgba.green, rgba.blue]
        .map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
}

/** '#rrggbb' → Gdk.RGBA. */
function hexToRgba(hex) {
    const rgba = new Gdk.RGBA();
    rgba.parse(hex);
    return rgba;
}

/** Bouton sélecteur de couleur (sans transparence). */
function makeColorButton(hex) {
    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({with_alpha: false}),
        valign: Gtk.Align.CENTER,
        rgba: hexToRgba(hex),
    });
    return button;
}

/** Bouton « rétablir » discret. */
function makeResetButton() {
    return new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: 'Rétablir la valeur par défaut',
        css_classes: ['flat'],
    });
}

/**
 * Ligne « couleur » liée à une clé GSettings de type chaîne (#rrggbb).
 * `fallback` est la couleur affichée quand la clé est vide.
 */
function colorRow(settings, key, title, subtitle, fallback) {
    const row = new Adw.ActionRow({title, subtitle});
    const current = () => validHex(settings.get_string(key), fallback);
    const button = makeColorButton(current());
    const reset = makeResetButton();

    // Évite d'écrire dans GSettings quand c'est nous qui changeons la couleur affichée.
    let updating = false;
    button.connect('notify::rgba', () => {
        if (!updating) settings.set_string(key, rgbaToHex(button.rgba));
    });
    reset.connect('clicked', () => {
        settings.reset(key);
        updating = true;
        button.rgba = hexToRgba(current());
        updating = false;
    });
    row.add_suffix(reset);
    row.add_suffix(button);
    return row;
}

/** Liste déroulante liée à une clé (chaîne ou entier) avec libellés. */
function comboRow(settings, key, title, subtitle, labels, values) {
    const row = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(labels)});
    const isInt = typeof values[0] === 'number';
    const read = () => (isInt ? settings.get_int(key) : settings.get_string(key));
    row.selected = Math.max(0, values.indexOf(read()));
    row.connect('notify::selected', () => {
        const value = values[row.selected];
        if (isInt) settings.set_int(key, value);
        else settings.set_string(key, value);
    });
    return row;
}

function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, subtitle, lower, upper, step = 1) {
    const row = new Adw.SpinRow({
        title, subtitle,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

/** Page contenant un ou plusieurs groupes de lignes. */
function makePage(title, icon, groups) {
    const page = new Adw.PreferencesPage({title, icon_name: icon});
    for (const [groupProps, rows] of groups) {
        const group = new Adw.PreferencesGroup(groupProps);
        for (const row of rows) group.add(row);
        page.add(group);
    }
    return page;
}

/* ------------------------------------------------------------------ */
/* Fenêtre                                                             */
/* ------------------------------------------------------------------ */

export default class CalendarWeekPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(680, 760);

        window.add(this._generalPage(settings));
        window.add(this._appearancePage(settings));
        window.add(this._calendarsPage(settings));
        window.add(this._advancedPage(settings, window));
    }

    /* ----- Page 1 : Général ----- */
    _generalPage(settings) {
        return makePage('Général', 'preferences-system-symbolic', [
            [{title: 'Barre supérieure', description: 'Emplacement du bouton de l’extension.'}, [
                comboRow(settings, 'panel-box', 'Zone', null,
                    ['Gauche', 'Centre', 'Droite'], ['left', 'center', 'right']),
                spinRow(settings, 'panel-index', 'Position', 'Ordre dans la zone choisie', 0, 20),
                switchRow(settings, 'show-week-in-panel', 'Numéro de semaine',
                    'Affiche « S52 » à côté de l’icône'),
            ]],
            [{title: 'Comportement'}, [
                comboRow(settings, 'default-view', 'Vue par défaut', null,
                    ['Mois', 'Semaine', 'Jour', 'Événements'], ['month', 'week', 'day', 'events']),
                switchRow(settings, 'reset-to-today-on-open', 'Revenir à aujourd’hui',
                    'À chaque ouverture de la bulle'),
                switchRow(settings, 'auto-scroll-now', 'Centrer sur l’heure actuelle',
                    'Fait défiler la grille jusqu’à la barre rouge à l’ouverture'),
            ]],
            [{title: 'Semaine et heure'}, [
                comboRow(settings, 'first-day', 'Premier jour de la semaine', null,
                    ['Lundi', 'Dimanche', 'Samedi'], [1, 0, 6]),
                switchRow(settings, 'show-weekends', 'Afficher le week-end',
                    'Masque samedi et dimanche dans la vue Semaine'),
                switchRow(settings, 'time-format-24h', 'Format 24 heures',
                    'Désactivé : format AM/PM'),
            ]],
        ]);
    }

    /* ----- Page 2 : Apparence ----- */
    _appearancePage(settings) {
        // Langue : entrée texte validée à la sortie du champ.
        const locale = new Adw.EntryRow({title: 'Langue des dates (ex. fr-FR, en-GB — vide : système)', show_apply_button: true});
        locale.text = settings.get_string('locale');
        locale.connect('apply', () => settings.set_string('locale', locale.text.trim()));

        return makePage('Apparence', 'applications-graphics-symbolic', [
            [{title: 'Thème'}, [
                comboRow(settings, 'theme', 'Thème de la bulle', 'Automatique : suit le mode sombre de GNOME',
                    ['Sombre', 'Clair', 'Automatique'], ['dark', 'light', 'auto']),
                colorRow(settings, 'background-color', 'Couleur de fond', 'Par défaut : selon le thème', '#16171a'),
                colorRow(settings, 'accent-color', 'Couleur d’accentuation', 'Onglet actif, jour courant, bouton Ajouter', '#3b82f6'),
                colorRow(settings, 'default-event-color', 'Événements locaux', 'Couleur de ceux que tu ajoutes ici', '#3b82f6'),
                locale,
            ]],
            [{title: 'Heure actuelle'}, [
                switchRow(settings, 'show-now-line', 'Afficher la barre',
                    'Trait et pastille d’heure sur la grille, mis à jour en continu'),
                colorRow(settings, 'now-line-color', 'Couleur de la barre', null, '#ef4444'),
                switchRow(settings, 'dim-past-events', 'Atténuer les événements terminés', null),
            ]],
            [{title: 'Grille et dimensions'}, [
                spinRow(settings, 'start-hour', 'Première heure', 'Début de la plage affichée', 0, 22),
                spinRow(settings, 'end-hour', 'Dernière heure', 'Fin de la plage affichée', 1, 24),
                spinRow(settings, 'hour-height', 'Hauteur d’une heure', 'En pixels : plus grand = événements plus lisibles', 30, 100, 2),
                spinRow(settings, 'popup-width', 'Largeur de la bulle', 'En % de la largeur de l’écran', 50, 100, 2),
                spinRow(settings, 'default-duration', 'Durée par défaut', 'En minutes, pour les événements locaux', 15, 480, 15),
            ]],
        ]);
    }

    /* ----- Page 3 : Calendriers ----- */
    _calendarsPage(settings) {
        const ids = settings.get_strv('calendar-ids');
        const rows = [];

        if (ids.length === 0) {
            rows.push(new Adw.ActionRow({
                title: 'Aucun calendrier détecté',
                subtitle: 'Ouvre la bulle Calendar Week une fois, puis rouvre cette fenêtre.',
            }));
        }

        for (const id of ids) rows.push(this._calendarRow(settings, id));

        return makePage('Calendriers', 'x-office-calendar-symbolic', [
            [{
                title: 'Calendriers détectés',
                description: 'Renomme, recolore ou masque chaque calendrier. Les identifiants viennent de GNOME.',
            }, rows],
        ]);
    }

    /** Une ligne = nom affiché + couleur + visibilité d'un calendrier. */
    _calendarRow(settings, id) {
        const readMap = key => settings.get_value(key).deep_unpack();
        const writeMap = (key, map) => settings.set_value(key, new GLib.Variant('a{ss}', map));

        const label = id === 'local' ? 'Événements locaux' : shortId(id);
        const row = new Adw.EntryRow({title: `Nom affiché · ${label}`, show_apply_button: true});
        row.text = readMap('calendar-names')[id] ?? '';
        row.connect('apply', () => {
            const names = readMap('calendar-names');
            const value = row.text.trim();
            if (value) names[id] = value;
            else delete names[id];
            writeMap('calendar-names', names);
        });

        // Couleur : celle choisie, sinon celle que l'extension utiliserait.
        const shown = () => validHex(readMap('calendar-colors')[id], null) ??
            (id === 'local' ? validHex(settings.get_string('default-event-color'), '#3b82f6') : paletteColor(id));
        const colorButton = makeColorButton(shown());
        const reset = makeResetButton();
        let updating = false;
        colorButton.connect('notify::rgba', () => {
            if (updating) return;
            const colors = readMap('calendar-colors');
            colors[id] = rgbaToHex(colorButton.rgba);
            writeMap('calendar-colors', colors);
        });
        reset.connect('clicked', () => {
            const colors = readMap('calendar-colors');
            delete colors[id];
            writeMap('calendar-colors', colors);
            updating = true;
            colorButton.rgba = hexToRgba(shown());
            updating = false;
        });

        // Visibilité.
        const visible = new Gtk.Switch({
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Afficher ce calendrier',
            active: !settings.get_strv('hidden-calendars').includes(id),
        });
        visible.connect('notify::active', () => {
            const hidden = new Set(settings.get_strv('hidden-calendars'));
            if (visible.active) hidden.delete(id);
            else hidden.add(id);
            settings.set_strv('hidden-calendars', [...hidden]);
        });

        row.add_suffix(reset);
        row.add_suffix(colorButton);
        row.add_suffix(visible);
        return row;
    }

    /* ----- Page 4 : Avancé ----- */
    _advancedPage(settings, window) {
        const actionRow = (title, subtitle, buttonLabel, style, onClick) => {
            const row = new Adw.ActionRow({title, subtitle});
            const button = new Gtk.Button({label: buttonLabel, valign: Gtk.Align.CENTER, css_classes: [style]});
            button.connect('clicked', onClick);
            row.add_suffix(button);
            row.activatable_widget = button;
            return row;
        };

        const refresh = actionRow(
            'Actualiser les événements',
            'Recharge les calendriers depuis GNOME sans redémarrer la session.',
            'Actualiser', 'suggested-action',
            () => {
                settings.set_int('refresh-count', settings.get_int('refresh-count') + 1);
                window.add_toast(new Adw.Toast({title: 'Actualisation demandée'}));
            });

        const clearLocal = actionRow(
            'Supprimer les événements locaux',
            'Efface tous les événements ajoutés depuis la bulle (ceux de GNOME ne sont pas touchés).',
            'Supprimer', 'destructive-action',
            () => {
                settings.set_string('custom-events', '[]');
                window.add_toast(new Adw.Toast({title: 'Événements locaux supprimés'}));
            });

        const resetAll = actionRow(
            'Réinitialiser les réglages',
            'Rétablit les valeurs par défaut. Les événements locaux sont conservés.',
            'Réinitialiser', 'destructive-action',
            () => {
                const keep = new Set(['custom-events', 'calendar-ids', 'refresh-count']);
                for (const key of settings.list_keys()) if (!keep.has(key)) settings.reset(key);
                window.add_toast(new Adw.Toast({title: 'Réglages réinitialisés — rouvre cette fenêtre'}));
            });

        return makePage('Avancé', 'emblem-system-symbolic', [
            [{title: 'Données'}, [refresh, clearLocal]],
            [{title: 'Réinitialisation'}, [resetAll]],
        ]);
    }
}
