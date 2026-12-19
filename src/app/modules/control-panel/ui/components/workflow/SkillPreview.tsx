import type { ReactNode } from 'react';
import { Badge } from '../common/basic/Badge';
import { MarkdownText } from '../common/markdown/MarkdownText';
import type { Capability, SkillKind, SkillPreview as Preview } from './workflowEditor';

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="space-y-1.5">
    <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
    {children}
  </div>;
}

function CommandRow({ name, abilities, children }: { name: string; abilities: readonly Capability[]; children?: ReactNode }) {
  const description = abilities.find(item => item.name === name)?.description;
  return <li className="flex items-start gap-3 rounded-lg bg-muted/60 px-3 py-2">
    <div className="min-w-0 flex-1">
      <div className="truncate font-mono text-xs text-foreground" title={name}>{name}</div>
      {description && <div className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{description}</div>}
    </div>
    {children}
  </li>;
}

/** 前言按类型展开成可读的结构，正文按 Markdown 渲染。 */
export function SkillPreview({ kind, preview, source, abilities }: {
  kind: SkillKind;
  preview?: Preview;
  source: string;
  abilities: readonly Capability[];
}) {
  const workflow = kind === 'workflow' && preview?.commands;
  const mounts = kind === 'flow' ? preview?.mount : undefined;
  const knowledge = kind === 'knowledge' && preview && !preview.issue;
  return <div className="space-y-5">
    {workflow && <div className="space-y-4">
      {preview.description && <p className="text-[13px] leading-relaxed text-foreground">{preview.description}</p>}
      <Field label="生效范围">
        <div className="flex flex-wrap gap-1.5">
          {preview.channels?.map(id => <Badge key={id} tone={id === '*' ? 'warning' : 'outline'} className="font-mono">
            {id === '*' ? '所有已授权渠道' : id}
          </Badge>)}
        </div>
      </Field>
      <Field label={`授权命令 · ${preview.commands?.length ?? 0}`}>
        <ul className="space-y-1.5">
          {preview.commands?.map(name => <CommandRow key={name} name={name} abilities={abilities}>
            {Object.entries(preview.constraints?.[name] ?? {}).length > 0 && <div className="flex max-w-[45%] flex-wrap justify-end gap-1">
              {Object.entries(preview.constraints?.[name] ?? {}).map(([param, value]) =>
                <Badge key={param} tone="primary" className="font-mono" title="固定参数">{param} = {String(value)}</Badge>)}
            </div>}
          </CommandRow>)}
        </ul>
      </Field>
    </div>}
    {mounts && <Field label={`挂载点 · ${mounts.length}`}>
      <ul className="space-y-1.5">
        {mounts.map(item => <CommandRow key={item.command} name={item.command} abilities={abilities}>
          <div className="flex shrink-0 gap-1">
            {preview?.missing?.includes(item.command) && <Badge tone="warning" title="命令尚未登记，插件启用后自动挂载">未登记</Badge>}
            <Badge tone={item.execute ? 'primary' : 'neutral'}
              title={item.execute ? '首次命中时执行命令并附带说明' : '首次命中时只返回说明，读完后再调用'}>
              {item.execute ? '首次执行' : '首次只读'}
            </Badge>
          </div>
        </CommandRow>)}
      </ul>
    </Field>}
    {knowledge && <div className="space-y-4">
      {preview.description && <p className="text-[13px] leading-relaxed text-foreground">{preview.description}</p>}
      {preview.aliases && preview.aliases.length > 0 && <Field label="检索别名">
        <div className="flex flex-wrap gap-1.5">
          {preview.aliases.map(alias => <Badge key={alias} tone="primary">{alias}</Badge>)}
        </div>
      </Field>}
      <Field label="可见范围">
        <div className="flex flex-wrap gap-1.5">
          {preview.channels?.length
            ? preview.channels.map(id => <Badge key={id} tone={id === '*' ? 'warning' : 'outline'} className="font-mono">
              {id === '*' ? '所有已授权渠道' : id}
            </Badge>)
            : <Badge tone="neutral">仅主人可见</Badge>}
        </div>
      </Field>
    </div>}
    {(workflow || mounts || knowledge) && <div className="border-t border-border" />}
    {(preview?.body ?? source).trim()
      ? <div className="text-[13px] leading-relaxed"><MarkdownText text={preview?.body ?? source} /></div>
      : <p className="text-xs text-muted-foreground">正文为空。</p>}
  </div>;
}
