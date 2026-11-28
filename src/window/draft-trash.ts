import type { TrashItem } from '../platform/draft-trash';
import { t } from '../core/i18n';

export class DraftTrashPanel {
  private list = document.createElement('div');
  private status = document.createElement('p');
  private refresh = document.createElement('button');
  private items: TrashItem[] = [];
  private generation = 0;
  private visible = false;
  private busy = false;
  private connected = true;

  constructor(parent: HTMLElement, private actions: { list(): Promise<TrashItem[]>; restore(sourceId: string, id: string): Promise<void> }, private tr = t) {
    const root = document.createElement('div'); root.className = 'cleanup-panel';
    const help = document.createElement('p'); help.className = 'cleanup-help';
    help.textContent = tr('删除的本机草稿保留 7 天。恢复会在速记列表创建一张新便签。');
    this.list.className = 'cleanup-list'; this.list.setAttribute('aria-label', tr('本机草稿回收站'));
    this.status.className = 'cleanup-status'; this.status.setAttribute('role', 'status');
    this.refresh.textContent = tr('刷新'); this.refresh.onclick = () => this.load();
    const controls = document.createElement('div'); controls.className = 'cleanup-controls'; controls.append(this.refresh);
    root.append(help, this.list, this.status, controls); parent.append(root);
  }

  setConnected(connected: boolean): void { if (this.connected !== connected) { this.connected = connected; this.render(); } }
  open(): void { this.visible = true; this.load(); }
  close(): void {
    this.visible = false; this.generation++; this.busy = false; this.items = [];
    this.list.replaceChildren(); this.status.textContent = '';
  }

  private render(): void {
    this.refresh.disabled = this.busy || !this.connected;
    this.list.replaceChildren();
    for (const item of this.items) {
      const row = document.createElement('div'); row.className = 'cleanup-row draft-trash-row';
      const details = document.createElement('span'), title = document.createElement('strong'); title.textContent = item.title;
      details.append(title);
      if (item.summary && item.summary !== item.title) {
        const summary = document.createElement('small'); summary.textContent = item.summary; details.append(summary);
      }
      const expiry = document.createElement('small'); expiry.textContent = `${this.tr('保留至')} ${new Date(item.expiresAt).toLocaleString()}`;
      details.append(expiry);
      const restore = document.createElement('button'); restore.textContent = this.tr('恢复为新便签');
      restore.setAttribute('aria-label', `${this.tr('恢复为新便签')} ${item.title}`);
      restore.disabled = this.busy || !this.connected;
      restore.onclick = () => { void this.run(async () => {
        await this.actions.restore(item.sourceId, item.id);
        return { items: this.items.filter(value => value.id !== item.id), status: '已恢复为新便签，可在速记列表打开。' };
      }); };
      row.append(details, restore); this.list.append(row);
    }
  }

  private load(): void {
    void this.run(async () => {
      const items = await this.actions.list();
      return { items, status: items.length ? '' : '回收站暂无草稿' };
    });
  }

  private async run(action: () => Promise<{ items: TrashItem[]; status: string }>): Promise<void> {
    if (!this.visible || !this.connected || this.busy) return;
    const generation = this.generation;
    this.busy = true; this.status.textContent = this.tr('处理中…'); this.render();
    try {
      const result = await action();
      if (generation !== this.generation) return;
      this.items = result.items; this.status.textContent = this.tr(result.status);
    } catch (error) {
      if (generation === this.generation) this.status.textContent = error instanceof Error ? this.tr(error.message) : String(error);
    } finally {
      if (generation === this.generation) { this.busy = false; this.render(); }
    }
  }
}
