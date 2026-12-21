/**
 * Calendar Week — extension GNOME Shell 46.
 *
 * Affiche une bulle d'agenda (mois / semaine / jour / liste) dans la barre
 * supérieure. Les événements viennent de `org.gnome.Shell.CalendarServer`,
 * donc de tous les calendriers configurés dans GNOME (Comptes en ligne,
 * Évolution, etc.). Aucun jeton ni mot de passe n'est géré ici.
 *
 * Organisation du fichier :
 *   1. Constantes
 *   2. Classe CalendarWeekExtension
 *        - cycle de vie (enable / disable)
 *        - réglages et thème
 *        - connexion D-Bus et chargement des événements
 *        - construction du menu
 *        - rendu des vues (mois, grille horaire, liste)
 *        - barre « heure actuelle »
 *        - événements locaux
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {
    HOUR, validHex, withAlpha, readableTextColor, paletteColor, shortId,
    startOfDay, addDays, toSec, weekStart, isoWeekNumber, tzLabel,
    formatTime, formatHourLabel, capitalize, cleanTitle,
    isAllDayEvent, computeOverlapClusters,
} from './utils.js';

/* ================================================================== */
/* 1. Constantes                                                       */
/* ================================================================== */

// Interface D-Bus exposée par gnome-shell pour lire les calendriers.
const CALENDAR_IFACE = `<node><interface name="org.gnome.Shell.CalendarServer">
<method name="SetTimeRange"><arg type="x" direction="in"/><arg type="x" direction="in"/><arg type="b" direction="in"/></method>
<signal name="EventsAddedOrUpdated"><arg type="a(ssxxa{sv})"/></signal>
<signal name="EventsRemoved"><arg type="as"/></signal>
</interface></node>`;

const TIME_COL_W = 56;          // largeur de la colonne des heures (px)
const ALLDAY_LANE_H = 28;       // hauteur d'une ligne « toute la journée » (px)
const TICK_SECONDS = 30;        // période de mise à jour de la barre « maintenant »
const LOCAL_ID = 'local';       // identifiant du « calendrier » des événements locaux
const MAX_MONTH_PILLS = 3;      // événements affichés par case dans la vue Mois

const DEFAULT_BG = {dark: '#16171a', light: '#ffffff'};

const TIME_VIEWS = ['month', 'week', 'day', 'events'];
const TAB_LABELS = {month: 'Mois', week: 'Semaine', day: 'Jour', events: 'Événements'};

/** Interprète la langue demandée ; vide → langue du système ; invalide → fr-FR. */
function resolveLocale(preferred) {
    const wanted = preferred?.trim() || GLib.get_language_names()[0]?.split('.')[0].replace('_', '-');
    try {
        return Intl.DateTimeFormat.supportedLocalesOf([wanted]).length ? wanted : 'fr-FR';
    } catch (_e) {
        return 'fr-FR';
    }
}

/* ================================================================== */
/* 2. Extension                                                        */
/* ================================================================== */

export default class CalendarWeekExtension extends Extension {
    /* -------------------------------------------------------------- */
    /* Cycle de vie                                                    */
    /* -------------------------------------------------------------- */

    enable() {
        this._settings = this.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._events = new Map();       // id → événement fourni par GNOME
        this._timers = {render: 0, scroll: 0, tick: 0};
        this._cfg = this._readConfig();
        this._view = this._settings.get_string('default-view');
        this._cursor = startOfDay(new Date());
        this._lastRangeKey = '';
        this._lastRange = null;         // dernière plage demandée au serveur
        this._pendingRange = null;      // plage demandée avant que le proxy soit prêt
        this._pendingScroll = false;    // centrer sur « maintenant » au prochain rendu
        this._nowCtx = null;            // état de la barre « maintenant »
        this._renderedDay = 0;

        this._settingsId = this._settings.connect('changed', (_s, key) => this._onSettingChanged(key));

        // Thème « auto » : suivre le mode sombre/clair de GNOME.
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._interfaceId = this._interfaceSettings.connect('changed::color-scheme', () => {
            if (this._cfg.theme === 'auto') {
                this._applyTheme();
                this._render();
            }
        });

        this._connectProxy();
        this._rebuildButton();

        // Un seul minuteur périodique : barre « maintenant », libellé de la barre, minuit.
        this._timers.tick = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECONDS, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        // Annule les appels D-Bus en cours : leurs callbacks ne toucheront plus rien.
        this._cancellable?.cancel();
        this._cancellable = null;

        for (const name of Object.keys(this._timers ?? {})) this._clearTimer(name);
        this._timers = null;

        if (this._settingsId) this._settings.disconnect(this._settingsId);
        if (this._interfaceId) this._interfaceSettings.disconnect(this._interfaceId);
        if (this._proxy) {
            if (this._signalId) this._proxy.disconnect(this._signalId);
            if (this._ownerId) this._proxy.disconnect(this._ownerId);
        }

        this._button?.destroy();

        this._settings = this._settingsId = null;
        this._interfaceSettings = this._interfaceId = null;
        this._proxy = this._signalId = this._ownerId = null;
        this._button = this._popupBox = this._scroll = this._grid = this._details = null;
        this._addForm = this._tabButtons = this._nowCtx = this._events = null;
    }

    /* -------------------------------------------------------------- */
    /* Minuteurs                                                       */
    /* -------------------------------------------------------------- */

