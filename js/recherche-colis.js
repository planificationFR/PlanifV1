/* ════════════════════════════════════════════════════════════════════
 * recherche-colis.js — ONGLET « RECHERCHE COLIS »
 *
 * Répond à : « ce client ou cette adresse a-t-il déjà été livré ? », à
 * partir d'un nom, d'un téléphone, d'une adresse ou d'un n° de colis,
 * même incomplet ou mal orthographié.
 *
 * DONNÉES : l'historique vit dans IndexedDB (base de l'application), une
 * entrée PAR COMPTE :  recherche:base:<userId>  et  recherche:meta:<userId>.
 * Il n'est volontairement PAS dans `data` : plusieurs dizaines de Mo
 * satureraient localStorage et seraient renvoyés à Supabase à chaque
 * sauvegarde. Il reste donc propre à cet appareil (export Excel = sauvegarde).
 *
 * ALIMENTATION : import direct dans l'onglet, et reprise automatique des
 * fichiers EPOD importés dans Historique & Salaires ou Contrôle EPOD.
 *
 * Seul nom global exposé : RechercheColis (ouvrir, afficher).
 * ════════════════════════════════════════════════════════════════════ */
const RechercheColis = (() => {
    'use strict';
    const $ = id => document.getElementById(id);
    const h = escapeHtml;
    const ico = n => `<i class="fas fa-${n}" aria-hidden="true"></i>`;

    const REUSSIS = new Set(['Livraison client réussie', 'Dépose réussie']);
    const ECHEC = 'Livraison client échouée';
    const EN_ATTENTE = 'Créé';
    const STATUT_COURT = { 'Livraison client réussie': 'Livré', 'Livraison client échouée': 'Échec', 'Dépose réussie': 'Déposé', 'Annulée': 'Annulé', 'Créé': 'Créé, en attente' };
    const RAISONS = {
        CUSTOMER_ADDRESS_ERROR_V2: 'Adresse incorrecte', CUSTOMER_ADDRESS_ERROR: 'Adresse incorrecte',
        MAILBOX_NOT_FOUND: 'Boîte aux lettres introuvable', SMALL_MAILBOX: 'Boîte aux lettres trop petite',
        WRONG_GEOCODE: 'Géolocalisation erronée', WRONG_GEOCODING: 'Géolocalisation erronée',
        WRONG_CUSTOMER_CONTRACT: 'Contrat client erroné', CLOSED_SHOP: 'Commerce fermé',
        PIN_CODE_MISSING: 'Code PIN manquant', MAILBOX_NO_NAME: 'Pas de nom sur la boîte aux lettres'
    };
    const DEPOTS = { 'dans la boîte aux lettres': 'Boîte aux lettres', 'en main propre': 'En main propre', 'chez le gardien': 'Chez le gardien', 'firma de código pin': 'Code PIN' };
    // Mots sans valeur pour la recherche (types de voie, civilités, articles).
    const VIDES = new Set('rue de la le les des du d l et a au aux en sur sous avenue av route rte chemin ch impasse imp allee all bd boulevard place pl quai cours faubourg lieu dit lotissement lot residence res cite bis ter app appt apt appartement bat batiment etage etg porte n no numero chez mme mr monsieur madame mlle'.split(' '));
    const SYNONYMES = { st: 'saint', ste: 'sainte', gal: 'general', mal: 'marechal', pdt: 'president', fbg: 'faubourg' };
    const TAILLE_PAGE = 30;
    const CLE_AUTO = 'planif_recherche_auto';

    // ───────────── Outils ─────────────
    const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
    const mots = s => norm(s).split(' ').filter(Boolean).map(w => SYNONYMES[w] || w);
    const fDate = d => d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '';
    const fNb = n => Number(n).toLocaleString('fr-FR');
    const fDist = m => m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(1).replace('.', ',') + ' km';
    const plur = (n, s, p) => `${fNb(n)} ${n > 1 ? (p || s + 's') : s}`;
    const plusJours = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
    const aujourdhui = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const pause = () => new Promise(r => setTimeout(r, 20));
    const uid = () => (typeof currentCloudUser !== 'undefined' && currentCloudUser && currentCloudUser.id) || 'local';
    const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } };
    const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* confort uniquement */ } };
    const cleRecentes = () => 'planif_recherche_recentes:' + uid();

    // ───────────── État ─────────────
    let compte = null;              // compte dont la base est en mémoire
    let lignes = [], index = new Map(), generiques = new Map();
    let meta = { imports: [], rev: 0 }, resume = null;
    const vue = { filtre: 'all', periode: 0, visibles: TAILLE_PAGE };
    let pret = false, file = Promise.resolve();

    // ───────────── Stockage ─────────────
    async function charger() {
        const u = uid();
        const m = await idbGet('recherche:meta:' + u);
        if (compte === u && (m ? m.rev : 0) === meta.rev) return;      // déjà à jour (y compris face aux autres onglets)
        const base = m ? await idbGet('recherche:base:' + u) : null;
        if (base) await chargerModuleFichiers();
        compte = u;
        lignes = base ? RechercheFichiers.decompacter(base) : [];
        meta = m || { imports: [], rev: 0 };
        indexer();
    }
    async function enregistrer() {
        const suivant = { ...meta, rev: Date.now() };
        if (!(await idbSet('recherche:base:' + compte, RechercheFichiers.compacter(lignes)))) return false;
        if (!(await idbSet('recherche:meta:' + compte, suivant))) return false;
        meta = suivant;
        return true;
    }
    /** Sérialise chargements, imports et effacement : jamais deux écritures à la fois. */
    function enFile(fn) { const p = file.then(fn, fn); file = p.catch(() => {}); return p; }

    // ───────────── Lecture des fichiers (Worker, sinon thread principal) ─────────────
    const chargerModuleFichiers = () => loadScriptOnce('js/workers/recherche-worker.js', () => typeof RechercheFichiers !== 'undefined');
    function viaWorker(message, transferts) {
        return new Promise((ok, ko) => {
            const technique = m => Object.assign(new Error(m), { technique: true });
            let w;
            try { w = new Worker('js/workers/recherche-worker.js'); } catch (e) { return ko(technique(e.message)); }
            w.onmessage = ev => {
                w.terminate();
                const r = ev.data;
                if (r.ok) ok(r.res); else ko(Object.assign(new Error(r.err), { technique: r.technique, name: r.nom || 'Error' }));
            };
            w.onerror = ev => { w.terminate(); ko(technique(ev.message || 'Worker indisponible')); };
            w.postMessage(message, transferts || []);
        });
    }
    async function secours() {
        await chargerModuleFichiers();
        if (!(await loadXLSXLib())) throw new Error('la bibliothèque Excel n\'a pas pu être chargée.');
    }
    async function lireFichier(f) {
        await chargerModuleFichiers();
        const buf = await f.arrayBuffer();
        try {
            const r = await viaWorker({ op: 'lire', buf });            // copie : le tampon reste utilisable en secours
            return { lignes: RechercheFichiers.decompacter(r.base), imports: r.imports };
        } catch (e) {
            if (!e.technique) throw e;
            await secours();
            return RechercheFichiers.lire(new Uint8Array(buf));
        }
    }

    // ───────────── Index ─────────────
    function numeroBidon(k) { const u = k.slice(-8); return /^(\d)\1{7}$/.test(u) || '01234567890'.includes(u) || '98765432109'.includes(u); }
    function indexer() {
        index = new Map();
        const parTel = new Map();
        lignes.forEach((r, i) => {
            const ch = (r.t || '').replace(/\D/g, '');
            r.t9 = ch.length >= 8 ? ch.slice(-9) : '';
            r.cu = (r.c || '').toUpperCase();
            r.an = norm(r.a);
            r.nk = mots(r.n).sort().join(' ');
            r.ak = mots(r.a).filter(w => !VIDES.has(w)).join(' ') + '|' + (r.p || '');
            if (r.t9) { let s = parTel.get(r.t9); if (!s) parTel.set(r.t9, s = new Set()); s.add(r.nk); }
            const email = (r.e || '').split('@')[0];
            for (const w of new Set(mots(`${r.n || ''} ${r.a || ''} ${r.v || ''} ${r.p || ''} ${email}`))) {
                if (VIDES.has(w) || w.length < 2 || (/^\d+[a-z]?$/.test(w) && w.length < 5)) continue;
                const l = index.get(w);
                if (l) l.push(i); else index.set(w, [i]);
            }
        });
        // Un même numéro sous 5 noms différents ou plus est un faux numéro saisi à la commande.
        generiques = new Map();
        parTel.forEach((s, k) => { if (s.size >= 5 || numeroBidon(k)) generiques.set(k, s.size); });
        lignes.forEach(r => { r.gp = !!(r.t9 && generiques.has(r.t9)); });
        resumer();
    }
    function resumer() {
        const jours = new Set();
        lignes.forEach(r => { if (/^\d{4}-\d{2}-\d{2}$/.test(r.d || '')) jours.add(r.d); });
        if (!lignes.length || !jours.size) { resume = null; return; }
        const tri = [...jours].sort(), trous = [];
        for (let i = 1; i < tri.length; i++) {
            const manque = (Date.parse(tri[i]) - Date.parse(tri[i - 1])) / 864e5 - 1;
            if (manque >= 3) trous.push([plusJours(tri[i - 1], 1), plusJours(tri[i], -1)]);
        }
        const max = tri[tri.length - 1];
        resume = { n: lignes.length, min: tri[0], max, jours: jours.size, trous, gps: lignes.some(r => r.la2), attente: lignes.filter(r => r.s === EN_ATTENTE && r.d === max).length };
    }

    // ───────────── Recherche ─────────────
    /** Distance de Levenshtein bornée (9 = au-delà du maximum). */
    function distance(a, b, max) {
        if (Math.abs(a.length - b.length) > max) return 9;
        let p = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
            const c = [i]; let mn = i;
            for (let j = 1; j <= b.length; j++) {
                const v = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
                c[j] = v; if (v < mn) mn = v;
            }
            if (mn > max) return 9;
            p = c;
        }
        return p[b.length];
    }
    function similarite(w, t) {
        if (w === t) return 1;
        if (/^\d+$/.test(t)) return 0;
        if (t.length >= 3 && w.startsWith(t)) return 0.85;
        const max = t.length <= 4 ? 0 : t.length <= 7 ? 1 : 2;
        if (max && Math.abs(w.length - t.length) <= max) { const d = distance(w, t, max); if (d <= max) return 1 - 0.2 * d; }
        return 0;
    }
    /** Classe chaque élément saisi : téléphone, n° de colis, code postal, n° de rue ou mot. */
    function analyser(brut) {
        let q = brut.replace(/\+\s*33\s*(\(0\))?\s*/g, '0').replace(/\b0033\s*/g, '0');
        q = q.replace(/\d[\d .\-\/]{5,}\d/g, m => {
            const d = m.replace(/\D/g, ''), gr = m.split(/\D+/);
            if (d.length < 8 || (gr.length === 2 && gr.some(x => x.length === 5) && gr.some(x => x.length <= 4))) return m;
            return d;
        });
        const P = { tel: [], code: [], rue: [], cp: [], mots: [] };
        for (const t of mots(q)) {
            if (/^\d{8,}$/.test(t)) P.tel.push(t);
            else if (/^\d{6,7}$/.test(t)) P.code.push(t);
            else if (/\d/.test(t) && /[a-z]/.test(t) && t.length >= 7) P.code.push(t);
            else if (/^\d{5}$/.test(t)) P.cp.push(t);
            else if (/^\d{1,4}[a-z]?$/.test(t)) P.rue.push(t);
            else if (!VIDES.has(t) && t.length >= 2) P.mots.push(t);
        }
        P.surligner = [...P.mots, ...P.cp, ...P.rue];
        return P;
    }
    function parMot(t, exact) {
        const m = new Map(), ajoute = (l, s) => { for (const i of l) if ((m.get(i) || 0) < s) m.set(i, s); };
        if (index.has(t)) ajoute(index.get(t), 1);
        if (!exact) for (const [w, l] of index) { if (w === t) continue; const s = similarite(w, t); if (s) ajoute(l, s); }
        return m;
    }
    function parTelephone(t) {
        const m = new Map(), n9 = t.slice(-9), partiel = t.replace(/^0/, '');
        lignes.forEach((r, i) => {
            if (r.t9 && (t.length >= 10 ? r.t9 === n9 : r.t9.includes(partiel))) m.set(i, 1);
            else if (r.cu.includes(t)) m.set(i, 1);
        });
        return m;
    }
    function parCode(t) {
        const m = new Map(), T = t.toUpperCase(), chiffres = /^\d+$/.test(t);
        lignes.forEach((r, i) => { if (r.cu.includes(T)) m.set(i, 1); else if (chiffres && r.t9 && r.t9.includes(t)) m.set(i, 0.75); });
        return m;
    }
    function chercher(brut) {
        const P = analyser(brut);
        const parts = [...P.mots.map(t => parMot(t, false)), ...P.cp.map(t => parMot(t, true)), ...P.tel.map(parTelephone), ...P.code.map(parCode)];
        const N = parts.length;
        if (!N) return { P, vide: true, res: [] };
        const cumul = new Map();
        parts.forEach(m => m.forEach((s, i) => { let o = cumul.get(i); if (!o) cumul.set(i, o = [0, 0]); o[0] += s; o[1]++; }));
        let res = [], partiel = false;
        cumul.forEach((o, i) => { if (o[1] === N) res.push([i, o[0] / N]); });
        if (!res.length && N > 1) {
            partiel = true;
            const requis = Math.max(1, Math.ceil(N * 0.6));
            cumul.forEach((o, i) => { if (o[1] >= requis) res.push([i, o[0] / N * 0.9]); });
        }
        if (P.rue.length && res.length) {
            const tests = P.rue.map(x => new RegExp('(^| )' + x.match(/\d+/)[0] + '( ?[a-z])?( |$)'));
            res = res.map(([i, c]) => [i, tests.some(re => re.test(lignes[i].an)) ? c : c * 0.8]);
        }
        let faux = 0;
        if (P.tel.length && !P.mots.length && !P.code.length && !P.cp.length && res.length) {
            const k = P.tel[0].length >= 9 ? P.tel[0].slice(-9) : '';
            if (k && generiques.has(k)) faux = generiques.get(k);
            else if (res.filter(([i]) => lignes[i].gp).length >= res.length * 0.8) faux = new Set(res.map(([i]) => lignes[i].nk)).size;
        }
        return { P, res, partiel, faux };
    }
    /** Regroupe les passages d'un même client (même téléphone fiable, ou même nom + même adresse). */
    function grouper(res) {
        const pere = res.map((_, i) => i), racine = x => { while (pere[x] !== x) { pere[x] = pere[pere[x]]; x = pere[x]; } return x; };
        const vus = new Map();
        res.forEach(([i], j) => {
            const r = lignes[i], cles = [];
            if (r.t9 && !r.gp) cles.push('T' + r.t9);
            if (r.nk) cles.push('N' + r.nk + '|' + r.ak);
            for (const k of cles) { if (vus.has(k)) { const a = racine(j), b = racine(vus.get(k)); if (a !== b) pere[a] = b; } else vus.set(k, j); }
        });
        const g = new Map();
        res.forEach(([i, c], j) => { const k = racine(j); let o = g.get(k); if (!o) g.set(k, o = { c: 0, rs: [] }); o.rs.push(lignes[i]); if (c > o.c) o.c = c; });
        const out = [...g.values()];
        out.forEach(o => {
            o.rs.sort((x, y) => (y.d || '').localeCompare(x.d || ''));
            o.r = o.rs[0];
            o.ok = o.rs.find(x => REUSSIS.has(x.s));
            o.nok = o.rs.filter(x => REUSSIS.has(x.s)).length;
            o.nko = o.rs.filter(x => x.s === ECHEC).length;
            o.tels = [...new Set(o.rs.filter(x => x.t9 && !x.gp).map(x => x.t))];
            o.nbAdr = new Set(o.rs.map(x => x.a + '|' + x.v)).size;
        });
        out.sort((x, y) => y.c - x.c || (!!y.ok - !!x.ok) || (y.r.d || '').localeCompare(x.r.d || ''));
        out.forEach((o, j) => { o.id = 'rc-g' + j; });
        return out;
    }

    // ───────────── Mise en forme ─────────────
    function surligner(txt, P) {
        if (!txt) return '';
        if (!P.surligner.length) return h(txt);
        return String(txt).split(/([\p{L}\p{N}]+)/u).map((s, i) => {
            if (i % 2 === 0) return h(s);
            const w = norm(s), w2 = SYNONYMES[w] || w;
            const oui = P.surligner.some(t => similarite(w2, t) >= 0.6 || (/^\d/.test(t) && w === t.match(/^\d+/)[0]));
            return oui ? `<mark>${h(s)}</mark>` : h(s);
        }).join('');
    }
    const chiffresTel = t => { const d = (t || '').replace(/\D/g, ''); return d.length === 9 && d[0] !== '0' ? '0' + d : d; };
    const fTel = t => { const x = chiffresTel(t); return x.length === 10 ? x.replace(/(\d\d)(?=\d)/g, '$1 ') : (t || ''); };
    const raison = r => RAISONS[r.r] || r.fd || r.r || '';
    const livreur = r => (r.dr || '').replace(/["“”]/g, ' ').replace(/\s+/g, ' ').trim();
    function depot(r) { const g = (r.g || '').replace(/\.$/, '').trim(); return g ? DEPOTS[g.toLowerCase()] || g.charAt(0).toUpperCase() + g.slice(1) : ''; }
    const gpsReel = r => +r.la2 && +r.lo2 ? [+r.la2, +r.lo2] : null;
    const gpsAdresse = r => +r.la && +r.lo ? [+r.la, +r.lo] : null;
    const ecart = r => { const d = +r.di; return gpsReel(r) && d > 300 && d < 50000 ? d : 0; };
    const lienCarte = p => 'https://www.google.com/maps/search/?api=1&query=' + p.join(',');
    const classe = s => REUSSIS.has(s) ? 'ok' : s === ECHEC ? 'ko' : 'no';
    const fait = (l, v) => v ? `<div><dt>${l}</dt><dd>${v}</dd></div>` : '';
    const adresse = r => [r.a, [r.p, r.v].filter(Boolean).join(' ')].filter(Boolean).join(', ');

    function actions(g) {
        const r = g.ok || g.r, pt = g.ok ? gpsReel(g.ok) : null, dest = pt || gpsAdresse(r);
        const tel = g.rs.find(x => x.t9 && !x.gp);
        return `<div class="rc-actions">
            ${pt ? `<a class="btn btn-sm btn-secondary" target="_blank" rel="noopener" href="${lienCarte(pt)}">${ico('location-dot')} Lieu de livraison</a>` : ''}
            <a class="btn btn-sm btn-secondary" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&amp;destination=${dest ? dest.join(',') : escUrl(adresse(r))}">${ico('diamond-turn-right')} Itinéraire</a>
            ${tel ? `<a class="btn btn-sm btn-secondary" href="tel:${chiffresTel(tel.t)}">${ico('phone')} Appeler</a>` : ''}
            <button type="button" class="btn btn-sm btn-secondary" data-rc-copier="${h(adresse(r))}">${ico('copy')} Copier l'adresse</button>
        </div>`;
    }
    function fiabilite(c, partiel) {
        if (partiel) return 'Correspondance partielle : un des éléments saisis ne correspond pas, vérifiez avant de conclure.';
        return c >= 0.9 ? 'Correspondance exacte.' : c >= 0.7 ? 'Correspondance probable (orthographe proche).' : 'Correspondance approximative : vérifiez le nom et l\'adresse.';
    }
    const entete = (icone, titre, sous) => `<div class="rc-v-tete"><span class="rc-v-ico">${ico(icone)}</span><div><h3>${titre}</h3>${sous ? `<p>${sous}</p>` : ''}</div></div>`;
    const alerteEcart = e => e ? `<div class="rc-v-alerte">${ico('triangle-exclamation')}<span>Le livreur a validé à ${fDist(e)} de l'adresse indiquée : fiez-vous au lieu de livraison.</span></div>` : '';
    const bloc = (cls, html) => `<section class="rc-verdict ${cls}" aria-live="polite">${html}</section>`;

    function verdictClient(g, R, autres) {
        const r = g.r, qui = `<b>${h(r.n) || 'Sans nom'}</b> · ${h(adresse(r))}`;
        const pied = `${actions(g)}<p class="rc-v-note">${fiabilite(g.c, R.partiel)}${autres ? ` ${plur(autres, 'autre client moins proche', 'autres clients moins proches')} plus bas.` : ''}</p>`;
        if (g.ok) {
            const o = g.ok;
            return bloc('ok', `${entete('check', 'Déjà livré à ce client', qui)}<dl class="rc-faits">${fait('Dernière livraison', fDate(o.d))}${fait('Dépôt', h(depot(o)))}${fait('Signé par', h(o.sg))}${fait('Livreur', h(livreur(o)))}${fait('Livraisons réussies', fNb(g.nok))}${g.nko ? fait('Échecs', fNb(g.nko)) : ''}</dl>${alerteEcart(ecart(o))}${pied}`);
        }
        if (g.nko) {
            const f = g.rs.find(x => x.s === ECHEC);
            return bloc('ko', `${entete('triangle-exclamation', 'Jamais livré avec succès', qui)}<dl class="rc-faits">${fait('Dernier échec', fDate(f.d))}${fait('Raison', h(raison(f) || 'Non précisée'))}${fait('Livreur', h(livreur(f)))}${fait('Tentatives échouées', fNb(g.nko))}</dl>${pied}`);
        }
        return bloc('', `${entete('circle-question', 'Connu, sans livraison terminée', qui)}<dl class="rc-faits">${fait('Dernier statut', h(STATUT_COURT[r.s] || r.s))}${fait('Date', fDate(r.d))}</dl>${pied}`);
    }
    function choix(t) {
        const vus = t.length <= 12 ? t : t.slice(0, 8);
        return `<div class="rc-choix">${vus.map(g => `<button type="button" data-rc-aller="${g.id}"><span class="rc-point ${g.ok ? 'ok' : g.nko ? 'ko' : ''}"></span><span><b>${h(g.r.n) || 'Sans nom'}</b> · ${h(g.r.a)}, ${h(g.r.v)}<small>${g.ok ? 'Livré le ' + fDate(g.ok.d) : g.nko ? 'Jamais livré : ' + plur(g.nko, 'échec') : 'En attente'}</small></span></button>`).join('')}</div>
            ${t.length > vus.length ? `<p class="rc-v-note">… et ${fNb(t.length - vus.length)} autres plus bas.</p>` : ''}`;
    }
    function verdictAdresse(t, R) {
        const der = t.flatMap(g => g.rs).filter(x => REUSSIS.has(x.s)).sort((a, b) => (b.d || '').localeCompare(a.d || ''))[0];
        const livres = t.filter(g => g.ok).length, r0 = der || t[0].r, note = `<p class="rc-v-note">${fiabilite(t[0].c, R.partiel)}</p>`;
        if (der) return bloc('ok', `${entete('house-circle-check', 'Adresse déjà livrée', h(adresse(r0)))}<dl class="rc-faits">${fait('Dernière livraison', fDate(der.d))}${fait('Dépôt', h(depot(der)))}${fait('Livreur', h(livreur(der)))}${fait('Clients à cette adresse', `${fNb(t.length)} (${plur(livres, 'livré')})`)}</dl>${alerteEcart(ecart(der))}${actions({ ok: der, r: der, rs: [] })}${choix(t)}${note}`);
        return bloc('ko', `${entete('house', 'Adresse connue, jamais livrée', h(adresse(r0)))}<dl class="rc-faits">${fait('Clients à cette adresse', fNb(t.length))}${fait('Livraisons réussies', '0')}</dl>${actions({ ok: null, r: r0, rs: [] })}${choix(t)}${note}`);
    }
    function verdictPlusieurs(t, R) {
        const ok = t.filter(g => g.ok).length, trop = t.length > 12;
        return bloc('multi', `${entete('users', `${fNb(t.length)} clients différents`, `${plur(ok, 'déjà livré', 'déjà livrés')} · ${plur(t.length - ok, 'jamais livré', 'jamais livrés')}`)}
            <p class="rc-v-txt">${trop ? 'Trop nombreux pour conclure : ajoutez un prénom, un nom de rue, une ville ou un numéro.' : 'Lequel cherchez-vous ? Touchez-le pour voir sa fiche, ou ajoutez un prénom, une rue ou une ville.'}</p>
            ${trop ? '' : choix(t)}${R.partiel ? `<p class="rc-v-note">${fiabilite(0, true)}</p>` : ''}`);
    }
    function verdict(gs, R) {
        if (!gs.length) return bloc('', `${entete('magnifying-glass', 'Jamais vu dans l\'historique', `Aucune correspondance du ${fDate(resume.min)} au ${fDate(resume.max)}.`)}<p class="rc-v-txt">Essayez un seul élément : le nom de famille, le nom de rue ou le téléphone.</p>`);
        if (R.faux) return bloc('er', `${entete('ban', 'Numéro générique, non fiable', `Utilisé par ${plur(R.faux, 'client différent', 'clients différents')}.`)}<p class="rc-v-txt">C'est un faux numéro saisi à la commande : il ne permet pas d'identifier le client. Cherchez plutôt par nom ou par adresse.</p>`);
        const t = gs.filter(g => g.c >= gs[0].c - 0.05);
        if (t.length === 1) return verdictClient(gs[0], R, gs.length - 1);
        // « Adresse déjà livrée » exige la même commune : « 12 rue Principale » existe dans des dizaines de villages.
        const memeLieu = R.P.rue.length && t.length <= 60 && new Set(t.map(g => g.r.p || norm(g.r.v))).size === 1;
        return memeLieu ? verdictAdresse(t, R) : verdictPlusieurs(t, R);
    }

    function passage(x) {
        const e = ecart(x), pt = gpsReel(x), w = raison(x);
        const infos = [livreur(x), x.rt && x.rt + (x.ar ? ' · arrêt ' + x.ar : ''), depot(x), x.sg && 'signé : ' + x.sg, x.vd && 'vendeur ' + x.vd, +x.ap ? plur(+x.ap, 'appel') : ''].filter(Boolean).map(h).join(' · ');
        return `<li class="${classe(x.s)}"><div class="rc-p-tete"><b>${fDate(x.d)}</b><span class="rc-p-statut">${h(STATUT_COURT[x.s] || x.s)}</span><button type="button" class="rc-code" data-rc-copier="${h(x.c)}" aria-label="Copier le numéro ${h(x.c)}">${h(x.c)} ${ico('copy')}</button></div>
            ${infos ? `<p>${infos}</p>` : ''}${w ? `<span class="rc-raison">${h(w)}</span>` : ''}
            ${pt ? `<a target="_blank" rel="noopener" href="${lienCarte(pt)}">${ico('location-dot')} Point GPS de validation${e ? ` · à ${fDist(e)} de l'adresse` : ''}</a>` : ''}</li>`;
    }
    function fiche(g, P) {
        const r = g.r, e = g.ok && ecart(g.ok);
        const etat = g.ok ? `<span class="rc-puce ok">${ico('check')} Livré ${fDate(g.ok.d)}</span>` : g.nko ? `<span class="rc-puce ko">${plur(g.nko, 'échec')}</span>` : `<span class="rc-puce">${h(STATUT_COURT[r.s] || r.s)}</span>`;
        const doute = g.c >= 0.9 ? '' : `<span class="rc-puce ${g.c >= 0.7 ? 'ko' : ''}">${g.c >= 0.7 ? 'Orthographe proche' : 'À vérifier'}</span>`;
        const tel = r.t9 ? (r.gp ? `<span class="rc-puce er">n° générique</span> <span class="rc-mu">${h(fTel(r.t))}</span>` : h(fTel(r.t))) : '<span class="rc-mu">Pas de téléphone</span>';
        const noms = [...new Map(g.rs.filter(x => x.n && x.nk !== r.nk).map(x => [x.nk, x.n])).values()].slice(0, 3);
        const tels = g.tels.filter(p => p !== r.t).slice(0, 2);
        const aussi = [noms.length && 'Aussi au nom de ' + noms.map(n => surligner(n, P)).join(', '), tels.length && 'autre n° ' + tels.map(p => h(fTel(p))).join(', '), g.nbAdr > 1 && plur(g.nbAdr - 1, 'autre adresse', 'autres adresses')].filter(Boolean).join(' · ');
        return `<article class="rc-fiche" id="${g.id}">
            <div class="rc-f-tete"><div><h4>${surligner(r.n, P) || 'Sans nom'}</h4>${doute}</div>${etat}</div>
            <p class="rc-li">${ico('location-dot')}<span>${surligner(r.a, P)} <span class="rc-mu">· ${surligner(r.p, P)} ${surligner(r.v, P)}</span></span></p>
            <p class="rc-li">${ico('phone')}<span>${tel}</span></p>
            ${r.e ? `<p class="rc-li rc-mu">${ico('envelope')}<span>${h(r.e)}</span></p>` : ''}
            ${aussi ? `<p class="rc-aussi">${aussi}</p>` : ''}
            ${e ? `<p class="rc-ecart">${ico('triangle-exclamation')} Livré à ${fDist(e)} de l'adresse indiquée</p>` : ''}
            ${actions(g)}
            <details><summary>Historique <span class="rc-mu">· ${plur(g.rs.length, 'passage')}</span>${ico('chevron-down')}</summary><ol class="rc-passages">${g.rs.map(passage).join('')}</ol></details>
        </article>`;
    }
    function accueil() {
        const rec = lsGet(cleRecentes(), []);
        return `<div class="rc-bilan">
                <div><strong>${fNb(resume.n)}</strong><span>livraisons en mémoire, du ${fDate(resume.min)} au ${fDate(resume.max)}</span></div>
                <p>${ico('calendar-day')} Prochain export : à partir du <b>${fDate(resume.max)}</b> inclus</p>
                ${resume.trous.length ? `<p class="rc-attention">${ico('triangle-exclamation')} ${plur(resume.trous.length, 'période manquante', 'périodes manquantes')} dans l'historique <button type="button" class="btn btn-sm btn-secondary" data-rc-act="base">Voir</button></p>` : ''}
            </div>
            ${rec.length ? `<h4 class="rc-sous">Recherches récentes</h4><div class="rc-recentes">${rec.map(q => `<button type="button" data-rc-q="${h(q)}">${h(q)}</button>`).join('')}<button type="button" class="rc-efface" data-rc-act="oublier">Effacer</button></div>` : ''}
            <h4 class="rc-sous">Comment chercher</h4>
            <ul class="rc-aide"><li><b>Un seul élément suffit</b> : nom, téléphone, rue ou bout de n° de colis.</li>
            <li><b>Ou plusieurs à la fois</b> : « jean 45 forge colmar ». Chaque mot affine le résultat.</li>
            <li><b>Fautes tolérées</b> : accents, majuscules, ordre des mots et petites fautes.</li></ul>`;
    }

    // ───────────── Rendu ─────────────
    function rendre() {
        const champ = $('rcInput'), out = $('rcResultats');
        const vide = !resume, brut = champ.value.trim();
        champ.disabled = !pret || vide;
        $('rcFiltres').hidden = vide;
        $('rcBaseBtn').hidden = vide;
        $('rcDepot').hidden = !pret || !vide;
        $('rcEffacer').hidden = !brut;
        $('rcEtat').textContent = !pret ? 'Chargement de l\'historique…' : vide ? '' : `${fNb(resume.n)} livraisons · à jour au ${fDate(resume.max)}`;
        if (!pret || vide) { out.innerHTML = ''; return; }
        if (!brut) { out.innerHTML = accueil(); return; }
        const R = chercher(brut);
        if (R.vide) { out.innerHTML = bloc('', entete('magnifying-glass', 'Précisez votre recherche', 'Saisissez au moins un mot (nom, rue, ville), un code postal, un téléphone ou un n° de colis.')); return; }
        const gs = grouper(R.res), depuis = vue.periode ? plusJours(aujourdhui(), -vue.periode) : '';
        const f = gs.filter(g => (g.r.d || '') >= depuis && (vue.filtre === 'all' || (vue.filtre === 'ok') === !!g.ok));
        const passages = f.reduce((s, g) => s + g.rs.length, 0);
        out.innerHTML = verdict(gs, R)
            + (gs.length ? `<p class="rc-compte">${plur(f.length, 'client')} · ${plur(passages, 'passage')}${vue.filtre !== 'all' || vue.periode ? ' (filtre actif)' : ''}</p>` : '')
            + `<div class="rc-liste">${f.slice(0, vue.visibles).map(g => fiche(g, R.P)).join('')}</div>`
            + (f.length > vue.visibles ? `<button type="button" class="btn btn-secondary rc-plus" data-rc-act="plus">Afficher ${fNb(Math.min(TAILLE_PAGE, f.length - vue.visibles))} de plus</button>` : '');
    }
    function message(html, type) {
        const i = type === 'w' ? 'triangle-exclamation' : type === 'busy' ? 'spinner fa-spin' : 'circle-check';
        $('rcMessage').innerHTML = html ? `<div class="rc-msg ${type || ''}">${ico(i)}<div>${html}</div>${type === 'busy' ? '' : `<button type="button" data-rc-act="fermer-msg" aria-label="Fermer le message">${ico('xmark')}</button>`}</div>` : '';
    }

    // ───────────── Import ─────────────
    /** Fusionne des lignes dans la base. Clé : n° de colis + date (un colis peut avoir plusieurs passages). */
    function fusionner(nouvelles) {
        const parCle = new Map(lignes.map(r => [r.c + '|' + r.d, r]));
        const s = { lues: nouvelles.length, ajout: 0, maj: 0, purge: 0, min: '9', max: '' };
        for (const o of nouvelles) {
            const k = o.c + '|' + o.d, avant = parCle.get(k);
            if (o.d) { if (o.d < s.min) s.min = o.d; if (o.d > s.max) s.max = o.d; }
            if (!avant) s.ajout++;
            else if (o.s === EN_ATTENTE && avant.s !== EN_ATTENTE) continue;   // un vieux fichier n'efface pas un résultat connu
            else s.maj++;
            parCle.set(k, o);
        }
        const dernier = new Map();
        for (const r of parCle.values()) if ((dernier.get(r.c) || '') < (r.d || '')) dernier.set(r.c, r.d || '');
        const tout = [...parCle.values()];
        lignes = tout.filter(r => !(r.s === EN_ATTENTE && dernier.get(r.c) > (r.d || '')));
        s.purge = tout.length - lignes.length;
        return s;
    }
    function importer(f, auto) {
        return enFile(async () => {
            try {
                if (!auto) message(`Lecture de « ${h(f.name)} »…`, 'busy');
                await charger();
                pret = true;
                const lu = await lireFichier(f);
                if (!lu.lignes.length) throw new Error('aucune ligne de colis trouvée dans ce fichier.');
                if (!auto) { message('Ajout à l\'historique…', 'busy'); await pause(); }
                const avant = resume, s = fusionner(lu.lignes);
                if (lu.imports.length && !meta.imports.length) meta.imports = lu.imports;
                meta.imports = [{ name: f.name, at: new Date().toISOString(), read: s.lues, add: s.ajout, upd: s.maj, mn: s.min, mx: s.max }, ...meta.imports].slice(0, 60);
                indexer();
                const garde = await enregistrer();
                if (auto) {
                    showToast(garde ? `Recherche colis : ${plur(s.ajout, 'livraison ajoutée', 'livraisons ajoutées')}, ${fNb(s.maj)} mises à jour` : 'Recherche colis : enregistrement impossible sur cet appareil', garde ? 'success' : 'warning');
                } else {
                    let m = `<b>${h(f.name)}</b> : ${fNb(s.lues)} lignes du ${fDate(s.min)} au ${fDate(s.max)}, dont <b>${fNb(s.ajout)} nouvelles</b> et ${fNb(s.maj)} mises à jour${s.purge ? `. ${fNb(s.purge)} lignes provisoires « Créé » remplacées par leur suite` : ''}.`;
                    const trou = resume && resume.trous.length > (avant ? avant.trous.length : 0);
                    if (trou) m += `<br><span class="rc-attention">${plur(resume.trous.length, 'période sans données', 'périodes sans données')} : voir « Base ».</span>`;
                    if (!garde) m += '<br><span class="rc-attention">Le navigateur n\'a pas pu enregistrer la base : elle sera perdue à la fermeture. Exportez-la depuis « Base ».</span>';
                    message(m, trou || !garde ? 'w' : '');
                }
            } catch (e) {
                if (!auto) message('Import impossible : ' + h(e.message), 'w');
                else if (e.name !== 'FormatInconnu') reportError(null, e, null, { silent: true });   // fichier d'un autre format : rien à signaler
            }
            rendre();
        });
    }
    const autoActif = () => lsGet(CLE_AUTO, true) !== false;
    /** Reprend les EPOD importés dans les autres onglets, sans modifier leurs fonctions d'import. */
    function surveillerImports() {
        const reprendre = f => { if (f && autoActif()) setTimeout(() => importer(f, true), 4000); };   // laisse passer l'import principal
        document.addEventListener('change', e => {
            if (['epodInput', 'recapMensuelInput', 'ccFileInput'].includes(e.target.id)) reprendre(e.target.files && e.target.files[0]);
        }, true);
        $('uploadZoneEPOD').addEventListener('drop', e => reprendre(e.dataTransfer && e.dataTransfer.files[0]), true);
    }

    // ───────────── Panneau « Base » ─────────────
    function ouvrirBase() {
        const c = resume, imp = meta.imports;
        $('rcBaseContenu').innerHTML = `
            <dl class="rc-chiffres"><div><dt>Livraisons</dt><dd>${fNb(c.n)}</dd></div><div><dt>Période</dt><dd>${fDate(c.min)} → ${fDate(c.max)}</dd></div>
            <div><dt>Jours avec données</dt><dd>${fNb(c.jours)}</dd></div><div><dt>Faux numéros détectés</dt><dd>${fNb(generiques.size)}</dd></div></dl>
            <p class="rc-boite">${ico('calendar-day')}<span><b>Prochain export : à partir du ${fDate(c.max)} inclus.</b> Les lignes déjà présentes sont mises à jour, les autres s'ajoutent.${c.attente ? ` ${plur(c.attente, 'colis de ce jour est encore « Créé »', 'colis de ce jour sont encore « Créé »')}.` : ''}</span></p>
            ${c.trous.length ? `<p class="rc-boite w">${ico('triangle-exclamation')}<span>Périodes sans aucune donnée :<br>${c.trous.map(t => `du ${fDate(t[0])} au ${fDate(t[1])}`).join('<br>')}</span></p>` : ''}
            ${c.gps ? '' : `<p class="rc-boite w">${ico('triangle-exclamation')}<span>Aucun point GPS de livraison dans les fichiers importés.</span></p>`}
            <label class="rc-auto"><input type="checkbox" id="rcAuto" ${autoActif() ? 'checked' : ''}> Ajouter aussi les EPOD importés dans Historique &amp; Salaires et Contrôle EPOD</label>
            <div class="rc-actions"><button type="button" class="btn btn-primary" data-rc-act="importer">${ico('file-import')} Importer</button>
            <button type="button" class="btn btn-secondary" data-rc-act="exporter">${ico('download')} Exporter la base (Excel)</button>
            <button type="button" class="btn btn-danger" data-rc-act="vider">${ico('trash')} Tout effacer</button></div>
            <p class="rc-mu">Cet historique est enregistré sur cet appareil uniquement, séparément pour chaque compte. L'export Excel sert de <b>sauvegarde</b> et permet de l'importer sur un autre appareil. Les instantanés de l'application ne le contiennent pas.</p>
            <h4 class="rc-sous">Historique des imports</h4>
            ${imp.length ? imp.map(i => `<div class="rc-import"><b>${h(i.name)}</b><span>${h(new Date(i.at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }))} · ${fNb(i.read)} lignes du ${fDate(i.mn)} au ${fDate(i.mx)} · ${fNb(i.add)} nouvelles · ${fNb(i.upd)} mises à jour</span></div>`).join('') : '<p class="rc-mu">Aucun import enregistré.</p>'}`;
        openModal('rechercheBase');
    }
    async function exporter(btn) {
        const libelle = btn.innerHTML;
        btn.disabled = true; btn.textContent = 'Préparation…';
        try {
            const base = RechercheFichiers.compacter(lignes);
            let buf;
            try { buf = await viaWorker({ op: 'ecrire', base }); }
            catch (e) { if (!e.technique) throw e; await secours(); buf = RechercheFichiers.ecrire(base); }
            const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
            const a = el('a', { href: url, download: `base-colis-${resume.min}-au-${resume.max}.xlsx` });
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
        } catch (e) { reportError(null, e, 'Export impossible : ' + e.message); }
        btn.disabled = false; btn.innerHTML = libelle;
    }
    async function vider() {
        if (!confirm(`Effacer les ${fNb(resume.n)} livraisons de la recherche sur cet appareil ?\n\nCette action est définitive. Exportez la base avant si vous voulez la conserver.\nLes salaires et le Contrôle EPOD ne sont pas concernés.`)) return;
        await enFile(async () => {
            await idbDelete('recherche:meta:' + compte);
            await idbDelete('recherche:base:' + compte);
            lignes = []; meta = { imports: [], rev: 0 }; indexer();
        });
        lsSet(cleRecentes(), []);
        $('rcInput').value = '';
        closeModal('rechercheBase');
        message('Historique de recherche effacé.');
        rendre();
    }

    // ───────────── Interactions ─────────────
    function memoriser() {
        const q = $('rcInput').value.trim();
        if (q.length < 3 || !resume) return;
        lsSet(cleRecentes(), [q, ...lsGet(cleRecentes(), []).filter(x => x !== q)].slice(0, 8));
    }
    async function copier(s) {
        try { await navigator.clipboard.writeText(s); showToast('Copié : ' + s.slice(0, 40), 'success'); }
        catch (e) { showToast('Copie refusée par le navigateur', 'warning'); }
    }
    function auClic(e) {
        const b = e.target.closest('[data-rc-copier],[data-rc-aller],[data-rc-q],[data-rc-act],[data-rc-filtre]');
        if (!b) return;
        const d = b.dataset;
        if (d.rcCopier !== undefined) copier(d.rcCopier);
        else if (d.rcAller) {
            // La fiche visée peut être masquée par un filtre ou la pagination.
            if (!$(d.rcAller)) { vue.visibles = Infinity; choisirFiltre('all'); vue.periode = 0; $('rcPeriode').value = '0'; rendre(); }
            const f = $(d.rcAller);
            f.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
            f.classList.add('rc-vise'); setTimeout(() => f.classList.remove('rc-vise'), 1600);
        }
        else if (d.rcQ !== undefined) { $('rcInput').value = d.rcQ; rendre(); }
        else if (d.rcFiltre) { choisirFiltre(d.rcFiltre); vue.visibles = TAILLE_PAGE; rendre(); }
        else ({
            plus: () => { vue.visibles += TAILLE_PAGE; rendre(); },
            base: ouvrirBase,
            oublier: () => { lsSet(cleRecentes(), []); rendre(); },
            'fermer-msg': () => message(''),
            effacer: () => { $('rcInput').value = ''; rendre(); $('rcInput').focus(); },
            importer: () => { closeModal('rechercheBase'); $('rcFichier').click(); },
            exporter: () => exporter(b),
            vider
        })[d.rcAct]();
    }
    function choisirFiltre(f) {
        vue.filtre = f;
        document.querySelectorAll('[data-rc-filtre]').forEach(x => { const on = x.dataset.rcFiltre === f; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    }
    function brancher() {
        const onglet = $('tab-recherche'), champ = $('rcInput');
        let t1, t2;
        onglet.addEventListener('click', auClic);
        $('modalRechercheBase').addEventListener('click', e => { if (e.target.id === 'modalRechercheBase') closeModal('rechercheBase'); else auClic(e); });
        $('modalRechercheBase').addEventListener('change', e => { if (e.target.id === 'rcAuto') lsSet(CLE_AUTO, e.target.checked); });
        champ.addEventListener('input', () => { clearTimeout(t1); clearTimeout(t2); vue.visibles = TAILLE_PAGE; t1 = setTimeout(rendre, 140); t2 = setTimeout(memoriser, 1800); });
        champ.addEventListener('keydown', e => { if (e.key === 'Enter') { memoriser(); champ.blur(); } if (e.key === 'Escape') { champ.value = ''; rendre(); } });
        $('rcPeriode').addEventListener('change', e => { vue.periode = +e.target.value; vue.visibles = TAILLE_PAGE; rendre(); });
        $('rcFichier').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importer(f); });
        ['dragover', 'dragleave', 'drop'].forEach(ev => onglet.addEventListener(ev, e => {
            e.preventDefault();
            $('rcDepot').classList.toggle('drag-over', ev === 'dragover');
            if (ev === 'drop' && e.dataTransfer.files[0]) importer(e.dataTransfer.files[0]);
        }));
        surveillerImports();
    }

    /** Appelée par switchTab('recherche') : l'historique n'est chargé qu'à la première visite. */
    async function afficher() {
        rendre();
        try { await enFile(charger); pret = true; }
        catch (e) { pret = true; reportError(null, e, 'Historique de recherche illisible sur cet appareil.'); }
        rendre();
        if (resume && matchMedia('(pointer: fine)').matches) $('rcInput').focus();
    }
    /** Ouvre l'onglet avec une recherche déjà saisie (accueil, autres modules). */
    function ouvrir(q) {
        $('rcInput').value = String(q || '').trim().split(/\r?\n/)[0];
        switchTab('recherche');
    }

    brancher();
    return { afficher, ouvrir };
})();
