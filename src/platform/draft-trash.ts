import type * as Fs from 'node:fs/promises';
import type * as Path from 'node:path';
import { createNote, isSavedToSiYuan, noteLabel, noteSummary } from '../core/identity';
import { SerialQueue } from '../core/serial';
import type { Draft, NoteRecord } from '../types';
import { writeAtomicJson } from './atomic-json';
import { validDraft, type LocalDraftStore } from './drafts';
import type { SharedNoteStore } from './shared-notes';

export const trashRetentionMs = 7 * 24 * 60 * 60 * 1000;
export interface TrashItem { sourceId: string; id: string; title: string; summary: string; expiresAt: number }

interface TrashRecord { expiresAt: number; notes: NoteRecord[] }
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const content = ({ text, title, caption, calloutType }: NoteRecord) => ({ text, title, caption, calloutType });
const canRecycle = (note: NoteRecord) => (!isSavedToSiYuan(note) || note.revision > note.savedRevision)
  && !!(note.text.trim() || note.title?.trim() || note.caption?.trim());

export class DraftTrash {
  private queue = new SerialQueue();
  constructor(private fs: typeof Fs, private path: typeof Path, readonly directory: string, private device: string,
    private drafts: LocalDraftStore, private shared: SharedNoteStore) {}

  private file(id: string): string {
    if (!uuid.test(id)) throw new Error('无效草稿 ID');
    return this.path.join(this.directory, `${id}.json`);
  }

  private async read(sourceId: string): Promise<TrashRecord | undefined> {
    try {
      const value = JSON.parse(await this.fs.readFile(this.file(sourceId), 'utf8')) as TrashRecord;
      if (!value || !Number.isSafeInteger(value.expiresAt) || !Array.isArray(value.notes)
        || !value.notes.every(note => validDraft({ note }) && note.id !== sourceId && !note.docId && note.siyuanSaved === false)) {
        throw new Error('回收站草稿损坏，原文件已保留');
      }
      return value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  }

  private async remove(sourceId: string): Promise<void> {
    await this.fs.unlink(this.file(sourceId)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }

  async keep(draft: Draft, now = Date.now()): Promise<void> {
    const sourceId = draft.note.id;
    const copies = [draft.note, ...(draft.variants ?? []).filter(version => version.device === this.device).map(version => version.note)]
      .filter(canRecycle).map(content);
    if (!copies.length) return;
    await this.queue.run(sourceId, async () => {
      const previous = await this.read(sourceId);
      const notes = previous && previous.expiresAt > now ? previous.notes : [];
      for (const copy of copies) {
        if (notes.some(note => JSON.stringify(content(note)) === JSON.stringify(copy))) continue;
        notes.push({ ...createNote(now), ...copy, revision: 1 });
      }
      await this.fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeAtomicJson(this.fs, this.file(sourceId), { expiresAt: now + trashRetentionMs, notes });
    });
  }

  private async entries(now: number): Promise<Array<{ sourceId: string; record: TrashRecord }>> {
    let files: string[];
    try { files = await this.fs.readdir(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const result: Array<{ sourceId: string; record: TrashRecord }> = [];
    for (const file of files) {
      const sourceId = file.slice(0, -5);
      if (!file.endsWith('.json') || !uuid.test(sourceId)) continue;
      await this.queue.run(sourceId, async () => {
        const record = await this.read(sourceId).catch(() => undefined);
        if (!record) return;
        if (record.expiresAt <= now) await this.remove(sourceId);
        else result.push({ sourceId, record });
      });
    }
    return result;
  }

  async prune(now = Date.now()): Promise<void> { await this.entries(now); }

  private async removed(sourceId: string): Promise<boolean> {
    return await this.shared.isDeleted(sourceId) && !await this.drafts.read(sourceId);
  }

  async list(now = Date.now()): Promise<TrashItem[]> {
    const items: TrashItem[] = [];
    for (const { sourceId, record } of await this.entries(now)) {
      // Failed or incomplete deletions still have a recoverable draft under the original ID.
      if (!await this.removed(sourceId).catch(() => false)) continue;
      for (const note of record.notes) items.push({ sourceId, id: note.id, title: noteLabel(note),
        summary: noteSummary(note.text, 120, ''), expiresAt: record.expiresAt });
    }
    return items.sort((a, b) => b.expiresAt - a.expiresAt || a.id.localeCompare(b.id));
  }

  async restore(sourceId: string, id: string, now = Date.now()): Promise<void> {
    await this.queue.run(sourceId, async () => {
      const record = await this.read(sourceId);
      const note = record?.notes.find(value => value.id === id);
      if (!record || !note || record.expiresAt <= now || !await this.removed(sourceId)) throw new Error('回收站草稿已不可用，请刷新后重试');
      // Reuse the same ID after an interrupted restore without overwriting a later edit or reviving a deleted copy.
      if (!await this.drafts.read(id) && !await this.drafts.readBackup(id) && !await this.shared.isDeleted(id)) {
        await this.drafts.write({ note: { ...note, createdAt: now, updatedAt: now } });
      }
      const remaining = record.notes.filter(value => value.id !== id);
      if (remaining.length) await writeAtomicJson(this.fs, this.file(sourceId), { ...record, notes: remaining });
      else await this.remove(sourceId);
    });
  }
}