    _setTimer(name, ms, callback) {
        if (!this._timers) return; // extension désactivée entre-temps
        this._clearTimer(name);
        this._timers[name] = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers[name] = 0;
            callback();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimer(name) {
        if (this._timers?.[name]) {
            GLib.source_remove(this._timers[name]);
            this._timers[name] = 0;
        }
    }

    /** Regroupe plusieurs mises à jour proches en un seul rendu. */
    _scheduleRender(delay = 35) {
        this._setTimer('render', delay, () => this._render());
    }

    /** Appelé toutes les TICK_SECONDS secondes. */
    _tick() {
        this._updatePanelLabel();
        if (!this._button?.menu?.isOpen) return;
        // Minuit passé : « aujourd'hui » a changé, il faut tout redessiner.
        if (startOfDay(new Date()).getTime() !== this._renderedDay) this._render();
        else this._updateNowLine();
    }

    /* -------------------------------------------------------------- */
    /* Réglages et thème                                               */
    /* -------------------------------------------------------------- */

    /** Lit tous les réglages une fois, pour ne pas interroger GSettings à chaque case. */
    _readConfig() {
        const s = this._settings;
        const startHour = s.get_int('start-hour');
        return {
            firstDay: s.get_int('first-day'),
            showWeekends: s.get_boolean('show-weekends'),
            use24h: s.get_boolean('time-format-24h'),
            locale: resolveLocale(s.get_string('locale')),
            startHour,
            endHour: Math.max(startHour + 1, s.get_int('end-hour')),
            pph: s.get_int('hour-height'),
            widthPct: s.get_int('popup-width'),
            theme: s.get_string('theme'),
            bg: validHex(s.get_string('background-color'), ''),
            accent: validHex(s.get_string('accent-color'), '#3b82f6'),
            defaultColor: validHex(s.get_string('default-event-color'), '#3b82f6'),
            showNow: s.get_boolean('show-now-line'),
            nowColor: validHex(s.get_string('now-line-color'), '#ef4444'),
            dimPast: s.get_boolean('dim-past-events'),
            autoScroll: s.get_boolean('auto-scroll-now'),
            resetOnOpen: s.get_boolean('reset-to-today-on-open'),
            defaultDuration: s.get_int('default-duration'),
            showWeekInPanel: s.get_boolean('show-week-in-panel'),
            colors: s.get_value('calendar-colors').deep_unpack(),
            names: s.get_value('calendar-names').deep_unpack(),
            hidden: new Set(s.get_strv('hidden-calendars')),
        };
    }

    _onSettingChanged(key) {
        switch (key) {
        case 'panel-box':
        case 'panel-index':
        case 'show-week-in-panel':
            this._cfg = this._readConfig();
            this._rebuildButton();
            break;
        case 'refresh-count':
            this._load(true);
            break;
        case 'calendar-ids':
        case 'default-view':
            break; // rien à redessiner
        default:
            this._cfg = this._readConfig();
            this._applyTheme();
            this._applyLayout();
            this._render();
        }
    }

    _isLight() {
        const theme = this._cfg.theme;
        if (theme === 'auto')
            return this._interfaceSettings.get_string('color-scheme') !== 'prefer-dark';
        return theme === 'light';
    }

    /** Applique thème clair/sombre et couleur de fond à la bulle. */
    _applyTheme() {
        if (!this._popupBox) return;
        const light = this._isLight();
        if (light) this._popupBox.add_style_class_name('calendar-week-light');
        else this._popupBox.remove_style_class_name('calendar-week-light');
        const bg = this._cfg.bg || DEFAULT_BG[light ? 'light' : 'dark'];
        this._popupBox.set_style(`background-color: ${bg};`);
        this._syncTabs();
    }

    /** Dimensions de la bulle selon l'écran et les réglages. */
    _layoutMetrics() {
        const monitor = Main.layoutManager.primaryMonitor ?? {width: 1920, height: 1080};
        const popupW = Math.max(700, Math.min(1400, Math.round(monitor.width * this._cfg.widthPct / 100)));
        const scrollMaxH = Math.max(340, Math.min(640, Math.round(monitor.height * 0.58)));
        return {popupW, scrollMaxH};
    }

    _applyLayout() {
        if (!this._popupBox) return;
        const {popupW, scrollMaxH} = this._layoutMetrics();
        this._popupBox.set_width(popupW);
        this._scroll.set_style(`max-height: ${scrollMaxH}px;`);
    }

    /* -------------------------------------------------------------- */
    /* D-Bus : proxy et chargement des événements                      */
    /* -------------------------------------------------------------- */

    /** Création asynchrone du proxy : ne bloque jamais le Shell. */
    _connectProxy() {
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            Gio.DBusNodeInfo.new_for_xml(CALENDAR_IFACE).interfaces[0],
            'org.gnome.Shell.CalendarServer',
            '/org/gnome/Shell/CalendarServer',
            'org.gnome.Shell.CalendarServer',
            this._cancellable,
            (_source, result) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`Calendar Week : connexion D-Bus impossible : ${e.message}`);
                    return;
                }
                this._signalId = this._proxy.connect('g-signal', (_p, _sender, signal, params) =>
                    this._onDBusSignal(signal, params));
                // Si le service redémarre, on redemande la plage courante.
                this._ownerId = this._proxy.connect('notify::g-name-owner', () => {
                    if (this._proxy.g_name_owner && this._lastRange)
                        this._requestRange(this._lastRange.start, this._lastRange.end, true);
                });
                if (this._pendingRange) {
                    const {start, end, force} = this._pendingRange;
                    this._pendingRange = null;
                    this._requestRange(start, end, force);
                }
            }
        );
    }

    _onDBusSignal(signal, params) {
        if (!this._events) return;
        if (signal === 'EventsAddedOrUpdated') {
            for (const [id, summary, begin, finish] of params.deep_unpack()[0]) {
                this._events.set(id, {
                    id,
                    calendarId: id.split('\n')[0],
                    summary: cleanTitle(summary),
                    begin,
                    finish,
                    isAllDay: isAllDayEvent(begin, finish),
                    custom: false,
                });
            }
            this._rememberCalendars();
            this._scheduleRender();
        } else if (signal === 'EventsRemoved') {
            for (const id of params.deep_unpack()[0]) this._events.delete(id);
            this._scheduleRender();
        }
    }

    /** Mémorise les calendriers vus, pour que les préférences puissent les lister. */
    _rememberCalendars() {
        const ids = new Set([LOCAL_ID]);
        for (const e of this._events.values()) if (e.calendarId) ids.add(e.calendarId);
        const known = this._settings.get_strv('calendar-ids');
        const merged = [...new Set([...known, ...ids])].sort();
        if (JSON.stringify(merged) !== JSON.stringify(known))
            this._settings.set_strv('calendar-ids', merged);
    }

    /** Demande au serveur d'envoyer les événements de [start, end[. */
    _requestRange(start, end, force) {
        this._lastRange = {start, end};
        if (!this._proxy) {
            this._pendingRange = {start, end, force};
            return;
        }
        this._proxy.call(
            'SetTimeRange',
            new GLib.Variant('(xxb)', [start, end, force]),
            Gio.DBusCallFlags.NONE,
            15000,
            this._cancellable,
            (proxy, result) => {
                try {
                    proxy.call_finish(result);
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    console.error(`Calendar Week : SetTimeRange a échoué : ${e.message}`);
                    this._showStatus('Service de calendrier indisponible.');
                    return;
                }
                // Le serveur n'émet aucun signal pour une plage vide : on redessine
                // donc de toute façon, sinon « Chargement… » resterait affiché.
                this._scheduleRender(250);
            }
        );
    }

    /** Plage [start, end[ (en secondes) nécessaire à la vue courante. */
    _currentRange() {
        const cfg = this._cfg;
        let first;
        let count;
        if (this._view === 'day') {
            first = startOfDay(this._cursor);
            count = 1;
        } else if (this._view === 'month') {
            first = weekStart(new Date(this._cursor.getFullYear(), this._cursor.getMonth(), 1), cfg.firstDay);
            count = 42;
        } else {
            first = weekStart(this._cursor, cfg.firstDay);
            count = 7;
        }
        return {start: toSec(first), end: toSec(addDays(first, count)), first};
    }

    /** Met à jour les titres puis demande/affiche les événements de la période. */
    _load(force = false) {
        if (!this._grid) return;
        this._updateTitle();

        const {start, end} = this._currentRange();
        const key = `${start}-${end}`;
        if (this._lastRangeKey !== key) {
            this._lastRangeKey = key;
            this._events.clear();
            this._showStatus('Chargement…');
        } else {
            this._render();
        }
        this._requestRange(start, end, force);
    }

    /* -------------------------------------------------------------- */
    /* Bouton de la barre supérieure                                   */
    /* -------------------------------------------------------------- */

    _rebuildButton() {
        const wasOpen = this._button?.menu?.isOpen ?? false;
        this._clearTimer('render');
        this._clearTimer('scroll');
        this._button?.destroy();
        this._nowCtx = null;

        this._button = new PanelMenu.Button(0, 'Agenda hebdomadaire', false);
        const content = new St.BoxLayout({style_class: 'calendar-week-panel-btn'});
        content.add_child(new St.Icon({
            icon_name: 'x-office-calendar-symbolic',
            style_class: 'system-status-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._panelLabel = null;
        if (this._cfg.showWeekInPanel) {
            this._panelLabel = new St.Label({style_class: 'calendar-week-panel-label', y_align: Clutter.ActorAlign.CENTER});
            content.add_child(this._panelLabel);
            this._updatePanelLabel();
        }
        this._button.add_child(content);
        this._buildMenu();

        Main.panel.addToStatusArea(
            this.uuid, this._button,
            this._settings.get_int('panel-index'),
            this._settings.get_string('panel-box') || 'left'
        );
        if (wasOpen) this._button.menu.open(true);
    }

    _updatePanelLabel() {
        this._panelLabel?.set_text(`S${isoWeekNumber(new Date())}`);
    }

    /* -------------------------------------------------------------- */
    /* Construction du menu                                            */
    /* -------------------------------------------------------------- */

    _buildMenu() {
        this._popupBox = new St.BoxLayout({vertical: true, style_class: 'calendar-week-popup'});
        this._button.menu.box.add_child(this._popupBox);

        // --- En-tête : navigation, titre, onglets, actions ---
        const header = new St.BoxLayout({style_class: 'calendar-week-header', y_align: Clutter.ActorAlign.CENTER});
        const todayBtn = new St.Button({label: 'Aujourd’hui', style_class: 'calendar-week-nav calendar-week-today'});
        const prev = new St.Button({label: '‹', style_class: 'calendar-week-nav calendar-week-arrow', accessible_name: 'Période précédente'});
        const next = new St.Button({label: '›', style_class: 'calendar-week-nav calendar-week-arrow', accessible_name: 'Période suivante'});

        const titleWrap = new St.BoxLayout({style_class: 'calendar-week-title-wrap', x_expand: true, x_align: Clutter.ActorAlign.CENTER});
        this._monthLabel = new St.Label({style_class: 'calendar-week-month', y_align: Clutter.ActorAlign.CENTER});
        this._weekBadge = new St.Label({style_class: 'calendar-week-badge', y_align: Clutter.ActorAlign.CENTER});
        titleWrap.add_child(this._monthLabel);
        titleWrap.add_child(this._weekBadge);

        const tabs = new St.BoxLayout({style_class: 'calendar-week-tabs'});
        this._tabButtons = {};
        for (const id of TIME_VIEWS) {
            const btn = new St.Button({label: TAB_LABELS[id], style_class: 'calendar-week-tab'});
            btn.connect('clicked', () => this._switchView(id));
            this._tabButtons[id] = btn;
            tabs.add_child(btn);
        }

        this._addBtn = new St.Button({label: '+ Ajouter', style_class: 'calendar-week-nav calendar-week-add'});
        const refresh = new St.Button({label: '⟳', style_class: 'calendar-week-nav calendar-week-arrow', accessible_name: 'Actualiser'});

        for (const w of [todayBtn, prev, next, titleWrap, tabs, this._addBtn, refresh]) header.add_child(w);
        this._popupBox.add_child(header);

        // --- Formulaire d'ajout (masqué par défaut) ---
        this._addForm = this._buildAddForm();
        this._addForm.visible = false;
        this._popupBox.add_child(this._addForm);

        // --- Zone défilante qui contient la vue courante ---
        this._scroll = new St.ScrollView({
            style_class: 'calendar-week-scroll',
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.AUTOMATIC,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this._grid = new St.BoxLayout({vertical: true, style_class: 'calendar-week-grid'});
        this._scroll.set_child(this._grid);
        this._popupBox.add_child(this._scroll);

        // --- Panneau de détails ---
        this._details = new St.BoxLayout({vertical: true, style_class: 'calendar-week-details'});
        this._resetDetails();
        this._popupBox.add_child(this._details);

        // --- Actions ---
        prev.connect('clicked', () => this._stepPeriod(-1));
        next.connect('clicked', () => this._stepPeriod(1));
        todayBtn.connect('clicked', () => this._goToday());
        refresh.connect('clicked', () => this._load(true));
        this._addBtn.connect('clicked', () => {
            this._addForm.visible = !this._addForm.visible;
            if (this._addForm.visible) this._prefillAddForm();
        });

        this._button.menu.connect('open-state-changed', (_menu, open) => {
            if (open) this._onMenuOpened();
            else this._clearTimer('scroll');
        });

        this._applyTheme();
        this._applyLayout();
    }

    _onMenuOpened() {
        this._cfg = this._readConfig();
        if (this._cfg.resetOnOpen) this._cursor = startOfDay(new Date());
        this._applyTheme();
        this._applyLayout();
        this._pendingScroll = this._cfg.autoScroll;
        this._load(false);
    }

    _goToday() {
        this._cursor = startOfDay(new Date());
        this._pendingScroll = this._cfg.autoScroll;
        this._load(false);
    }

    _switchView(id) {
        this._view = id;
        this._syncTabs();
        this._load(false);
    }

    /** Met en évidence l'onglet actif avec la couleur d'accentuation. */
    _syncTabs() {
        const {accent} = this._cfg;
        for (const [id, btn] of Object.entries(this._tabButtons ?? {})) {
            if (id === this._view) {
                btn.add_style_class_name('active');
                btn.set_style(`background-color: ${accent}; color: ${readableTextColor(accent)};`);
            } else {
                btn.remove_style_class_name('active');
                btn.set_style('');
            }
        }
        this._addBtn?.set_style(`border-color: ${withAlpha(accent, 0.7)};`);
    }

    _stepPeriod(delta) {
        const c = this._cursor;
        if (this._view === 'month') this._cursor = new Date(c.getFullYear(), c.getMonth() + delta, 1);
        else if (this._view === 'day') this._cursor = addDays(c, delta);
        else this._cursor = addDays(c, delta * 7);
        this._load(false);
    }

    _updateTitle() {
        const {locale, firstDay} = this._cfg;
        // Pour la vue semaine, on prend le milieu de la semaine : c'est lui qui décide du mois affiché.
        const reference = (this._view === 'week' || this._view === 'events')
            ? addDays(weekStart(this._cursor, firstDay), 3)
            : this._cursor;
        this._monthLabel.set_text(capitalize(reference.toLocaleDateString(locale, {month: 'long', year: 'numeric'})));
        this._weekBadge.set_text(
            this._view === 'day'
                ? this._cursor.toLocaleDateString(locale, {weekday: 'short', day: 'numeric'})
                : `Semaine ${isoWeekNumber(reference)}`
        );
    }

    _showStatus(text) {
        if (!this._grid) return;
        this._nowCtx = null;
        this._grid.destroy_all_children();
        this._grid.add_child(new St.Label({text, style_class: 'calendar-week-status'}));
    }

    /* -------------------------------------------------------------- */
    /* Rendu                                                           */
    /* -------------------------------------------------------------- */

    /** Tous les événements (GNOME + locaux), filtrés et colorés. */
    _visibleEvents() {
        const {colors, hidden, defaultColor} = this._cfg;
        const merged = new Map(this._events);
        for (const ev of this._customEvents()) merged.set(ev.id, {...ev, custom: true});

        return [...merged.values()]
            .filter(e => !hidden.has(e.calendarId))
            .map(e => ({
                ...e,
                color: validHex(colors[e.calendarId], null) ??
                    (e.custom ? defaultColor : paletteColor(e.calendarId || LOCAL_ID)),
            }));
    }

    _displayName(calendarId) {
        return this._cfg.names[calendarId] ||
            (calendarId === LOCAL_ID ? 'Événements locaux' : shortId(calendarId || ''));
    }

    _render() {
        if (!this._grid) return;
        // Bulle fermée : inutile de dessiner, on le fera à l'ouverture.
        if (!this._button?.menu?.isOpen) return;
        this._nowCtx = null;
        this._renderedDay = startOfDay(new Date()).getTime();
        this._grid.destroy_all_children();

        const events = this._visibleEvents();
        if (this._view === 'events') this._renderEventsList(events);
        else if (this._view === 'month') this._renderMonth(events);
        else if (this._view === 'day') this._renderTimeGrid(events, 1);
        else this._renderTimeGrid(events, 7);
    }

    /* ----- Vue « Événements » : liste groupée par jour ----- */

    _renderEventsList(events) {
        const {locale, use24h, accent} = this._cfg;
        const {start, end} = this._currentRange();
        const sorted = events
            .filter(e => e.finish > start && e.begin < end)
            .sort((a, b) => a.begin - b.begin);

        if (!sorted.length) {
            this._grid.add_child(new St.Label({text: 'Aucun événement sur la période.', style_class: 'calendar-week-status'}));
            return;
        }

        const todayKey = new Date().toDateString();
        let lastDay = '';
        for (const e of sorted) {
            const begin = new Date(e.begin * 1000);
            if (begin.toDateString() !== lastDay) {
                lastDay = begin.toDateString();
                const isToday = lastDay === todayKey;
                const dayLabel = new St.Label({
                    text: capitalize(begin.toLocaleDateString(locale, {weekday: 'long', day: 'numeric', month: 'long'})),
                    style_class: 'calendar-week-list-day',
                });
                if (isToday) dayLabel.set_style(`color: ${accent};`);
                this._grid.add_child(dayLabel);
            }

            const row = new St.Button({style_class: 'calendar-week-list-item', can_focus: true});
            const box = new St.BoxLayout({style: 'spacing: 10px;'});
            box.add_child(new St.Widget({
                width: 10, height: 10, y_align: Clutter.ActorAlign.CENTER,
                style: `border-radius: 999px; background-color: ${e.color};`,
            }));
            box.add_child(new St.Label({
                text: e.isAllDay ? 'Journée' : `${formatTime(e.begin, use24h, locale)} – ${formatTime(e.finish, use24h, locale)}`,
                style_class: 'calendar-week-list-time',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            box.add_child(new St.Label({text: e.summary, x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            row.set_child(box);
            row.connect('clicked', () => this._showDetails(e));
            this._grid.add_child(row);
        }
    }

    /* ----- Vue « Mois » ----- */

    _renderMonth(events) {
        const {locale, firstDay, accent} = this._cfg;
        const {popupW} = this._layoutMetrics();
        const dayW = Math.floor((popupW - 52) / 7);
        const gridStart = weekStart(new Date(this._cursor.getFullYear(), this._cursor.getMonth(), 1), firstDay);
        const todayKey = new Date().toDateString();

        const headers = new St.BoxLayout({style_class: 'calendar-week-headers'});
        for (let d = 0; d < 7; d++) {
            headers.add_child(new St.Label({
                text: addDays(gridStart, d).toLocaleDateString(locale, {weekday: 'short'}).toUpperCase(),
                width: dayW,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'calendar-week-weekday',
            }));
        }
        this._grid.add_child(headers);

        for (let row = 0; row < 6; row++) {
            const weekBox = new St.BoxLayout({style_class: 'calendar-week-month-row'});
            for (let col = 0; col < 7; col++) {
                const day = addDays(gridStart, row * 7 + col);
                const dayStart = toSec(day);
                const dayEnd = toSec(addDays(day, 1));
                const isToday = day.toDateString() === todayKey;
                const isOtherMonth = day.getMonth() !== this._cursor.getMonth();

                const cell = new St.BoxLayout({vertical: true, width: dayW, style_class: 'calendar-week-month-cell'});
                const num = new St.Button({
                    label: String(day.getDate()),
                    style_class: `calendar-week-daynum${isOtherMonth ? ' muted' : ''}`,
                    x_align: Clutter.ActorAlign.START,
                });
                if (isToday) num.set_style(`background-color: ${accent}; color: ${readableTextColor(accent)}; font-weight: 700;`);
                num.connect('clicked', () => this._openDay(day));
                cell.add_child(num);

                const dayEvents = events.filter(ev => ev.finish > dayStart && ev.begin < dayEnd)
                    .sort((a, b) => b.isAllDay - a.isAllDay || a.begin - b.begin);
                for (const e of dayEvents.slice(0, MAX_MONTH_PILLS)) {
                    const pill = new St.Button({label: e.summary, style_class: 'calendar-week-month-pill'});
                    pill.set_style(`background-color: ${e.color}; color: ${readableTextColor(e.color)};`);
                    pill.connect('clicked', () => this._showDetails(e));
                    cell.add_child(pill);
                }
                if (dayEvents.length > MAX_MONTH_PILLS) {
                    const more = new St.Button({
                        label: `+${dayEvents.length - MAX_MONTH_PILLS} autres`,
                        style_class: 'calendar-week-more',
                        x_align: Clutter.ActorAlign.START,
                    });
                    more.connect('clicked', () => this._openDay(day));
                    cell.add_child(more);
                }
                weekBox.add_child(cell);
            }
            this._grid.add_child(weekBox);
        }
    }

    /** Bascule sur la vue Jour d'une date précise. */
    _openDay(date) {
        this._cursor = startOfDay(date);
        this._pendingScroll = this._cfg.autoScroll;
        this._switchView('day');
    }

    /* ----- Vues « Semaine » et « Jour » : grille horaire ----- */

    /** Colonnes affichées : [{date, start, end}], en excluant le week-end si demandé. */
    _buildColumns(dayCount) {
        const {firstDay, showWeekends} = this._cfg;
        const first = dayCount === 1 ? startOfDay(this._cursor) : weekStart(this._cursor, firstDay);
        const columns = [];
        for (let i = 0; i < dayCount; i++) {
            const date = addDays(first, i);
            if (dayCount > 1 && !showWeekends && (date.getDay() === 0 || date.getDay() === 6)) continue;
            columns.push({date, start: toSec(date), end: toSec(addDays(date, 1))});
        }
        return columns;
    }

    _renderTimeGrid(events, dayCount) {
        const cfg = this._cfg;
        const {locale, use24h, startHour, endHour, pph, accent} = cfg;
        const {popupW} = this._layoutMetrics();
        const columns = this._buildColumns(dayCount);
        const n = columns.length;
        const dayW = Math.floor((popupW - TIME_COL_W - 44) / n);
        const totalH = (endHour - startHour) * pph;
        const nowSec = toSec(new Date());
        const todayKey = new Date().toDateString();

        // 1. Répartition des événements par colonne.
        const allDay = [];
        const timed = columns.map(() => []);
        for (const e of events) {
            const hit = [];
            columns.forEach((c, i) => {
                if (e.finish > c.start && e.begin < c.end) hit.push(i);
            });
            if (!hit.length) continue;
            if (e.isAllDay) allDay.push({...e, first: hit[0], last: hit[hit.length - 1]});
            else for (const i of hit) timed[i].push(e);
        }

        // 2. En-têtes des jours (cliquables en vue Semaine pour ouvrir le jour).
        const headers = new St.BoxLayout({style_class: 'calendar-week-headers'});
        headers.add_child(new St.Widget({width: TIME_COL_W}));
        columns.forEach(col => {
            const isToday = col.date.toDateString() === todayKey;
            const cell = new St.BoxLayout({vertical: true, x_align: Clutter.ActorAlign.CENTER});
            cell.add_child(new St.Label({
                text: col.date.toLocaleDateString(locale, {weekday: 'short'}).toUpperCase(),
                style_class: 'calendar-week-weekday',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            const num = new St.Label({
                text: String(col.date.getDate()),
                style_class: 'calendar-week-daynum',
                x_align: Clutter.ActorAlign.CENTER,
            });
            if (isToday) num.set_style(`background-color: ${accent}; color: ${readableTextColor(accent)}; font-weight: 700;`);
            cell.add_child(num);

            const btn = new St.Button({child: cell, width: dayW, reactive: n > 1, can_focus: n > 1});
            if (n > 1) btn.connect('clicked', () => this._openDay(col.date));
            headers.add_child(btn);
        });
        this._grid.add_child(headers);

        // 3. Ligne « toute la journée » (avec libellé du fuseau horaire).
        const allDayRow = new St.BoxLayout({style_class: 'calendar-week-allday-wrap'});
        allDayRow.add_child(new St.Label({
            text: tzLabel(), width: TIME_COL_W,
            style_class: 'calendar-week-allday-label', y_align: Clutter.ActorAlign.CENTER,
        }));
        const allDayCanvas = new St.Widget({layout_manager: new Clutter.FixedLayout(), width: dayW * n, height: 30});
        const lanes = [];
        allDay.sort((a, b) => a.first - b.first || a.last - b.last);
        for (const e of allDay) {
            let lane = 0;
            while (lanes[lane]?.some(s => !(e.last < s.first || e.first > s.last))) lane++;
            (lanes[lane] ??= []).push({first: e.first, last: e.last});
            const b = this._eventButton(e, true, nowSec);
            b.set_position(e.first * dayW + 3, lane * ALLDAY_LANE_H + 2);
            b.set_size((e.last - e.first + 1) * dayW - 6, 24);
            allDayCanvas.add_child(b);
        }
        allDayCanvas.set_height(Math.max(32, lanes.length * ALLDAY_LANE_H + 6));
        allDayRow.add_child(allDayCanvas);
        this._grid.add_child(allDayRow);

        // 4. Corps : colonne des heures + canevas des jours.
        const body = new St.BoxLayout({style_class: 'calendar-week-body'});
        const timeCol = new St.Widget({layout_manager: new Clutter.FixedLayout(), width: TIME_COL_W, height: totalH});
        for (let h = startHour; h <= endHour; h++) {
            const label = new St.Label({text: formatHourLabel(h, use24h, locale), style_class: 'calendar-week-hour'});
            timeCol.add_child(label);
            label.set_position(6, Math.max(0, (h - startHour) * pph - 8));
        }
        body.add_child(timeCol);

        const canvas = new St.Widget({layout_manager: new Clutter.FixedLayout(), width: dayW * n, height: totalH});

        // Fonds de colonnes : aujourd'hui teinté, week-end légèrement grisé.
        columns.forEach((col, i) => {
            const isToday = col.date.toDateString() === todayKey;
            const weekend = col.date.getDay() === 0 || col.date.getDay() === 6;
            if (!isToday && !weekend) return;
            const bg = new St.Widget({width: dayW, height: totalH});
            if (isToday) bg.set_style(`background-color: ${withAlpha(accent, 0.08)};`);
            else bg.add_style_class_name('calendar-week-col-weekend');
            canvas.add_child(bg);
            bg.set_position(i * dayW, 0);
        });

        // Lignes horizontales : heures pleines + demi-heures plus discrètes.
        for (let h = startHour; h <= endHour; h++) {
            const line = new St.Widget({style_class: 'calendar-week-hline', width: dayW * n, height: 1});
            canvas.add_child(line);
            line.set_position(0, (h - startHour) * pph);
            if (h < endHour) {
                const half = new St.Widget({style_class: 'calendar-week-hline-half', width: dayW * n, height: 1});
                canvas.add_child(half);
                half.set_position(0, (h - startHour) * pph + Math.round(pph / 2));
            }
        }

        // Séparateurs verticaux + événements de chaque colonne.
        columns.forEach((col, i) => {
            const vline = new St.Widget({style_class: 'calendar-week-vline', width: 1, height: totalH});
            canvas.add_child(vline);
            vline.set_position(i * dayW, 0);

            const visibleFrom = col.start + startHour * HOUR;
            const visibleTo = col.start + endHour * HOUR;
            for (const e of computeOverlapClusters(timed[i])) {
                const s = Math.max(e.begin, visibleFrom);
                const f = Math.min(e.finish, visibleTo);
                if (f <= s) continue;
                const laneW = (dayW - 6) / e.laneCount;
                const b = this._eventButton(e, false, nowSec);
                b.set_position(i * dayW + 3 + e.lane * laneW, ((s - visibleFrom) / HOUR) * pph + 1);
                b.set_size(Math.max(40, laneW - 3), Math.max(26, ((f - s) / HOUR) * pph - 3));
                canvas.add_child(b);
            }
        });
        body.add_child(canvas);
        this._grid.add_child(body);

        // 5. Barre de l'heure actuelle (ajoutée en dernier : elle passe au-dessus).
        if (cfg.showNow) this._buildNowLine(canvas, timeCol, columns, dayW, totalH);

        if (this._pendingScroll) {
            this._pendingScroll = false;
            this._setTimer('scroll', 150, () => this._scrollToNow());
        }
    }

    _eventButton(e, allDay, nowSec) {
        const textColor = readableTextColor(e.color);
        const {use24h, locale, dimPast} = this._cfg;
        const box = new St.BoxLayout({vertical: true, style_class: 'calendar-week-event-box'});

        const title = new St.Label({text: e.summary, style_class: 'calendar-week-event-title'});
        title.set_style(`color: ${textColor};`);
        title.clutter_text.set_line_wrap(true);
        title.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        title.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        box.add_child(title);

        if (!allDay) {
            const sub = new St.Label({
                text: `${formatTime(e.begin, use24h, locale)} – ${formatTime(e.finish, use24h, locale)}`,
                style_class: 'calendar-week-event-time',
            });
            sub.set_style(`color: ${textColor};`);
            sub.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            box.add_child(sub);
        }

        const b = new St.Button({
            child: box, can_focus: true,
            style_class: allDay ? 'calendar-week-event calendar-week-event-allday' : 'calendar-week-event',
        });
        b.set_style(`background-color: ${e.color};`);
        if (dimPast && e.finish <= nowSec) b.set_opacity(130);
        b.connect('clicked', () => this._showDetails(e));
        return b;
    }

    /* -------------------------------------------------------------- */
    /* Barre « heure actuelle »                                        */
    /* -------------------------------------------------------------- */

    /**
     * Crée les 4 éléments de la barre : un filet léger sur toute la largeur,
     * un trait plein sur la colonne d'aujourd'hui, un point au début du trait
     * et une pastille d'heure dans la colonne de gauche. Leur position est
     * ensuite mise à jour sans tout redessiner (voir _updateNowLine).
     */
    _buildNowLine(canvas, timeCol, columns, dayW, totalH) {
        const {nowColor, startHour, endHour, pph} = this._cfg;
        const full = new St.Widget({height: 1, width: dayW * columns.length, style: `background-color: ${withAlpha(nowColor, 0.35)};`});
        const seg = new St.Widget({height: 2, width: dayW, style: `background-color: ${nowColor};`});
        const dot = new St.Widget({width: 10, height: 10, style: `background-color: ${nowColor}; border-radius: 999px;`});
        const label = new St.Label({
            style: `background-color: ${nowColor}; color: #ffffff; border-radius: 8px; padding: 1px 6px; font-size: 7.5pt; font-weight: 700;`,
        });
        for (const a of [full, seg, dot]) canvas.add_child(a);
        timeCol.add_child(label);

        this._nowCtx = {
            columns, dayW, totalH, startHour, endHour, pph,
            actors: {full, seg, dot, label},
            visible: false,
        };
        this._updateNowLine();
    }

    /** Repositionne la barre selon l'heure courante (appelé toutes les 30 s). */
    _updateNowLine() {
        const ctx = this._nowCtx;
        if (!ctx) return;
        const {full, seg, dot, label} = ctx.actors;
        const now = new Date();
        const nowSec = toSec(now);
        const col = ctx.columns.findIndex(c => nowSec >= c.start && nowSec < c.end);
        const hours = now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600;
        const inside = col >= 0 && hours >= ctx.startHour && hours <= ctx.endHour;

        for (const a of Object.values(ctx.actors)) a.visible = inside;
        ctx.visible = inside;
        if (!inside) return;

        const y = Math.round((hours - ctx.startHour) * ctx.pph);
        full.set_position(0, y);
        seg.set_position(col * ctx.dayW, y - 1);
        dot.set_position(col * ctx.dayW - 5, y - 4);
        label.set_text(formatTime(nowSec, this._cfg.use24h, this._cfg.locale));
        label.set_position(2, Math.max(0, y - 9));
    }

    /** Fait défiler la zone pour que la barre « maintenant » soit dans le tiers haut. */
    _scrollToNow() {
        const ctx = this._nowCtx;
        if (!ctx?.visible || !this._scroll) return;
        try {
            const adj = this._scroll.vscroll?.adjustment ?? this._scroll.vadjustment;
            const [, lineY] = ctx.actors.seg.get_transformed_position();
            const [, gridY] = this._grid.get_transformed_position();
            const target = (lineY - gridY) - adj.page_size * 0.35;
            adj.value = Math.max(0, Math.min(target, adj.upper - adj.page_size));
        } catch (e) {
            console.error(`Calendar Week : défilement impossible : ${e.message}`);
        }
    }

    /* -------------------------------------------------------------- */
    /* Panneau de détails                                              */
    /* -------------------------------------------------------------- */

    _resetDetails() {
        this._details.destroy_all_children();
        this._details.add_child(new St.Label({
            text: 'Clique sur un événement pour afficher ses détails.',
            style_class: 'calendar-week-detail-muted',
        }));
    }

    _showDetails(e) {
        const {locale, use24h} = this._cfg;
        this._details.destroy_all_children();

        const top = new St.BoxLayout({style_class: 'calendar-week-detail-top'});
        top.add_child(new St.Widget({
            width: 12, height: 12, y_align: Clutter.ActorAlign.CENTER,
            style: `border-radius: 999px; background-color: ${e.color};`,
        }));
        top.add_child(new St.Label({text: e.summary, style_class: 'calendar-week-detail-title', x_expand: true}));
        if (e.custom) {
            const del = new St.Button({label: 'Supprimer', style_class: 'calendar-week-nav calendar-week-delete'});
            del.connect('clicked', () => {
                this._removeCustomEvent(e.id);
                this._details.destroy_all_children();
                this._details.add_child(new St.Label({text: 'Événement local supprimé.', style_class: 'calendar-week-detail-muted'}));
                this._render();
            });
            top.add_child(del);
        }
        this._details.add_child(top);

        const day = capitalize(new Date(e.begin * 1000).toLocaleDateString(locale, {weekday: 'long', day: 'numeric', month: 'long'}));
        this._details.add_child(new St.Label({
            text: e.isAllDay ? `${day} · Toute la journée`
                : `${day} · de ${formatTime(e.begin, use24h, locale)} à ${formatTime(e.finish, use24h, locale)}`,
            style_class: 'calendar-week-detail-text',
        }));
        this._details.add_child(new St.Label({text: this._displayName(e.calendarId), style_class: 'calendar-week-detail-muted'}));
    }

    /* -------------------------------------------------------------- */
    /* Événements locaux (stockés dans GSettings, jamais envoyés)      */
    /* -------------------------------------------------------------- */

    _customEvents() {
        try {
            const parsed = JSON.parse(this._settings.get_string('custom-events') || '[]');
            if (!Array.isArray(parsed)) return [];
            // On écarte les entrées corrompues plutôt que de planter le rendu.
            return parsed.filter(e => e && typeof e.id === 'string' &&
                Number.isFinite(e.begin) && Number.isFinite(e.finish) && typeof e.summary === 'string');
        } catch (_e) {
            return [];
        }
    }

    _saveCustomEvents(list) {
        this._settings.set_string('custom-events', JSON.stringify(list));
    }

    _removeCustomEvent(id) {
        this._saveCustomEvents(this._customEvents().filter(e => e.id !== id));
    }

    _buildAddForm() {
        const form = new St.BoxLayout({vertical: true, style_class: 'calendar-week-add-form'});
        const row = new St.BoxLayout({style: 'spacing: 6px;'});

        this._fTitle = new St.Entry({hint_text: 'Titre de l’événement', style_class: 'calendar-week-input', x_expand: true});
        this._fDate = new St.Entry({hint_text: 'AAAA-MM-JJ', style_class: 'calendar-week-input', width: 120});
        this._fStart = new St.Entry({hint_text: '09:00', style_class: 'calendar-week-input', width: 78});
        this._fEnd = new St.Entry({hint_text: '10:00', style_class: 'calendar-week-input', width: 78});
        const save = new St.Button({label: 'Enregistrer', style_class: 'calendar-week-nav calendar-week-today'});
        this._fError = new St.Label({style_class: 'calendar-week-form-error', visible: false});

        save.connect('clicked', () => this._submitAddForm());
        this._fTitle.clutter_text.connect('activate', () => this._submitAddForm());

        for (const w of [this._fTitle, this._fDate, this._fStart, this._fEnd, save]) row.add_child(w);
        form.add_child(row);
        form.add_child(this._fError);
        return form;
    }

    /** Pré-remplit date et heures : jour affiché, prochaine heure pleine, durée par défaut. */
    _prefillAddForm() {
        const pad = n => String(n).padStart(2, '0');
        const now = new Date();
        const day = this._cursor;
        const startMin = (now.getHours() + 1) * 60;
        const endMin = Math.min(24 * 60 - 1, startMin + this._cfg.defaultDuration);
        const hm = m => `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`;

        this._fDate.set_text(`${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`);
        this._fStart.set_text(hm(Math.min(startMin, 23 * 60)));
        this._fEnd.set_text(hm(Math.max(endMin, Math.min(startMin, 23 * 60) + 15)));
        this._fError.visible = false;
    }

    _submitAddForm() {
        const fail = message => {
            this._fError.set_text(message);
            this._fError.visible = true;
        };
        const title = cleanTitle(this._fTitle.get_text());
        const date = this._fDate.get_text().trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
        const start = this._fStart.get_text().trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
        const end = this._fEnd.get_text().trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);

        if (!this._fTitle.get_text().trim()) return fail('Donne un titre à l’événement.');
        if (!date) return fail('Date invalide : utilise le format AAAA-MM-JJ.');
        if (!start || !end) return fail('Heures invalides : utilise le format HH:MM (00:00 – 23:59).');

        const [y, m, d] = date.slice(1).map(Number);
        const begin = new Date(y, m - 1, d, Number(start[1]), Number(start[2]));
        const finish = new Date(y, m - 1, d, Number(end[1]), Number(end[2]));
        if (begin.getMonth() !== m - 1) return fail('Cette date n’existe pas.');
        if (finish <= begin) return fail('L’heure de fin doit être après l’heure de début.');

        const list = this._customEvents();
        list.push({
            id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            calendarId: LOCAL_ID,
            summary: title,
            begin: toSec(begin),
            finish: toSec(finish),
            isAllDay: false,
        });
        this._saveCustomEvents(list);

        this._fTitle.set_text('');
        this._fError.visible = false;
        this._addForm.visible = false;
        this._render();
    }
}
