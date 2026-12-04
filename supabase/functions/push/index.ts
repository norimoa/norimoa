// @ts-nocheck
// 놀이모아 푸시 알림 발송 (Supabase Edge Function · 이름: push)
// - {op:'key'}  : 푸시 구독에 쓰는 공개 키를 돌려줘요 (없으면 처음 한 번 만들어 저장)
// - {op:'test'} : 로그인한 본인 기기로 확인용 알림을 보내요
// - {op:'send'} : 데이터베이스(좋아요·댓글·팔로우 트리거)만 부를 수 있어요 — x-push-secret 확인
const SB_URL = Deno.env.get('SUPABASE_URL') || '';
// 서버 전용 키: 예전 방식(service_role)과 새 방식(secret key) 어느 쪽 프로젝트에서도 동작하도록
function serverKey() {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  const one = Deno.env.get('SUPABASE_SECRET_KEY');
  if (one) return one;
  try {
    const many = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    return many.default || Object.values(many)[0] || '';
  } catch (_) { return ''; }
}
const SB_KEY = serverKey();
const SUBJECT = 'https://norimoa.com';
const PUSH_HOSTS = ['fcm.googleapis.com', '.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-push-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const enc = new TextEncoder();

function b64u(buf) {
  const a = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
function db(path, init = {}) {
  return fetch(SB_URL + '/rest/v1/' + path, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
}

// 설정 한 줄(비밀값·VAPID 키). 키가 아직 없으면 만들어서 저장해요.
async function getConfig() {
  const read = async () => {
    const r = await db('push_config?id=eq.1&select=secret,vapid_public,vapid_private');
    if (!r.ok) throw new Error('config ' + r.status);
    return (await r.json())[0] || null;
  };
  let c = await read();
  if (!c) throw new Error('push_config row missing');
  if (!c.vapid_public || !c.vapid_private) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
    const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
    // 동시에 두 번 만들어지지 않게 "아직 비어 있을 때만" 저장
    await db('push_config?id=eq.1&vapid_public=is.null', { method: 'PATCH', body: JSON.stringify({ vapid_public: pub, vapid_private: priv }) });
    c = await read();
  }
  return c;
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

// 웹 푸시 본문 암호화 (RFC 8291 · aes128gcm)
async function encryptPayload(text, p256dh, auth) {
  const uaPub = unb64u(p256dh);
  const authSecret = unb64u(auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(text), new Uint8Array([2]))));
  const head = new Uint8Array(21);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  return concat(head, asPub, body);
}

// 발송 서버 인증 (VAPID · RFC 8292)
async function vapidHeader(endpoint, cfg) {
  const key = await crypto.subtle.importKey('jwk', cfg.vapid_private, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + claims)));
  return 'vapid t=' + head + '.' + claims + '.' + b64u(sig) + ', k=' + cfg.vapid_public;
}

function allowedEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:') return false;
    return PUSH_HOSTS.some((h) => (h[0] === '.' ? u.hostname.endsWith(h) : u.hostname === h));
  } catch (_) { return false; }
}

async function sendToUser(userId, msg, cfg) {
  const r = await db('push_subscriptions?user_id=eq.' + encodeURIComponent(userId) + '&select=endpoint,p256dh,auth');
  if (!r.ok) throw new Error('subs ' + r.status);
  const subs = await r.json();
  const payload = JSON.stringify({
    title: String(msg.title || '놀이모아').slice(0, 80),
    body: String(msg.body || '').slice(0, 300),
    url: String(msg.url || '/').slice(0, 300),
    tag: String(msg.tag || '').slice(0, 120),
  });
  let sent = 0, removed = 0;
  for (const s of subs) {
    let gone = !allowedEndpoint(s.endpoint);
    if (!gone) {
      try {
        const res = await fetch(s.endpoint, {
          method: 'POST',
          headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal', Authorization: await vapidHeader(s.endpoint, cfg) },
          body: await encryptPayload(payload, s.p256dh, s.auth),
        });
        if (res.status >= 200 && res.status < 300) sent++;
        else if (res.status === 404 || res.status === 410) gone = true;   // 구독이 끝난 기기
        else console.log('push failed', res.status, new URL(s.endpoint).hostname, (await res.text()).slice(0, 200));
      } catch (e) { console.log('push error', String(e)); }
    }
    if (gone) { removed++; await db('push_subscriptions?endpoint=eq.' + encodeURIComponent(s.endpoint), { method: 'DELETE' }); }
  }
  return { devices: subs.length, sent, removed };
}

async function userFromToken(req) {
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok) return null;
  const r = await fetch(SB_URL + '/auth/v1/user', { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + tok } });
  if (!r.ok) return null;
  const u = await r.json();
  return (u && u.id) || null;
}

async function handle(req) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let b = {};
  try { b = await req.json(); } catch (_) { /* 빈 본문 */ }
  try {
    const cfg = await getConfig();
    if (b.op === 'key') return json({ publicKey: cfg.vapid_public });
    if (b.op === 'test') {
      const uid = await userFromToken(req);
      if (!uid) return json({ error: 'login' }, 401);
      return json(await sendToUser(uid, { title: '놀이모아', body: '알림이 켜졌어요. 좋아요·댓글·팔로우가 생기면 알려 드릴게요.', url: '/', tag: 'push-test' }, cfg));
    }
    if (b.op === 'send') {
      if (!cfg.secret || req.headers.get('x-push-secret') !== cfg.secret) return json({ error: 'forbidden' }, 403);
      if (!b.user_id) return json({ error: 'user_id' }, 400);
      return json(await sendToUser(b.user_id, b, cfg));
    }
    return json({ error: 'op' }, 400);
  } catch (e) {
    console.log('push function error', String(e));
    return json({ error: 'server' }, 500);
  }
}

Deno.serve(handle);
