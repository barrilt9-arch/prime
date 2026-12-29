// Robô de notificações do PRIME: roda a cada 5 min no GitHub Actions,
// olha a rotina e as atividades de cada conta e manda o aviso pelo Firebase.
import admin from 'firebase-admin';

const SA = process.env.FIREBASE_SA;
if (!SA) { console.log('Chave do Firebase (FIREBASE_SA) ainda não configurada. Nada a fazer.'); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(SA)) });
const db = admin.firestore();
const fcm = admin.messaging();

const JANELA = 20 * 60 * 1000; // o GitHub pode atrasar: aceita avisos de até 20 min atrás
const NUDGE = [10, 12, 14, 16, 18, 20];
const pad = (n) => String(n).padStart(2, '0');
const now = new Date(); // TZ=America/Recife no workflow
const td = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const at = (date, time) => { const [y, m, d] = date.split('-').map(Number); const [h, mi] = time.split(':').map(Number); return new Date(y, m - 1, d, h, mi).getTime(); };
const fmt = (n) => (Math.round(n * 100) / 100).toLocaleString('pt-BR');
const quando = (min) => (min <= 0 ? 'Agora' : min >= 60 ? `Em ${min / 60}h` : `Em ${min} min`);

const tokSnap = await db.collectionGroup('push').get();
const porConta = {};
for (const d of tokSnap.docs) {
  const parts = d.ref.path.split('/'); // prime/{uid}/push/{id}
  if (parts[0] !== 'prime' || parts.length !== 4 || !d.get('token')) continue;
  (porConta[parts[1]] ||= []).push({ ref: d.ref, token: d.get('token') });
}

for (const [uid, toks] of Object.entries(porConta)) {
  const base = db.collection('prime').doc(uid);
  const [rotS, atvS, diaS, logS, divS] = await Promise.all([
    base.collection('rotina').get(), base.collection('atividades').where('done', '==', false).get(),
    base.collection('dias').doc(td).get(), base.collection('pushlog').doc(td).get(), base.collection('dividas').get()]);
  const dia = diaS.exists ? diaS.data() : {}; const done = dia.done || {}; const cnt = dia.cnt || {};
  const sent = logS.exists ? (logS.data().k || {}) : {};
  const t = now.getTime(); const fila = [];
  const add = (key, title, body) => { if (!sent[key]) { sent[key] = t; fila.push({ key, title, body }); } };

  const ROTINA_ON = false; // aba Rotina desligada por enquanto
  for (const d of (ROTINA_ON ? rotS.docs : [])) {
    const r = d.data(); const id = d.id;
    const feito = r.kind === 'count' ? (cnt[id] || 0) >= r.goal : !!done[id];
    if (feito) continue;
    if (r.time && r.alert >= 0) { const a = at(td, r.time) - r.alert * 60000; if (t >= a && t - a < JANELA) add(id, r.title, `${quando(r.alert)} · ${r.time}`); }
    if (r.kind === 'count' && +r.nudge) for (const h of NUDGE) {
      const a = at(td, `${pad(h)}:00`); if (t >= a && t - a < JANELA) add(`${id}@${h}`, r.title, `${fmt(cnt[id] || 0)} de ${fmt(r.goal)} ${r.unit || ''} até agora`);
    }
  }
  for (const d of atvS.docs) {
    const a = d.data();
    if (a.snooze && t >= a.snooze && t - a.snooze < JANELA) { add(`${d.id}@s${a.snooze}`, a.title, 'Lembrete adiado'); continue; }
    if (a.date === td && a.time && a.alert >= 0) { const x = at(a.date, a.time) - a.alert * 60000; if (t >= x && t - x < JANELA) add(d.id, a.title, `${quando(a.alert)} · ${a.time}`); }
  }
  // dívidas: aviso às 9h no dia do vencimento e no dia anterior
  const nove = at(td, '09:00');
  if (t >= nove && t - nove < JANELA) for (const d of divS.docs) {
    const v = d.data(); const pagos = (v.pagos || []).reduce((a, p) => a + (p.cents || 0), 0);
    const saldo = Math.max(0, (v.total || 0) - (v.jaPago || 0) - pagos); if (!saldo || !v.dia) continue;
    const mDay = (y, m, dd) => new Date(y, m, Math.min(dd, new Date(y, m + 1, 0).getDate()));
    let ini; if (v.inicio) { const [iy, im, idd] = v.inicio.split('-').map(Number); ini = new Date(iy, im - 1, idd); } else { const c = new Date(v.created || Date.now()); ini = mDay(c.getFullYear(), c.getMonth() + 1, v.dia); }
    const due = mDay(ini.getFullYear(), ini.getMonth() + (v.pagos || []).filter((p) => p.tipo !== 'abate').length, v.dia);
    const hoje = new Date(now.getFullYear(), now.getMonth(), now.getDate()); const dias = Math.round((due - hoje) / 864e5);
    const parc = v.parcela ? ` · parcela ${(Math.min(v.parcela, saldo) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}` : '';
    if (dias === 0) add('div:' + d.id, `Vence hoje: ${v.nome}`, `Falta ${(saldo / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}${parc}`);
    else if (dias === 1) add('div1:' + d.id, `Vence amanhã: ${v.nome}`, `Falta ${(saldo / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}${parc}`);
  }
  if (process.env.TESTE === 'sim') fila.push({ key: 'teste-' + t, title: 'PRIME funcionando ⚡', body: 'Suas notificações estão ativas neste celular.' });
  if (!fila.length) continue;

  for (const n of fila) {
    const res = await fcm.sendEachForMulticast({
      tokens: toks.map((x) => x.token),
      data: { title: n.title, body: n.body, tag: n.key },
      webpush: { headers: { Urgency: 'high', TTL: '1800' } }
    });
    res.responses.forEach((r, i) => {
      const c = r.error && r.error.code;
      if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token' || c === 'messaging/invalid-argument') toks[i].ref.delete().catch(() => {});
    });
    console.log(`${uid.slice(0, 6)}… ${n.title}: ${res.successCount} enviado(s)`);
  }
  await base.collection('pushlog').doc(td).set({ k: sent }, { merge: true });
}
console.log('Pronto', new Date().toISOString());
