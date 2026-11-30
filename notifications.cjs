const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

initializeApp({
  projectId: 'mes-controles-techniques'
});

const db = getFirestore();
const messaging = getMessaging();

const UID_COLLECTIF = 'qMwMoKB9x8gn7k3lAmW1OpzklPI3';

function joursRestants(date) {
  const aujourdHui = new Intl.DateTimeFormat('fr-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  return Math.round(
    (Date.parse(date) - Date.parse(aujourdHui)) / 86400000
  );
}

function dateFr(date) {
  return date.split('-').reverse().join('/');
}

async function envoyer(appareils, titre, texte, tag, document, date, rdv) {
  let erreurs = 0;

  for (const appareil of appareils) {
    try {
      const actuel = await document.ref.get();
      if (!actuel.exists || actuel.data().date !== date || (actuel.data().rdvPris === true) !== rdv) return false;
      await messaging.send({
        webpush: { headers: { TTL: "300" } },
        token: appareil.data().token,
        data: {
          title: titre,
          body: texte,
          tag: tag,
          type: tag.startsWith("retard-") ? "retard" : "rappel"
        }
      });
    } catch (err) {
      if (
        err.code === 'messaging/registration-token-not-registered' ||
        err.code === 'messaging/invalid-registration-token'
      ) {
        await appareil.ref.update({ actif: false });
      } else {
        erreurs++;
        console.error('Erreur envoi :', err.code);
      }
    }
  }

  if (erreurs > 0) {
    throw new Error('Certains envois ont echoue');
  }
  return true;
}

async function main() {
  const inscriptions = await db.collection('notifications').get();

  const appareils = inscriptions.docs.filter(d =>
    d.data().actif === true &&
    d.data().uid === UID_COLLECTIF &&
    typeof d.data().token === 'string'
  );

  console.log('Appareils actifs :', appareils.length);

  if (appareils.length === 0) return;

  if (process.env.TEST_NOTIFICATION === 'true') {
    console.log('Mode test : aucun envoi');
    return;
  }

  const controles = await db.collection('controles_techniques').get();

  for (const document of controles.docs) {
    try {
    const frais = await document.ref.get();
    if (!frais.exists) continue;
    const vehicule = frais.data();
    const nom = vehicule.name || 'Vehicule';
    const date = vehicule.date;
    const rdv = vehicule.rdvPris === true;

    if (typeof date !== 'string') continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;

    const jours = joursRestants(date);

    const reference = db.collection('suivi_notifications')
      .doc(document.id);

    const ancien = await reference.get();
    const suivi = ancien.data() || {};

    const memeDate = suivi.date === date;
    const rappels = memeDate
      ? (suivi.rappels || [])
      : [];

    if (
      rdv &&
      (!memeDate || suivi.rdvPris !== true)
    ) {
      if (!await envoyer(
        appareils,
        'Rendez-vous pris pour ' + nom,
        'Le rendez-vous pour le contrôle technique a été pris. Échéance : ' + dateFr(date),
        'rdv-' + document.id, document, date, rdv
      )) continue;
      await reference.set({ date, rdvPris: true, rappels }, { merge: true });
    }

    // Alerte de retard, distincte des rappels habituels.
    const maintenant = new Date();
    const jourParis = new Intl.DateTimeFormat('fr-CA', {timeZone:'Europe/Paris', year:'numeric', month:'2-digit', day:'2-digit'}).format(maintenant);
    const heureParis = Number(new Intl.DateTimeFormat('fr-FR', {timeZone:'Europe/Paris', hour:'2-digit', hourCycle:'h23'}).format(maintenant));
    const creneau = heureParis >= 16 ? '16' : heureParis >= 10 ? '10' : null;
    const cleRetard = jourParis + '-' + creneau;
    if (jours < 0 && !rdv && creneau && (!memeDate || suivi.dernierRetard !== cleRetard)) {
      if (!await envoyer(appareils,
        '⚠️ ATTENTION – Contrôle technique dépassé : ' + nom,
        'Échéance dépassée depuis ' + (-jours) + ' jour(s) (' + dateFr(date) + '). Aucun rendez-vous enregistré. Veuillez prendre rendez-vous rapidement.',
        'retard-' + document.id + '-' + cleRetard, document, date, rdv)) continue;
      await reference.set({date, dernierRetard: cleRetard}, {merge:true});
    }

    const seuils = rdv
      ? [7, 0]
      : [60, 45, 30, 15, 7, 0];

    if (seuils.includes(jours) && !rappels.includes(jours)) {
      if (!await envoyer(
        appareils,
        'Controle technique : ' + nom,
        jours === 0
          ? 'Controle technique a effectuer aujourd’hui !'
          : 'Echeance dans ' + jours + ' jours, le ' + dateFr(date),
        'rappel-' + document.id + '-' + jours, document, date, rdv
      )) continue;

      rappels.push(jours);
    }

    await reference.set({
      date: date,
      rdvPris: rdv,
      rappels: rappels,
      dernierRetard: jours < 0 && !rdv && creneau ? cleRetard : (memeDate ? suivi.dernierRetard || null : null)
    });
    } catch (err) { console.error("Erreur controle", document.id, err.message); process.exitCode = 1; }
  }

  console.log('Verification terminee');
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
