// 공용 도우미: 로그인 토큰 만들기/검사, 비밀번호 해시, KV 읽기/쓰기
// (이 파일은 주소(라우트)가 아니라 다른 파일이 가져다 쓰는 부품이에요)

const enc = new TextEncoder();

export const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

// 비밀 값: 환경변수 SESSION_SECRET 이 없으면 ADMIN_PASSWORD 를 대신 씁니다.
export const secretOf = (env) => env.SESSION_SECRET || env.ADMIN_PASSWORD || '';

const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// 토큰 = 내용.서명   (role: 'student' | 'admin')
export async function makeToken(env, role, id) {
  const payload = b64u(enc.encode(JSON.stringify({ r: role, id: id || '', exp: Date.now() + 1000 * 60 * 60 * 24 })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secretOf(env)), enc.encode(payload));
  return payload + '.' + b64u(sig);
}

export async function readAuth(request, env) {
  const h = request.headers.get('Authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const [payload, sig] = t.split('.');
  if (!payload || !sig || !secretOf(env)) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secretOf(env)), fromB64u(sig), enc.encode(payload));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(fromB64u(payload)));
    if (!p.exp || p.exp < Date.now()) return null;
    return { role: p.r, id: p.id };
  } catch (e) {
    return null;
  }
}

export async function hashPin(env, id, pin) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(`${id}:${pin}:${secretOf(env)}`));
  return 'h:' + [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// 길이가 같고 내용이 같은지 (시간차 공격을 줄이는 비교)
export function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0;
}

// KV 에는 { rev, state } 한 덩어리로 저장해요.
export async function loadDoc(env) {
  const d = await env.BANK.get('state', 'json');
  return d || { rev: 0, state: null };
}
export async function saveDoc(env, doc) {
  // 버전 번호를 KV 메타데이터에도 함께 적어 둬요 (쓰기는 그대로 1번) → 새로고침 확인 때 큰 데이터를 풀지 않고 번호만 읽을 수 있어요
  await env.BANK.put('state', JSON.stringify(doc), { metadata: { rev: doc.rev } });
}
// 버전 번호만 가볍게 읽어요. 메타데이터가 없는 예전 데이터면 null (그땐 전체를 읽어요).
export async function loadRev(env) {
  const { value, metadata } = await env.BANK.getWithMetadata('state', 'stream');
  if (value && value.cancel) {
    try { await value.cancel(); } catch (e) { /* 본문은 읽지 않아요 */ }
  }
  return metadata && typeof metadata.rev === 'number' ? metadata.rev : null;
}

// 브라우저로 보내기 전에 비밀번호(해시)를 가립니다: 설정됨 → '*', 미설정 → ''
export function publicState(state) {
  if (!state) return null;
  const c = JSON.parse(JSON.stringify(state));
  delete c.tpin;
  (c.students || []).forEach((s) => {
    s.pin = s.pin ? '*' : '';
  });
  return c;
}

// ───── 서버 백업 (KV 안에 최근 10개까지 보관) ─────
export const BK_PREFIX = 'bk:';
export const BK_KEEP = 10;
export const kstOf = (d) => new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 19) + '+09:00';

// 저장된 서버 백업 목록 (최신이 먼저). 목록용 정보는 KV 메타데이터에 들어 있어서 본문을 읽지 않아요.
export async function listBackups(env) {
  const out = [];
  let cursor;
  do {
    const r = await env.BANK.list({ prefix: BK_PREFIX, cursor });
    for (const k of r.keys) out.push({ id: k.name, ...(k.metadata || {}) });
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return out.sort((a, b) => (a.id < b.id ? 1 : -1));
}

// 현재 데이터를 서버 백업으로 저장하고, 다시 읽어서 확인해요. 실패하면 null. 성공하면 오래된 것부터 지워 10개만 남겨요.
export async function makeBackup(env, doc, kind) {
  if (!doc || !doc.state) return null;
  const now = new Date();
  const id = BK_PREFIX + now.toISOString();
  const body = JSON.stringify({ app: 'gugu-bank', kind: 'server-backup', backupAt: now.toISOString(), backupAtKST: kstOf(now), rev: doc.rev, state: doc.state });
  const meta = { backupAt: now.toISOString(), backupAtKST: kstOf(now), kind, rev: doc.rev, size: body.length, students: (doc.state.students || []).length, tx: (doc.state.tx || []).length };
  try {
    await env.BANK.put(id, body, { metadata: meta });
    if ((await env.BANK.get(id)) !== body) return null;
  } catch (e) {
    return null;
  }
  try {
    const all = await listBackups(env);
    for (const o of all.slice(BK_KEEP)) await env.BANK.delete(o.id);
  } catch (e) { /* 정리는 실패해도 괜찮아요 */ }
  return { id, ...meta };
}

// 오늘(한국 시간) 자동 백업이 아직 없으면 하나 만들어요. 교사가 로그인하거나 복원 화면을 열 때 확인해요.
export async function autoDaily(env) {
  try {
    const day = kstOf(new Date()).slice(0, 10);
    const all = await listBackups(env);
    if (all.some((b) => b.kind === 'auto' && (b.backupAtKST || '').slice(0, 10) === day)) return;
    await makeBackup(env, await loadDoc(env), 'auto');
  } catch (e) { /* 자동 백업이 실패해도 로그인은 그대로 */ }
}
