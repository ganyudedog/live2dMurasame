import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FilePlus, FileUp, Plus, RefreshCw, Search } from 'lucide-react';
import { Button } from '../common/basic/Button';
import { StatusDot } from '../common/basic/Badge';
import { cn } from '../common/basic/cn';
import { KIND_META, type SkillEntry, type SkillKind } from './workflowEditor';

/** 标题旁的「＋」：新建与导入收进一个菜单，只针对当前类型。 */
function CreateMenu({ label, busy, onCreate, onImport }: { label: string; busy: boolean; onCreate: () => void; onImport: () => void }) {
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const open = anchor !== null;
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setAnchor(null);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [open]);
  const toggle = () => {
    if (open) { setAnchor(null); return; }
    const rect = trigger.current?.getBoundingClientRect();
    if (rect) setAnchor({ top: rect.bottom + 6, right: Math.max(8, window.innerWidth - rect.right) });
  };
  const item = 'flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted';
  const pick = (action: () => void) => { setAnchor(null); action(); };
  return <>
    <Button ref={trigger} size="icon" variant={open ? 'soft' : 'ghost'} aria-label={`新建或导入${label}`} title={`新建或导入${label}`}
      aria-haspopup="menu" aria-expanded={open} disabled={busy} onClick={toggle}>
      <Plus />
    </Button>
    {anchor && createPortal(<div ref={menu} role="menu" aria-label={`新建或导入${label}`} style={anchor}
      className="fixed z-50 w-60 rounded-xl bg-card p-1 text-foreground shadow-pop ring-1 ring-foreground/5
        animate-[ui-pop-in_140ms_ease-out]">
      <button type="button" role="menuitem" className={item} onClick={() => pick(onCreate)}>
        <FilePlus aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
        <span className="min-w-0">
          <span className="block text-xs font-medium text-foreground">新建{label}</span>
          <span className="block text-[11px] text-muted-foreground">描述需求，让 Agent 帮你补全</span>
        </span>
      </button>
      <button type="button" role="menuitem" className={item} onClick={() => pick(onImport)}>
        <FileUp aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
        <span className="min-w-0">
          <span className="block text-xs font-medium text-foreground">从文件导入</span>
          <span className="block text-[11px] text-muted-foreground">选择 SKILL.md 或 .md 文件</span>
        </span>
      </button>
    </div>, document.body)}
  </>;
}

/** 某一类 SKILL.md 的列表。 */
export function SkillList({ kind, items, filter, selected, busy, onFilterChange, onSelect, onCreate, onImport, onRefresh }: {
  kind: SkillKind;
  items: readonly SkillEntry[];
  filter: string;
  selected: string | null;
  busy: boolean;
  onFilterChange: (value: string) => void;
  onSelect: (key: string) => void;
  onCreate: () => void;
  onImport: () => void;
  onRefresh: () => void;
}) {
  const meta = KIND_META[kind];
  const query = filter.trim().toLowerCase();
  const visible = items.filter(row => row.key.toLowerCase().includes(query) || row.summary?.toLowerCase().includes(query));
  return <aside className="flex w-56 shrink-0 flex-col overflow-hidden rounded-xl bg-card shadow-card xl:w-64">
    <div className="space-y-2 px-3 pt-3 pb-2">
      <div className="flex items-center gap-1">
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">
          {meta.label}<span className="ml-1.5 text-[11px] font-normal text-muted-foreground tabular-nums">{items.length}</span>
        </h2>
        <Button size="icon" variant="ghost" title="刷新列表并重新检查能力" aria-label="刷新" onClick={onRefresh}><RefreshCw /></Button>
        <CreateMenu label={meta.label} busy={busy} onCreate={onCreate} onImport={onImport} />
      </div>
      <label className="flex h-7 items-center gap-1.5 rounded-lg bg-muted px-2 text-muted-foreground focus-within:ring-2 focus-within:ring-primary/30">
        <Search aria-hidden="true" className="size-3.5 shrink-0" />
        <input aria-label={`搜索${meta.label}`} placeholder="搜索" value={filter}
          onChange={event => onFilterChange(event.target.value)}
          className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/70" />
      </label>
    </div>
    <ul aria-label={`${meta.label}列表`} className="ui-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-1.5">
      {!visible.length && <li className="px-2.5 py-6 text-center text-[11px] leading-relaxed text-muted-foreground">
        {items.length ? '没有匹配的结果' : <>还没有{meta.label}<br />点右上角的 ＋ 新建或导入</>}
      </li>}
      {visible.map(row => {
        const active = row.key === selected;
        return <li key={row.key}>
          <button type="button" disabled={busy} aria-current={active || undefined} onClick={() => onSelect(row.key)}
            className={cn('block w-full cursor-pointer rounded-lg px-2.5 py-2 text-left transition-colors disabled:cursor-wait',
              active ? 'bg-primary/10' : 'hover:bg-muted')}>
            <span className="flex items-center gap-2">
              <span className={cn('min-w-0 flex-1 truncate text-[13px] font-medium', active && 'text-primary')} title={row.key}>{row.key}</span>
              {row.issue ? <StatusDot tone="warning">草稿</StatusDot> : <StatusDot tone="success">可用</StatusDot>}
            </span>
            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground" title={row.issue ?? row.summary}>
              {row.issue ?? row.summary ?? '　'}
            </span>
          </button>
        </li>;
      })}
    </ul>
  </aside>;
}
