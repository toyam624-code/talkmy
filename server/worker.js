// AI톡 먼저 연락 서버 (Cloudflare Worker)
// 필요한 설정: KV 연결 이름 DB, 크론 트리거 */30 * * * *
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' } });
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ub64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const enc = new TextEncoder();
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o };

async function vapid(env) {
  let v = await env.DB.get('vapid', 'json');
  if (!v) {
    const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { pub: b64u(await crypto.subtle.exportKey('raw', k.publicKey)), jwk: await crypto.subtle.exportKey('jwk', k.privateKey) };
    await env.DB.put('vapid', JSON.stringify(v));
  }
  return v;
}
async function hkdf(salt, ikm, info, bits) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bits));
}
async function webpush(env, sub, data) {
  const v = await vapid(env), ep = new URL(sub.endpoint);
  const hd = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))), pl = b64u(enc.encode(JSON.stringify({ aud: ep.origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: 'mailto:aitalk@example.com' })));
  const pk = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const jwt = hd + '.' + pl + '.' + b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pk, enc.encode(hd + '.' + pl)));
  const ua = ub64(sub.keys.p256dh), auth = ub64(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, cat(enc.encode('WebPush: info\0'), ua, asPub), 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 96);
  const ck = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, ck, cat(enc.encode(JSON.stringify(data)), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);
  const body = cat(salt, rs, new Uint8Array([65]), asPub, ct);
  return fetch(sub.endpoint, { method: 'POST', headers: { authorization: `vapid t=${jwt}, k=${v.pub}`, ttl: '86400', urgency: 'high', 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream' }, body });
}

async function llm(c, sys, msgs, loose) {
  const p = c.prov, key = c.key, model = c.model, temp = c.temp ?? 1, max = c.max || 1024;
  if (p === 'gemini') {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents: msgs.map(m => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.content }] })), generationConfig: { temperature: temp, maxOutputTokens: max + 8192 }, ...(loose ? { safetySettings: ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT'].map(category => ({ category, threshold: 'BLOCK_NONE' })) } : {}) }) });
    const j = await r.json(); const cd = j.candidates && j.candidates[0];
    return cd && cd.content && cd.content.parts ? cd.content.parts.filter(x => !x.thought).map(x => x.text || '').join('') : '';
  }
  if (p === 'anthropic') {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model, max_tokens: max, temperature: Math.min(1, temp), system: sys, messages: msgs }) });
    const j = await r.json(); return (j.content || []).filter(x => x.type === 'text').map(x => x.text).join('\n');
  }
  const body = { model, messages: [{ role: 'system', content: sys }, ...msgs] };
  if (p === 'openai') body.max_completion_tokens = max; else { body.max_tokens = max; body.temperature = temp }
  const r = await fetch(c.base.replace(/\/+$/, '') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
  const j = await r.json(); return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
}

