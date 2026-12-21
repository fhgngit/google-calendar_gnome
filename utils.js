/**
 * Calendar Week — fonctions utilitaires.
 *
 * Ce module est « pur » : il n'importe rien de GNOME. Il est donc partagé
 * entre extension.js (process du Shell) et prefs.js (fenêtre de préférences),
 * et peut être testé avec Node.
 */

export const HOUR = 3600;
export const DAY = 86400;

/** Palette utilisée quand aucune couleur n'est définie pour un calendrier. */
export const PALETTE = ['#e5b83b', '#3f9162', '#e07a3d', '#5d6168', '#d95b7c', '#4b89b8', '#8d63c4'];

/* ------------------------------------------------------------------ */
/* Couleurs                                                            */
/* ------------------------------------------------------------------ */

const HEX_RE = /^#[0-9a-f]{6}$/i;

/** Retourne `value` si c'est un #rrggbb valide, sinon `fallback`. */
export function validHex(value, fallback) {
    return typeof value === 'string' && HEX_RE.test(value.trim()) ? value.trim() : fallback;
}

export function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** '#3b82f6' + 0.5 → 'rgba(59,130,246,0.5)' (format compris par le CSS de St). */
export function withAlpha(hex, alpha) {
    const [r, g, b] = hexToRgb(hex);
    return `rgba(${r},${g},${b},${alpha})`;
}

/** Noir ou blanc selon la luminosité du fond, pour garder le texte lisible. */
export function readableTextColor(hex) {
    const [r, g, b] = hexToRgb(hex);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6 ? '#111315' : '#ffffff';
}

/** Couleur stable dérivée de l'identifiant du calendrier. */
export function paletteColor(id) {
    let hash = 0;
    for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) | 0;
    return PALETTE[Math.abs(hash) % PALETTE.length];
}

/** Raccourcit un identifiant de calendrier trop long pour l'affichage. */
export function shortId(id) {
    return id.length > 24 ? `${id.slice(0, 10)}…${id.slice(-8)}` : id;
}

/* ------------------------------------------------------------------ */
/* Dates                                                               */
/* ------------------------------------------------------------------ */
/* On raisonne en objets Date (jours locaux) et non en « +86400 s » :
 * les jours de changement d'heure durent 23 h ou 25 h. */

export function startOfDay(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
}

export function addDays(date, n) {
    const d = new Date(date);
    d.setDate(d.getDate() + n);
    return d;
}

export const toSec = date => Math.floor(date.getTime() / 1000);

/** Premier jour de la semaine contenant `date` (firstDay : 0 = dim, 1 = lun, 6 = sam). */
export function weekStart(date, firstDay) {
    const d = startOfDay(date);
    return addDays(d, -((d.getDay() - firstDay + 7) % 7));
}

/** Numéro de semaine ISO 8601. */
export function isoWeekNumber(date) {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

/** Libellé du fuseau horaire local, ex. « GMT+1 ». */
export function tzLabel() {
    const offsetMin = -new Date().getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    const hours = Math.floor(Math.abs(offsetMin) / 60);
    const mins = Math.abs(offsetMin) % 60;
    return mins ? `GMT${sign}${hours}:${String(mins).padStart(2, '0')}` : `GMT${sign}${hours}`;
}

/* ------------------------------------------------------------------ */
/* Formatage                                                           */
/* ------------------------------------------------------------------ */

const pad = n => String(n).padStart(2, '0');

/** Heure d'un timestamp (secondes) : « 14:05 » en 24 h, « 2:05 PM » sinon. */
export function formatTime(seconds, use24h, locale) {
    const d = new Date(seconds * 1000);
    if (use24h) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return d.toLocaleTimeString(locale, {hour: 'numeric', minute: '2-digit', hour12: true});
}

/** Libellé d'une heure pleine dans la colonne de gauche. */
export function formatHourLabel(hour, use24h, locale) {
    if (use24h) return `${pad(hour)}:00`;
    return new Date(2000, 0, 1, hour % 24).toLocaleTimeString(locale, {hour: 'numeric', hour12: true});
}

export const capitalize = text => text.charAt(0).toUpperCase() + text.slice(1);

/** Retire le balisage Markdown gras et les espaces superflus d'un titre. */
export function cleanTitle(raw) {
    return (raw || '(Sans titre)').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ */
/* Événements                                                          */
/* ------------------------------------------------------------------ */

/**
 * Un événement « toute la journée » commence à minuit local et dure un
 * nombre entier de jours (à ± 1 h près, pour les changements d'heure).
 */
export function isAllDayEvent(begin, finish) {
    const start = new Date(begin * 1000);
    const duration = finish - begin;
    const remainder = duration % DAY;
    return start.getHours() === 0 && start.getMinutes() === 0 &&
        duration >= 23 * HOUR && (remainder <= HOUR || remainder >= DAY - HOUR);
}

/**
 * Répartit les événements qui se chevauchent en « voies » côte à côte.
 * Retourne des copies enrichies de `lane` (voie) et `laneCount` (nb de voies
 * du groupe de chevauchement).
 */
export function computeOverlapClusters(events) {
    const sorted = events.map(e => ({...e})).sort((a, b) => a.begin - b.begin || a.finish - b.finish);
    const clusters = [];
    let current = [];
    let clusterEnd = -1;

    for (const ev of sorted) {
        if (current.length && ev.begin >= clusterEnd) {
            clusters.push(current);
            current = [];
            clusterEnd = -1;
        }
        current.push(ev);
        clusterEnd = Math.max(clusterEnd, ev.finish);
    }
    if (current.length) clusters.push(current);

    const out = [];
    for (const cluster of clusters) {
        const lanes = [];
        for (const ev of cluster) {
            let lane = 0;
            while (lanes[lane] && lanes[lane] > ev.begin) lane++;
            lanes[lane] = ev.finish;
            ev.lane = lane;
        }
        const laneCount = Math.max(1, lanes.length);
        for (const ev of cluster) {
            ev.laneCount = laneCount;
            out.push(ev);
        }
    }
    return out;
}
