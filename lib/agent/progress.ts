// Progres build yang tahan pindah instance (Vercel) & pindah sesi di browser.
// Disimpan di tabel storage_files (pola sama dengan system_ai_config), tanpa migrasi tabel baru:
//   build_progress_<sessionId>  → { status, events, offset, heartbeat, startedAt }
//   build_stop_<sessionId>      → tanda "hentikan" dari tombol Stop (bisa ditulis instance mana pun)
import { supabaseAdmin } from '../supabase/admin';

export interface StoredProgress {
  status: 'building' | 'done' | 'error';
  /** Event yang disimpan (yang paling lama bisa dibuang; lihat offset). */
  events: { type: string; data: any }[];
  /** Jumlah event awal yang sudah dibuang (indeks absolut event[0] = offset). */
  offset: number;
  heartbeat: number;
  startedAt: number;
}

const progressId = (sessionId: string) => `build_progress_${sessionId}`;
const stopId = (sessionId: string) => `build_stop_${sessionId}`;

/** Build dianggap masih hidup kalau heartbeat-nya diperbarui dalam rentang ini. */
export const HEARTBEAT_STALE_MS = 45_000;
const MAX_EVENTS = 500;
const MAX_STRING = 1500;

/** Potong string panjang (isi berkas di tool call) supaya baris progres tetap kecil. */
function compact(value: any, depth = 0): any {
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}\n…(dipotong)` : value;
  if (Array.isArray(value)) return depth > 6 ? [] : value.slice(0, 200).map((v) => compact(v, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 6) return {};
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = compact(v, depth + 1);
    return out;
  }
  return value;
}

async function writeRow(id: string, userId: string, payload: unknown) {
  const text = JSON.stringify(payload);
  await supabaseAdmin.from('storage_files').upsert(
    {
      id,
      user_id: userId,
      name: `${id}.json`,
      size_bytes: Buffer.byteLength(text),
      mime_type: 'application/json',
      url: text,
      created_at: new Date().toISOString()
    },
    { onConflict: 'id' }
  );
}

export async function readProgress(sessionId: string): Promise<StoredProgress | null> {
  const { data } = await supabaseAdmin.from('storage_files').select('url').eq('id', progressId(sessionId)).maybeSingle();
  if (!data?.url) return null;
  try {
    return JSON.parse(data.url) as StoredProgress;
  } catch {
    return null;
  }
}

export const isAlive = (p: StoredProgress | null) => !!p && p.status === 'building' && Date.now() - p.heartbeat < HEARTBEAT_STALE_MS;

/** Tandai sesi untuk dihentikan; instance yang menjalankan build mengeceknya berkala. */
export async function requestStop(sessionId: string, userId: string) {
  await writeRow(stopId(sessionId), userId, { at: Date.now() });
}

async function consumeStop(sessionId: string, since: number): Promise<boolean> {
  const { data } = await supabaseAdmin.from('storage_files').select('url').eq('id', stopId(sessionId)).maybeSingle();
  if (!data?.url) return false;
  let at = 0;
  try {
    at = JSON.parse(data.url).at || 0;
  } catch {}
  if (at < since) return false; // sisa tombol Stop dari build sebelumnya
  await supabaseAdmin.from('storage_files').delete().eq('id', stopId(sessionId));
  return true;
}

/**
 * Perekam progres untuk satu build: event ditampung lalu ditulis ke DB paling sering ~1x/detik,
 * heartbeat diperbarui tiap 8 detik, dan tanda Stop dicek tiap 4 detik.
 */
export class ProgressRecorder {
  private state: StoredProgress;
  private dirty = false;
  private flushing: Promise<void> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private stopTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private sessionId: string, private userId: string, onStop?: () => void) {
    const now = Date.now();
    this.state = { status: 'building', events: [], offset: 0, heartbeat: now, startedAt: now };
    this.dirty = true;
    void this.flush();
    this.heartbeatTimer = setInterval(() => {
      this.state.heartbeat = Date.now();
      this.dirty = true;
      void this.flush();
    }, 8000);
    if (onStop) {
      this.stopTimer = setInterval(() => {
        consumeStop(sessionId, now)
          .then((stop) => stop && onStop())
          .catch(() => {});
      }, 4000);
    }
  }

  push(type: string, data: any) {
    this.state.events.push({ type, data: compact(data) });
    if (this.state.events.length > MAX_EVENTS) {
      const drop = this.state.events.length - MAX_EVENTS;
      this.state.events.splice(0, drop);
      this.state.offset += drop;
    }
    this.dirty = true;
    if (!this.flushTimer) this.flushTimer = setTimeout(() => void this.flush(), 1000);
  }

  private async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushing) await this.flushing.catch(() => {});
    if (!this.dirty) return;
    this.dirty = false;
    this.state.heartbeat = Date.now();
    this.flushing = writeRow(progressId(this.sessionId), this.userId, this.state).catch((err) => {
      console.error('[progress] gagal menyimpan progres build:', err);
      this.dirty = true;
    });
    await this.flushing;
    this.flushing = null;
  }

  /** Akhiri: simpan status akhir (event terakhir sudah di-push oleh pemanggil). */
  async finish(status: 'done' | 'error') {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.stopTimer) clearInterval(this.stopTimer);
    this.state.status = status;
    this.dirty = true;
    await this.flush();
  }
}