const ago = ms => { const m = Math.round(ms / 60000); return m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간` : `${Math.floor(m / 1440)}일` };
const clean = l => l.replace(/\[\s*(?:사진|photo)\s*[:：][^\]]*\]/gi, '📷 사진').replace(/\[\s*이모티콘\s*[:：][^\]]*\]/g, '이모티콘').replace(/\[\s*번역\s*[:：][^\]]*\]/g, '').replace(/^["“](.*)["”]$/, '$1').trim();
const lines = (t, name) => t.split(/\n+/).map(x => clean(x.trim().replace(new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[:：]\\s*'), ''))).filter(Boolean);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const KS = uid => ({ cfg: 'c:' + uid, room: id => 'r:' + uid + ':' + id, inbox: 'i:' + uid, jobs: 'j:' + uid });
const MAXU = 6;
async function users(env) { return (await env.DB.get('users', 'json')) || [] }
async function migrate(env) {
  const old = await env.DB.get('cfg', 'json'); if (!old || !old.token) return;
  const uid = old.token.slice(0, 16), K = KS(uid), us = await users(env);
  if (!us.includes(uid)) { us.push(uid); await env.DB.put('users', JSON.stringify(us)) }
  for (const id of old.rooms || []) { const r = await env.DB.get('room:' + id); if (r) { await env.DB.put(K.room(id), r); await env.DB.delete('room:' + id) } }
  const ib = await env.DB.get('inbox'); if (ib) { await env.DB.put(K.inbox, ib); await env.DB.delete('inbox') }
  const jb = await env.DB.get('jobs'); if (jb) { await env.DB.put(K.jobs, jb); await env.DB.delete('jobs') }
  await env.DB.put(K.cfg, JSON.stringify(old)); await env.DB.delete('cfg');
}
async function pushLines(env, U, r, id, t) {
  if (r.mute) return;
  const ls = lines(t, r.name).slice(0, 6);
  for (let i = 0; i < ls.length; i++) {
    if (i) await sleep(Math.min(2500, 700 + ls[i].length * 40));
    const res = await webpush(env, U.cfg.sub, { title: r.name, body: ls[i], rid: id, tag: id + '-' + Date.now() + '-' + i });
    if (res.status === 404 || res.status === 410) { U.cfg.sub = null; await env.DB.put(U.K.cfg, JSON.stringify(U.cfg)); return }
  }
}
async function addInbox(env, U, item) { item.id = item.rid + '-' + item.ts + '-' + Math.random().toString(36).slice(2, 7); const ib = (await env.DB.get(U.K.inbox, 'json')) || []; ib.push(item); await env.DB.put(U.K.inbox, JSON.stringify(ib.slice(-50))) }
async function jobs(env, U) { return (await env.DB.get(U.K.jobs, 'json')) || {} }
async function answer(env, U, r) {
  const J0 = await jobs(env, U); const jb = J0[r.id];
  if (jb && jb.run && Date.now() - jb.run < 90000) return;
  if (jb) { jb.run = Date.now(); await env.DB.put(U.K.jobs, JSON.stringify(J0)) }
  const done = async () => { const J1 = await jobs(env, U); delete J1[r.id]; await env.DB.put(U.K.jobs, JSON.stringify(J1)) };
  const msgs = (r.hist || []).slice(-40).map(m => ({ ...m })); while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return done();
  let t = ''; try { t = (await llm(U.cfg.conf, r.sys, msgs, r.loose)).replace(/<think>[\s\S]*?<\/think>/g, '').trim() } catch (e) { console.log('reply llm error', e && e.message) }
  if (!t) { const J2 = await jobs(env, U); if (J2[r.id]) { J2[r.id].run = 0; J2[r.id].n = (J2[r.id].n || 0) + 1; if (J2[r.id].n > 5) delete J2[r.id]; await env.DB.put(U.K.jobs, JSON.stringify(J2)) } return }
  await done(); const now = Date.now();
  await addInbox(env, U, { rid: r.id, t, ts: now, ans: r.last });
  r.hist = [...(r.hist || []), { role: 'assistant', content: t }].slice(-40); r.last = now; r.lastR = 'a'; r.pk = 0;
  await env.DB.put(U.K.room(r.id), JSON.stringify(r));
  await pushLines(env, U, r, r.id, t);
}

async function tickUser(env, uid, sched) {
  const K = KS(uid), cfg = await env.DB.get(K.cfg, 'json'); if (!cfg || !cfg.sub || !cfg.conf || !cfg.conf.key) return 'off';
  const U = { uid, K, cfg };
  const J = await jobs(env, U);
  for (const id of Object.keys(J)) {
    const jb = J[id]; if (jb.run && Date.now() - jb.run < 90000) continue;
    if (Date.now() - jb.at > 20 * 60000) { delete J[id]; await env.DB.put(K.jobs, JSON.stringify(J)); continue }
    const r = await env.DB.get(K.room(id), 'json'); if (r) await answer(env, U, r);
  }
  if (sched !== 'force' && Math.floor((sched || Date.now()) / 60000) % 30 !== 0) return 'jobs';
  const now = Date.now(), tz = cfg.tz ?? 540, loc = new Date(now + tz * 60000), hr = loc.getUTCHours();
  const when = `${loc.getUTCFullYear()}년 ${loc.getUTCMonth() + 1}월 ${loc.getUTCDate()}일 (${'일월화수목금토'[loc.getUTCDay()]}) ${hr < 12 ? '오전' : '오후'} ${hr % 12 || 12}시 ${loc.getUTCMinutes()}분`;
  let sent = 0;
  for (const id of cfg.rooms || []) {
    const r = await env.DB.get(K.room(id), 'json'); if (!r || !r.on) continue;
    const gap = now - r.last; if (gap < 40 * 60000) continue;
    const pk = r.pk || 0; if (pk >= 4 || (pk && now - (r.pkAt || 0) < 90 * 60000)) continue;
    if (Math.random() > ((hr >= 2 && hr < 8) ? 0.15 : 0.55)) continue;
    const hint = `(지금은 ${when}이다. 마지막 대화 후 ${ago(gap)} 지났다.${r.lastR === 'u' ? ' 상대가 마지막에 보낸 톡에 네가 아직 답하지 않았다.' : ''}${pk ? ` 너는 이미 먼저 ${pk}번 톡을 보냈는데 상대가 아직 답이 없다.` : ''} 지금 휴대폰을 보다가 ${r.me || '상대'}에게 먼저 톡을 보낼지 캐릭터로서 스스로 정한다. 지금 시간대와 너의 하루 일과, 마지막 대화 분위기를 생각한다. 매번 보낼 필요는 없고, 보낼 이유나 마음이 없으면 정확히 PASS 한 단어만 쓴다. 보낸다면 평소 톡처럼 메시지만 쓴다. 여러 줄이면 각각 따로 보내진다.)`;
    const msgs = (r.hist || []).slice(-40).map(m => ({ ...m }));
    if (msgs.length && msgs[msgs.length - 1].role === 'user') msgs[msgs.length - 1].content += '\n' + hint; else msgs.push({ role: 'user', content: hint });
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    let t = ''; try { t = (await llm(cfg.conf, r.sys, msgs, r.loose)).replace(/<think>[\s\S]*?<\/think>/g, '').trim() } catch (e) { continue }
    if (!t || /^PASS\b/i.test(t)) continue;
    t = t.replace(/\bPASS\b\s*$/i, '').trim(); if (!t) continue;
    await addInbox(env, U, { rid: id, t, ts: now });
    r.hist = [...(r.hist || []), { role: 'assistant', content: t }].slice(-40); r.last = now; r.lastR = 'a'; r.pk = pk + 1; r.pkAt = now;
    await env.DB.put(K.room(id), JSON.stringify(r));
    await pushLines(env, U, r, id, t);
    if (!cfg.sub) break;
    sent++;
  }
  return 'sent ' + sent;
}
async function tick(env, sched) { await migrate(env); const out = []; for (const uid of await users(env)) { try { out.push(await tickUser(env, uid, sched)) } catch (e) { console.log('tick', uid, e && e.message) } } return out.join(',') }

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return J({});
    const u = new URL(req.url);
    if (!env.DB) return J({ error: 'KV(DB)가 연결되지 않았어요' }, 500);
    if (u.pathname === '/vapid') return J({ key: (await vapid(env)).pub });
    if (req.method !== 'POST') return J({ ok: true, app: 'aitalk' });
    const b = await req.json().catch(() => ({}));
    if (!b.token || String(b.token).length < 16) return J({ error: 'no token' }, 401);
    await migrate(env);
    const uid = String(b.token).slice(0, 16), K = KS(uid);
    let cfg = await env.DB.get(K.cfg, 'json');
    if (!cfg) {
      const us = await users(env);
      if (!us.includes(uid)) { if (us.length >= MAXU) return J({ error: '이 서버는 사용자가 꽉 찼어요' }, 403); us.push(uid); await env.DB.put('users', JSON.stringify(us)) }
      cfg = { token: b.token };
    } else if (cfg.token !== b.token) return J({ error: '연결 정보가 맞지 않아요' }, 403);
    const U = { uid, K, cfg };
    if (u.pathname === '/conf') {
      if (b.sub !== undefined) cfg.sub = b.sub; if (b.conf) cfg.conf = b.conf; if (b.tz != null) cfg.tz = b.tz; if (b.rooms) cfg.rooms = b.rooms;
      await env.DB.put(K.cfg, JSON.stringify(cfg)); return J({ ok: true });
    }
    if (u.pathname === '/room') {
      const old = await env.DB.get(K.room(b.room.id), 'json');
      const r = { ...b.room }; if (old && old.last >= r.last) { r.pk = old.pk; r.pkAt = old.pkAt } else { r.pk = 0 }
      await env.DB.put(K.room(r.id), JSON.stringify(r));
      if (!(cfg.rooms || []).includes(r.id)) { cfg.rooms = [...(cfg.rooms || []), r.id]; await env.DB.put(K.cfg, JSON.stringify(cfg)) }
      return J({ ok: true });
    }
    if (u.pathname === '/reply') {
      if (!cfg.sub || !cfg.conf) return J({ error: '알림이 꺼져 있어요' }, 400);
      const r = { ...b.room, pk: 0 }; await env.DB.put(K.room(r.id), JSON.stringify(r));
      if (!(cfg.rooms || []).includes(r.id)) { cfg.rooms = [...(cfg.rooms || []), r.id]; await env.DB.put(K.cfg, JSON.stringify(cfg)) }
      const J0 = await jobs(env, U); J0[r.id] = { at: Date.now(), run: 0 }; await env.DB.put(K.jobs, JSON.stringify(J0));
      ctx.waitUntil((async () => { await sleep(800 + Math.random() * 1200); await answer(env, U, r) })());
      return J({ ok: true });
    }
    if (u.pathname === '/inbox') { const ib = (await env.DB.get(K.inbox, 'json')) || []; if (ib.length) await env.DB.put(K.inbox, '[]'); return J({ items: ib }) }
    if (u.pathname === '/test') { if (!cfg.sub) return J({ error: '알림 구독이 없어요' }, 400); const r = await webpush(env, cfg.sub, { title: 'AI톡', body: '알림 연결 성공! 이제 캐릭터가 먼저 톡할 수 있어요.', rid: '', tag: 'test' }); return J({ ok: r.ok, status: r.status }) }
    if (u.pathname === '/tick') return J({ r: await tickUser(env, uid, 'force') });
    if (u.pathname === '/off') { await env.DB.delete(K.cfg); const us = (await users(env)).filter(x => x !== uid); await env.DB.put('users', JSON.stringify(us)); return J({ ok: true }) }
    return J({ error: 'unknown' }, 404);
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(tick(env, ev.scheduledTime)) }
};
