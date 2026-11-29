import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Only bytes read from owner-scoped storage enter the probe. Never trust client duration. */
export async function probeOwnedMedia(bytes: Uint8Array, kind: string): Promise<number | undefined> {
    if (!['audio', 'video'].includes(kind)) return;
    const directory = await mkdtemp(join(tmpdir(), 'jovita-source-probe-'));
    try {
        const path = join(directory, 'source');
        await writeFile(path, bytes, { mode: 0o600 });
        const { stdout } = await promisify(execFile)(process.env.JOVITA_FFPROBE_PATH || 'ffprobe', [
            '-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries', 'format=duration:stream=codec_type,duration', '-of', 'json', path,
        ], { timeout: 15000, maxBuffer: 128 * 1024 });
        const data = JSON.parse(stdout);
        if (!data.streams?.some((stream: any) => stream.codec_type === kind)) return;
        const seconds = Number(data.format?.duration ?? data.streams.find((stream: any) => stream.codec_type === kind)?.duration);
        if (Number.isFinite(seconds) && seconds > 0 && seconds <= 1800) return Math.round(seconds * 1000);
    } catch { /* Paid editing remains blocked when the original cannot be verified. */ }
    finally { await rm(directory, { recursive: true, force: true }); }
}
