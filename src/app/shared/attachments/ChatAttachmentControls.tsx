import { useEffect, useRef } from 'react';
import {
  FileCode, FileSpreadsheet, FileText, FileType, ImagePlus, LoaderCircle, Paperclip,
  Presentation, Table2, TriangleExclamationPoint, X, type LucideIcon,
} from 'lucide-react';
import type { ChatAttachments } from './useChatAttachments';

const join = (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' ');

const documentStyles: Record<string, [LucideIcon, string]> = {
  DOCX: [FileText, 'bg-info/12 text-info'],
  XLS: [FileSpreadsheet, 'bg-success/12 text-success'],
  XLSX: [FileSpreadsheet, 'bg-success/12 text-success'],
  CSV: [Table2, 'bg-success/12 text-success'],
  PPT: [Presentation, 'bg-warning/15 text-warning'],
  PPTX: [Presentation, 'bg-warning/15 text-warning'],
  PDF: [FileType, 'bg-danger/10 text-danger'],
  MD: [FileCode, 'bg-accent/12 text-accent'],
  TXT: [FileText, 'bg-muted text-muted-foreground'],
};

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const mb = bytes >= 1024 * 1024;
  return `${Number((bytes / (mb ? 1024 * 1024 : 1024)).toFixed(1))} ${mb ? 'MB' : 'KB'}`;
}

function DocumentCard({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove: () => void }) {
  const extension = file.name.slice(file.name.lastIndexOf('.') + 1).toUpperCase();
  const [Icon, colors] = documentStyles[extension] ?? documentStyles.TXT;
  return <li className="inline-flex h-14 w-52 max-w-full min-w-0 items-center gap-2.5 rounded-lg border border-border bg-card py-2 pr-1.5 pl-2">
    <span className={join('grid size-9 shrink-0 place-items-center rounded-md', colors)}>
      <Icon aria-hidden="true" className="size-5" strokeWidth={1.8} />
    </span>
    <div className="min-w-0 flex-1" title={file.name}>
      <div className="truncate text-[13px] leading-5 font-medium text-foreground">{file.name}</div>
      <div className="flex items-center gap-1.5 text-[11px] leading-4 text-muted-foreground tabular-nums">
        <span>{extension}</span><span aria-hidden="true">·</span>
        <span title={`${file.size.toLocaleString()} 字节`}>{formatFileSize(file.size)}</span>
      </div>
    </div>
    <button type="button" title="移除文件" aria-label={`移除文件 ${file.name}`} disabled={disabled} onClick={onRemove}
      className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors
        hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50">
      <X aria-hidden="true" className="size-3.5" />
    </button>
  </li>;
}
export function AttachmentTray({ attachments, className }: { attachments: ChatAttachments; className?: string }) {
  const { images, reading, error } = attachments;
  if (!attachments.hasAttachments && !reading && !error) return null;
  return <div className={join('space-y-2', className)}>
    {(attachments.hasAttachments || reading) && <ul aria-label="已添加附件" className="flex max-h-48 flex-wrap gap-2 overflow-y-auto -mx-1.5 px-1.5 py-1.5">
      {images.map((item) => <li key={item.id} className="group relative">
        <div className="size-14 overflow-hidden rounded-lg bg-muted ring-1 ring-foreground/10">
          <img src={item.url} alt={item.name || '已添加图片'} title={item.name || undefined}
            className="size-full object-cover" draggable={false} />
        </div>
        <button type="button" aria-label={`移除图片 ${item.name}`.trim()} title="移除" disabled={reading}
          onClick={() => attachments.removeImage(item.id)}
          className="absolute -top-1.5 -right-1.5 grid size-5 cursor-pointer place-items-center rounded-full bg-foreground
            text-background opacity-0 shadow-sm ring-2 ring-card transition-opacity group-hover:opacity-100
            focus-visible:opacity-100 disabled:cursor-not-allowed">
          <X aria-hidden="true" className="size-3" strokeWidth={2.6} />
        </button>
      </li>)}
      {attachments.documents.map((file, index) => <DocumentCard key={index} file={file} disabled={reading}
        onRemove={() => attachments.removeDocument(index)} />)}
      {reading && <li aria-label="正在读取附件" className="grid size-14 place-items-center rounded-lg bg-muted
        text-muted-foreground ring-1 ring-foreground/10">
        <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
      </li>}
    </ul>}

    {error && <div role="alert" className="flex items-center gap-1.5 text-[11px] leading-snug text-danger">
      <TriangleExclamationPoint aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{error}</span>
      <button type="button" aria-label="关闭提示" onClick={attachments.dismissError}
        className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-md hover:bg-danger/10">
        <X aria-hidden="true" className="size-3" />
      </button>
    </div>}
  </div>;
}

/** 图片和文档共用文件选择器，只有图片限制张数。 */
export function AttachFileButton({ attachments, className, documents, onPickingChange }: {
  attachments: ChatAttachments;
  documents?: boolean;
  className?: string;
  onPickingChange?: (picking: boolean) => void;
}) {
  const Icon = documents ? Paperclip : ImagePlus;
  const full = !documents && attachments.images.length >= attachments.maxImages;
  const inputRef = useRef<HTMLInputElement>(null);
  const pickingRef = useRef(onPickingChange);
  useEffect(() => { pickingRef.current = onPickingChange; }, [onPickingChange]);
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return undefined;
    const end = () => pickingRef.current?.(false);
    // 取消选择时 Chromium 触发 cancel；旧行为下只能等窗口重新获得焦点。
    const onFocus = () => setTimeout(end, 300);
    input.addEventListener('cancel', end);
    window.addEventListener('focus', onFocus);
    return () => { input.removeEventListener('cancel', end); window.removeEventListener('focus', onFocus); };
  }, []);
  return <label title={documents ? '添加文档' : full ? `每轮最多 ${attachments.maxImages} 张图片` : '添加图片（也可以粘贴或拖进来）'}
    className={join(`relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px]
      transition-colors focus-within:ring-2 focus-within:ring-primary/35`,
      (documents ? attachments.documents.length : attachments.images.length) ? 'bg-primary/10 text-primary hover:bg-primary/15' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      (full || attachments.reading) && 'cursor-not-allowed opacity-60', className)}>
    <Icon aria-hidden="true" className="size-4" />
    {!documents && attachments.images.length > 0 && <span className="tabular-nums">{attachments.images.length}/{attachments.maxImages}</span>}
    <input ref={inputRef} aria-label={documents ? '添加文档' : '选择本轮图片'} className="sr-only" type="file" multiple accept={documents ? '.txt,.md,.csv,.docx,.ppt,.pptx,.xls,.xlsx,.pdf' : 'image/*'}
      disabled={full || attachments.reading}
      onClick={() => onPickingChange?.(true)}
      onChange={(event) => {
        onPickingChange?.(false);
        const next = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (next.length) void attachments.addFiles(next);
      }} />
  </label>;
}

/** 拖着文件经过输入区时盖上的提示层。 */
export function AttachmentDropOverlay({ active }: { active: boolean }) {
  if (!active) return null;
  return <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[inherit]
    border-2 border-dashed border-primary/60 bg-card/90 text-xs font-medium text-primary">
    <span className="flex items-center gap-1.5"><Paperclip className="size-4" />松开即可添加附件</span>
  </div>;
}
