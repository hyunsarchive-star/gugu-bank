// GET /api/backup  → 교사(admin)만: KV(BANK)에 저장된 현재 전체 데이터를 JSON 파일로 내려 줘요.
//  · 학생 토큰이면 403, 로그인 안 했으면 401, 저장된 데이터가 없으면 404
//  · 아무것도 바꾸지 않아요 (읽기만 해요). 데이터 구조는 KV에 있는 그대로 담고,
//    비밀번호는 원문이 없고 저장된 해시값이 그대로 들어 있어요 (복원용).
import { json, readAuth, loadDoc } from '../_lib/util.js';

import { listBackups, makeBackup, autoDaily, BK_PREFIX } from '../_lib/util.js';

// POST /api/backup            → 현재 데이터를 서버(KV)에 수동 백업으로 저장해요 (파일 다운로드 아님). 최근 10개만 보관해요.
// POST /api/backup {mark:'file'} → "파일로 백업 받은 시각"만 기록해요.
export async function onRequestPost({ request, env }) {
  const au = await readAuth(request, env);
  if (!au) return json({ ok: false, error: '로그인이 필요해요' }, 401);
  if (au.role !== 'admin') return json({ ok: false, error: '교사만 백업할 수 있어요' }, 403);
  if (!env.BANK) return json({ ok: false, error: 'KV 바인딩(BANK)이 연결되지 않았어요' }, 500);
  let b = {};
  try { b = await request.json(); } catch (e) {}
  if (b && b.mark === 'file') {
    const at = new Date().toISOString();
    await env.BANK.put('bk-file-at', at);
    return json({ ok: true, fileAt: at });
  }
  const doc = await loadDoc(env);
  if (!doc.state) return json({ ok: false, error: '백업할 데이터가 아직 없어요' }, 404);
  const m = await makeBackup(env, doc, 'manual');
  if (!m) return json({ ok: false, error: '서버에 백업을 저장하지 못했어요. 데이터는 그대로예요.' }, 500);
  return json({ ok: true, ...m });
}

// DELETE /api/backup?id=bk:...  → 서버 백업 하나를 지워요 (현재 데이터는 그대로)
export async function onRequestDelete({ request, env }) {
  const au = await readAuth(request, env);
  if (!au) return json({ ok: false, error: '로그인이 필요해요' }, 401);
  if (au.role !== 'admin') return json({ ok: false, error: '교사만 지울 수 있어요' }, 403);
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!id.startsWith(BK_PREFIX)) return json({ ok: false, error: '지울 백업을 찾을 수 없어요' }, 400);
  await env.BANK.delete(id);
  return json({ ok: true });
}

export async function onRequestGet({ request, env }) {
  const au = await readAuth(request, env);
  if (!au) return json({ error: '로그인이 필요해요' }, 401);
  if (au.role !== 'admin') return json({ error: '교사만 백업할 수 있어요' }, 403);
  if (!env.BANK) return json({ error: 'KV 바인딩(BANK)이 연결되지 않았어요' }, 500);
  const q = new URL(request.url).searchParams;
  // GET /api/backup?list=1 → 서버 백업 목록(최신순)과 마지막 파일 백업 시각. 오늘 자동 백업이 없으면 먼저 하나 만들어요.
  if (q.get('list') || q.get('info')) {
    await autoDaily(env);
    const items = await listBackups(env);
    const fileAt = await env.BANK.get('bk-file-at');
    return json({ exists: items.length > 0, ...(items[0] || {}), items, fileAt: fileAt || null });
  }
  const doc = await loadDoc(env);
  if (!doc.state) return json({ error: '백업할 데이터가 아직 없어요' }, 404);

  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString(); // 한국 시간
  const stamp = kst.slice(0, 10) + '-' + kst.slice(11, 13) + kst.slice(14, 16); // YYYY-MM-DD-HHmm
  const body = JSON.stringify({ app: 'gugu-bank', backupAt: now.toISOString(), backupAtKST: kst.slice(0, 19) + '+09:00', rev: doc.rev, state: doc.state }, null, 1);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="gugu-bank-backup-${stamp}.json"`,
      'Cache-Control': 'no-store',
    },
  });
}
