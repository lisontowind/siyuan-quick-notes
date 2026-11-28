import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { createNote } from '../src/core/identity';
import { DraftTrash, trashRetentionMs } from '../src/platform/draft-trash';
import { LocalDraftStore } from '../src/platform/drafts';
import { SharedNoteStore } from '../src/platform/shared-notes';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true }); });

async function setup() {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'sqn-trash-')); directories.push(directory);
  const device = crypto.randomUUID(), drafts = new LocalDraftStore(fs, path, path.join(directory, 'drafts'));
  const shared = new SharedNoteStore(fs, path, path.join(directory, 'shared'), device);
  const storage = { ...fs }, trashPath = path.join(directory, 'trash');
  const trash = new DraftTrash(storage, path, trashPath, device, drafts, shared);
  const note = { ...createNote(), text: 'draft title\n\nfull local body', caption: 'Local caption', calloutType: 'TIP' as const, revision: 2, savedRevision: 1,
    docId: '20261010000000-doc0001', siyuanSaved: true, baseline: 'old source', target: { notebook: '20261010000000-book001', path: '/Old' } };
  return { device, drafts, shared, storage, trashPath, trash, note };
}

describe('local draft trash', () => {
  it('waits for completed deletion, then restores the full draft under a new identity after restart', async () => {
    const { device, drafts, shared, storage, trashPath, trash, note } = await setup();
    await drafts.write({ note }); await trash.keep({ note });
    expect(await trash.list()).toEqual([]);
    await shared.remove(note.id);
    expect(await trash.list()).toEqual([]);
    await drafts.remove(note.id);
    const restarted = new DraftTrash(storage, path, trashPath, device, drafts, shared);
    const [item] = await restarted.list();
    expect(item).toMatchObject({ sourceId: note.id, title: note.caption, summary: 'draft title' });
    await restarted.restore(item.sourceId, item.id);
    const restored = (await drafts.read(item.id))!.note;
    expect(restored).toMatchObject({ text: note.text, caption: note.caption, calloutType: note.calloutType, siyuanSaved: false, savedRevision: 0 });
    expect(restored.id).not.toBe(note.id); expect(restored.blockId).not.toBe(note.blockId);
    expect(restored.docId).toBeUndefined(); expect(restored.target).toBeUndefined(); expect(restored.baseline).toBeUndefined();
    expect(await shared.isDeleted(note.id)).toBe(true); expect(await shared.isDeleted(item.id)).toBe(false);
    expect(await restarted.list()).toEqual([]);
  });

  it('expires precisely after seven days and removes expired files without touching deletion markers', async () => {
    const { drafts, shared, trashPath, trash, note } = await setup(), now = Date.now();
    await trash.keep({ note }, now); await shared.remove(note.id);
    const [item] = await trash.list(now + trashRetentionMs - 1);
    expect(item.expiresAt).toBe(now + trashRetentionMs);
    await expect(trash.restore(note.id, item.id, item.expiresAt)).rejects.toThrow('已不可用');
    await trash.prune(item.expiresAt);
    expect(await fs.readdir(trashPath)).toEqual([]); expect(await drafts.list()).toEqual([]);
    expect(await shared.isDeleted(note.id)).toBe(true);
  });

  it('retains the source on a failed restore write and retries without overwriting edits after an interrupted removal', async () => {
    const { drafts, shared, storage, trash, note } = await setup();
    await trash.keep({ note }); await shared.remove(note.id);
    const [item] = await trash.list();
    const write = vi.spyOn(drafts, 'write').mockRejectedValueOnce(new Error('disk full'));
    await expect(trash.restore(note.id, item.id)).rejects.toThrow('disk full');
    expect(await trash.list()).toEqual([item]);
    vi.spyOn(storage, 'unlink').mockRejectedValueOnce(new Error('interrupted'));
    await expect(trash.restore(note.id, item.id)).rejects.toThrow('interrupted');
    const restored = (await drafts.read(item.id))!.note;
    await drafts.write({ note: { ...restored, text: 'edited after restore', revision: 2 } });
    write.mockClear();
    await trash.restore(note.id, item.id);
    expect(write).not.toHaveBeenCalled(); expect((await drafts.list()).map(value => value.note.text)).toEqual(['edited after restore']);
    expect(await trash.list()).toEqual([]);
  });

  it('does not recycle confirmed copies or empty new notes', async () => {
    const { shared, trash, note } = await setup();
    for (const value of [{ ...note, savedRevision: note.revision }, createNote()]) {
      await trash.keep({ note: value }); await shared.remove(value.id);
    }
    expect(await trash.list()).toEqual([]);
  });
});
