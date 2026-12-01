// Daftar member dengan Kredit AI (token) tanpa batas. Kredit App (slot) TETAP dibatasi seperti biasa.
// Disimpan di storage_files (pola sama dengan system_ai_config), jadi tidak perlu migrasi tabel.
import { supabaseAdmin } from '../supabase/admin';

const ROW_ID = 'unlimited_ai_users';
const CACHE_MS = 15_000;

let cache: { ids: Set<string>; at: number } | null = null;

export async function getUnlimitedAiIds(): Promise<Set<string>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.ids;
  let ids = new Set<string>();
  try {
    const { data } = await supabaseAdmin.from('storage_files').select('url').eq('id', ROW_ID).maybeSingle();
    if (data?.url) {
      const parsed = JSON.parse(data.url);
      if (Array.isArray(parsed?.userIds)) ids = new Set(parsed.userIds.map(String));
    }
  } catch (err) {
    console.error('[unlimited] gagal membaca daftar unlimited:', err);
    if (cache) return cache.ids; // pakai data terakhir bila DB sedang gangguan
  }
  cache = { ids, at: Date.now() };
  return ids;
}

export async function isUnlimitedAi(userId: string): Promise<boolean> {
  return (await getUnlimitedAiIds()).has(userId);
}

export async function setUnlimitedAi(userId: string | string[], on: boolean, adminUserId: string): Promise<Set<string>> {
  cache = null;
  const ids = new Set(await getUnlimitedAiIds());
  for (const id of Array.isArray(userId) ? userId : [userId]) {
    if (on) ids.add(id);
    else ids.delete(id);
  }
  const payload = JSON.stringify({ userIds: [...ids], updatedAt: new Date().toISOString() });
  const { error } = await supabaseAdmin.from('storage_files').upsert(
    {
      id: ROW_ID,
      user_id: adminUserId,
      name: 'unlimited_ai_users.json',
      size_bytes: Buffer.byteLength(payload),
      mime_type: 'application/json',
      url: payload,
      created_at: new Date().toISOString()
    },
    { onConflict: 'id' }
  );
  if (error) throw new Error(`Gagal menyimpan daftar unlimited: ${error.message}`);
  cache = { ids, at: Date.now() };
  return ids;
}
