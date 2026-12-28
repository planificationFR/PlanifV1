/* ════════════════════════════════════════════════════════════════════
 * recherche-worker.js — lecture et export des fichiers de l'onglet
 * « Recherche colis », hors du thread principal (l'interface ne fige pas).
 *
 * Le même fichier sert de secours sur le thread principal si le navigateur
 * refuse les Workers : il expose alors RechercheFichiers (voir recherche-colis.js).
 *
 * Une livraison = un objet à clés courtes (voir CLES) : le stockage est
 * nettement plus léger qu'avec les ~80 colonnes de l'export d'origine.
 * ════════════════════════════════════════════════════════════════════ */
const RechercheFichiers = (() => {
    // c n° colis · d date · s statut · a adresse · v ville · p code postal · n contact · t téléphone
    // e e-mail · dr livreur · g mode de dépôt · sg signataire · r/fd raison d'échec · vd vendeur
    // rt route · ar arrêt · ap appels · la/lo GPS adresse · la2/lo2 GPS réel · di écart (m)
    const CLES = ['c', 'd', 's', 'a', 'v', 'p', 'n', 't', 'e', 'dr', 'g', 'sg', 'r', 'fd', 'vd', 'rt', 'ar', 'ap', 'la', 'lo', 'la2', 'lo2', 'di'];
    const COLONNES = {
        c: ['numero de la lettre', 'waybill number'], d: ['date de la tache', 'task date'], s: ['statut', 'task status'],
        a: ['adresse', 'address'], v: ['ville de destination', 'destination city'], p: ['code postal de destination', 'destination zip code'],
        n: ['nom du contact', 'contact name'], t: ['telephone de contact', 'contact phone'], e: ['e mail de contact', 'contact email'],
        dr: ['chauffeur', 'driver'], g: ['type de signature', 'sign type'], sg: ['nom du signataire', 'sign name'],
        r: ['raison d echec de la tache', 'task fail reason'], fd: ['detail d echec de livraison', 'delivery fail detail'],
        vd: ['nom du vendeur', 'seller name'], rt: ['numero de route', 'route number'], ar: ['numero d arret', 'stop number'],
        ap: ['nombre d appels', 'call times'], di: ['distance', 'delivery gap distance'],
        la: ['receiver to latitude'], lo: ['receiver to longitude'], la2: ['actual delivery latitude'], lo2: ['actual delivery longitude']
    };
    const LIVREUR_SECOURS = ['petit nom de membre', 'courier name'];
    const OBLIGATOIRES = ['c', 'd', 's', 'a', 'n', 't'];
    const STATUTS_EN = {
        'sign success': 'Livraison client réussie', 'sign fail': 'Livraison client échouée', 'cancel': 'Annulée',
        'drop off success': 'Dépose réussie', 'create': 'Créé'
    };
    // En-têtes de l'export (les doublons Dimension/Longitude sont ceux de l'EPOD français : le fichier reste réimportable).
    const ENTETES = ['Numéro de la lettre', 'Date de la tâche', 'Statut', 'Adresse', 'Ville de destination', 'Code postal de destination',
        'Nom du contact', 'Téléphone de contact', 'E-mail de contact', 'Chauffeur', 'Type de signature', 'Nom du signataire',
        "Raison d'échec de la tâche", "Détail d'échec de livraison", 'Nom du vendeur', 'Numéro de route', "Numéro d'arrêt", "Nombre d'appels",
        'Dimension', 'Longitude', 'Dimension', 'Longitude', 'Distance'];

    const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
    const texte = v => v === null || v === undefined ? '' : String(v).trim();

    function dateIso(v) {
        if (typeof v === 'number') return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
        if (v instanceof Date) return v.toISOString().slice(0, 10);
        const s = texte(v), m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
        return m ? `${m[3]}-${m[2]}-${m[1]}` : s.slice(0, 10);
    }

    /** Export EPOD (.xlsx, .xls ou .csv) → [{c, d, s, …}] */
    function lireTableur(octets) {
        const binaire = (octets[0] === 0x50 && octets[1] === 0x4b) || (octets[0] === 0xd0 && octets[1] === 0xcf);
        const wb = binaire
            ? XLSX.read(octets, { type: 'array', dense: true })
            : XLSX.read(new TextDecoder('utf-8').decode(octets).replace(/^\ufeff/, ''), { type: 'string', raw: true, dense: true });
        const lignes = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });
        const entete = Array.from(lignes[0] || [], norm);
        const col = {};
        for (const k in COLONNES) {
            col[k] = entete.findIndex(h => COLONNES[k].includes(h));
            if (col[k] < 0 && OBLIGATOIRES.includes(k)) {
                const err = new Error(`colonne introuvable : « ${COLONNES[k][0]} » / « ${COLONNES[k][1]} ». Est-ce bien l'export EPOD complet ?`);
                err.name = 'FormatInconnu';
                throw err;
            }
        }
        if (col.dr < 0) col.dr = entete.findIndex(h => LIVREUR_SECOURS.includes(h));
        if (col.la < 0) {
            // EPOD français : deux paires de colonnes homonymes (adresse, puis lieu réel de validation).
            const lat = [], lon = [];
            entete.forEach((h, i) => { if (h === 'dimension' || h === 'latitude') lat.push(i); if (h === 'longitude') lon.push(i); });
            col.la = lat[0] ?? -1; col.lo = lon[0] ?? -1; col.la2 = lat[1] ?? -1; col.lo2 = lon[1] ?? -1;
        }
        const out = [];
        for (let i = 1; i < lignes.length; i++) {
            const o = {};
            for (const k of CLES) {
                if (col[k] < 0) continue;
                const brut = lignes[i][col[k]];
                const v = k === 'd' ? dateIso(brut) : texte(brut);
                if (v !== '') o[k] = v;
            }
            if (!o.c) continue;
            if (o.t && !/\d/.test(o.t)) delete o.t;
            if (o.s) o.s = STATUTS_EN[o.s.toLowerCase()] || o.s;
            out.push(o);
        }
        return { lignes: out, imports: [] };
    }

    /** Ancien format compact de l'outil autonome (JSON, éventuellement compressé gzip). */
    async function lireCompact(octets) {
        let json;
        if (octets[0] === 0x1f && octets[1] === 0x8b) {
            if (typeof DecompressionStream === 'undefined') throw new Error('ce navigateur ne sait pas lire les fichiers compressés. Mettez-le à jour.');
            json = await new Response(new Blob([octets]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
        } else json = new TextDecoder().decode(octets);
        const o = JSON.parse(json);
        if (!Array.isArray(o.rows)) throw new Error('fichier de base invalide.');
        return { lignes: decompacter(o), imports: (o.meta && o.meta.imports) || [] };
    }

    function lire(octets) {
        const compact = (octets[0] === 0x1f && octets[1] === 0x8b) || octets[0] === 0x7b;
        return compact ? lireCompact(octets) : lireTableur(octets);
    }

    const compacter = lignes => ({ v: 2, K: CLES, rows: lignes.map(r => CLES.map(k => r[k] ?? '')) });
    function decompacter(o) {
        const ks = (o.K || CLES).map(k => CLES.includes(k) ? k : null);
        return o.rows.map(a => {
            const r = {};
            ks.forEach((k, j) => { if (k && a[j] !== '' && a[j] !== null && a[j] !== undefined) r[k] = String(a[j]); });
            return r;
        });
    }

    /** Base compacte → classeur Excel (ArrayBuffer), réimportable tel quel. */
    function ecrire(base) {
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([ENTETES, ...base.rows]), 'Base');
        return XLSX.write(wb, { type: 'array', bookType: 'xlsx', compression: true });
    }

    return { CLES, norm, lire, ecrire, compacter, decompacter };
})();

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
    let pret = false;
    try { importScripts('../../vendor/xlsx-0.18.5.full.min.js'); pret = true; } catch (e) { pret = false; }
    self.onmessage = async ev => {
        if (!pret) { self.postMessage({ ok: false, technique: true, err: 'SheetJS inaccessible' }); return; }
        try {
            if (ev.data.op === 'ecrire') {
                const buf = RechercheFichiers.ecrire(ev.data.base);
                self.postMessage({ ok: true, res: buf }, [buf]);
            } else {
                const { lignes, imports } = await RechercheFichiers.lire(new Uint8Array(ev.data.buf));
                self.postMessage({ ok: true, res: { base: RechercheFichiers.compacter(lignes), imports } });
            }
        } catch (e) { self.postMessage({ ok: false, err: String(e && e.message || e), nom: e && e.name }); }
    };
}
