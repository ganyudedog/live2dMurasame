import type { ChatRequest } from '@app/shared/state-bus/sharedStateTypes';
import { actionBound, computed, makeObservable, observable } from 'mobx';
import type { StateBusService } from '@app/shared/state-bus/StateBusService';

export class FloatingComposerService {
  enabled = true;
  hovered = false;
  focused = false;
  dismissed = false;
  /** 系统选图对话框打开期间窗口会失焦，输入栏不能因此收起。 */
  picking = false;
  private readonly stateBus: StateBusService;
  constructor(stateBus: StateBusService) {
    this.stateBus = stateBus;
    makeObservable(this, { enabled: observable, hovered: observable, focused: observable, dismissed: observable,
      picking: observable, visible: computed, configure: actionBound, setHovered: actionBound, setFocused: actionBound,
      setPicking: actionBound, dismiss: actionBound, submit: actionBound });
  }
  get visible() { return this.enabled && !this.dismissed && (this.hovered || this.focused || this.picking); }
  setPicking(picking: boolean) { this.picking = picking; }
  get draft() { return this.stateBus.composerDraft; }
  configure(enabled: boolean) { this.enabled = enabled; this.dismissed = false; if (!enabled) this.focused = false; }
  setHovered(hovered: boolean) { this.hovered = hovered; if (!hovered && !this.focused) this.dismissed = false; }
  setFocused(focused: boolean) { this.focused = focused; }
  setDraft(text: string) { this.stateBus.publishComposerDraft(text); }
  dismiss() { this.focused = false; this.picking = false; this.dismissed = true; }
  submit(images?: readonly string[], files?: ChatRequest['files']) {
    const text = this.draft.trim() || (images?.length ? `[附有 ${images.length} 张图片]` : '');
    if (!text && !files?.length) return;
    this.stateBus.publishChatRequest({ id: `text_${crypto.randomUUID()}`, text, ...(files?.length ? { files } : {}), ...(images?.length ? { images } : {}), source: 'text', status: 'pending', createdAt: Date.now() });
    this.setDraft(''); this.dismiss();
  }
}
