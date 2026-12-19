import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { BookMarked, BookOpenText, CodeXml, Eye, FileUp, LayoutTemplate, Plus, Save, Sparkles, Trash2, Undo2, Workflow } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { requestStructuredLLM } from '@app/modules/ai/modules/llm/infrastructure/llmClient';
import type { ChatConfig } from '@app/shared/state-bus/sharedStateTypes';
import { Page } from '../components/common/basic/Page';
import { Button } from '../components/common/basic/Button';
import { Badge, StatusDot } from '../components/common/basic/Badge';
import { Notice } from '../components/common/basic/Feedback';
import { Input } from '../components/common/basic/FormControls';
import { SegmentedTabs } from '../components/common/basic/SegmentedTabs';
import { SkillList } from '../components/workflow/SkillList';
import { SkillPreview } from '../components/workflow/SkillPreview';
import { AGENT_PROMPTS, KIND_META, kindOf, wrapPlainKnowledgeMarkdown, type Capability, type SkillEntry, type SkillKind,
  type SkillPreview as Preview } from '../components/workflow/workflowEditor';

/** 打开中的文件；previous 为 null 表示尚未保存过，名称仍可修改。 */
type Doc = { key: string; source: string; previous: string | null };

const KIND_ICONS: Record<SkillKind, ReactNode> = { workflow: <Workflow />, flow: <BookOpenText />, knowledge: <BookMarked /> };
const SKILL_KINDS: readonly SkillKind[] = ['workflow', 'flow', 'knowledge'];
const MODES = [{ key: 'preview', label: '预览', icon: <Eye /> }, { key: 'source', label: '源码', icon: <CodeXml /> }] as const;

export default function WorkflowPage({ config }: { config: ChatConfig }) {
  const [kind, setKind] = useState<SkillKind>('workflow');
  const [items, setItems] = useState<SkillEntry[]>([]);
  const [abilities, setAbilities] = useState<Capability[]>([]);
  const [filter, setFilter] = useState('');
  const [doc, setDoc] = useState<Doc | null>(null);
  const [inspection, setInspection] = useState<{ kind: SkillKind; key: string; source: string; revision: number; result: Preview }>();
  const [mode, setMode] = useState<'source' | 'preview'>('source');
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [undo, setUndo] = useState<{ source: string; key: string }>();
  const [revision, setRevision] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);

  const meta = KIND_META[kind];
  const key = doc?.key ?? '';
  const source = doc?.source ?? '';
  const previous = doc?.previous ?? null;
  const saved = doc !== null && previous !== null;
  const dirty = doc !== null && (source !== (previous ?? '') || (previous === null && Boolean(key)));
  const preview = inspection && inspection.kind === kind && inspection.key === key && inspection.source === source
    && inspection.revision === revision ? inspection.result : undefined;
  const strictKind = kind === 'flow' || kind === 'knowledge';
  const listed = items.filter(row => kindOf(row) === kind);
  const counts: Record<SkillKind, number> = {
    workflow: items.filter(row => kindOf(row) === 'workflow').length,
    flow: items.filter(row => kindOf(row) === 'flow').length,
    knowledge: items.filter(row => kindOf(row) === 'knowledge').length,
  };
  const report = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));
  const confirmLeave = () => !dirty || window.confirm('放弃未保存的修改？');

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => window.onWorkflowChanged?.(() => setRevision(value => value + 1)), []);
  useEffect(() => {
    let current = true;
    Promise.all([window.workflowEditor({ action: 'list' }), window.workflowEditor({ action: 'capabilities', kind })])
      .then(([rows, capabilities]) => { if (current) { setItems(rows); setAbilities(capabilities); } })
      .catch(report);
    return () => { current = false; };
  }, [revision, kind]);

  // 已保存且没有本地修改的文件跟随磁盘变化；有修改时保留用户的编辑。
  useEffect(() => {
    if (!saved || dirty || busy) return;
    let active = true;
    const replace = (next: Doc | null) => {
      setDoc(next);
      setQuestion(''); setAnswer(''); setHistory([]); setUndo(undefined);
    };
    window.workflowEditor({ action: 'read', key }).then(text => {
      if (active && text !== previous) replace({ key, source: text, previous: text });
    }).catch(async error => {
      if (!active) return;
      const rows = await window.workflowEditor({ action: 'list' });
      if (!active) return;
      if (rows.some(row => row.key === key)) report(error);
      else replace(null);
    }).catch(report);
    return () => { active = false; };
  }, [revision, key, previous, saved, dirty, busy]);

  useEffect(() => {
    if (!source) return;
    let current = true;
    const timer = setTimeout(() => {
      window.workflowEditor({ action: 'inspect', kind, key: key || undefined, source })
        .then(result => { if (current) setInspection({ kind, key, source, revision, result }); })
        .catch(error => { if (current) report(error); });
    }, 220);
    return () => { current = false; clearTimeout(timer); };
  }, [kind, key, source, revision]);

  function resetAgent() {
    setQuestion(''); setAnswer(''); setHistory([]); setUndo(undefined);
  }

  function open(next: Doc | null) {
    setDoc(next);
    setMode(next?.source ? 'preview' : 'source');
    resetAgent();
  }

  function edit(patch: Partial<Doc>) {
    setDoc(current => current && { ...current, ...patch });
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try { await action(); } catch (error) { report(error); } finally { setBusy(false); }
  }

  function switchKind(next: SkillKind) {
    if (next === kind || !confirmLeave()) return;
    setKind(next);
    setFilter('');
    open(null);
  }

  async function importFile(selected: File) {
    if (selected.size > 1024 * 1024) throw Error('文件超过 1 MiB');
    const text = await selected.text();
    const check = await window.workflowEditor({ action: 'inspect', source: text });
    // 只有能认出类型时才提示切换；纯文字描述按当前类型作为草稿打开。
    const detected: SkillKind | null = check.flow ? 'flow'
      : check.commands ? 'workflow'
        : check.kind === 'knowledge' ? 'knowledge'
          : null;
    const targetKind = detected ?? kind;
    if (detected && detected !== kind) {
      const label = KIND_META[detected].label;
      if (!window.confirm(`这个文件是${label}，不能作为${meta.label}导入。切换到「${label}」导入吗？`)) return;
      setKind(detected);
      setFilter('');
    }
    if (!detected && targetKind === 'knowledge' && text.trim()) {
      const wrapped = wrapPlainKnowledgeMarkdown(text, selected.name);
      open({ key: wrapped.name, source: wrapped.source, previous: null });
      return;
    }
    open({ key: check.name ?? '', source: text, previous: null });
  }

  async function analyze() {
    const signal = new AbortController();
    controller.current = signal;
    const current = await window.workflowEditor({ action: 'inspect', kind, key: key || undefined, source });
    const capabilities = await window.workflowEditor({ action: 'capabilities', kind });
    const replies = answer.trim() ? [...history, question, answer] : history;
    const result = await requestStructuredLLM(config, {
      systemPrompt: AGENT_PROMPTS[kind], signal: signal.signal, reasoningEffort: config.reasoningEffort,
      userPrompt: JSON.stringify({ kind, name: key || current.name, source, issue: current.issue, missing: current.missing, replies, capabilities }),
    });
    const data = JSON.parse(result.rawText.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
    if (typeof data?.question === 'string' && data.question.trim()) {
      setHistory(replies); setQuestion(data.question); setAnswer('');
      return;
    }
    if (typeof data?.source !== 'string' || !data.source.trim()) throw Error('模型未返回可用的 SKILL.md');
    const check = await window.workflowEditor({ action: 'inspect', kind, source: data.source, key: key || undefined });
    if (check.issue) throw Error(check.issue);
    if (kindOf(check) !== kind) throw Error(`模型返回的不是${meta.label}`);
    const before = { source, key };
    edit({ source: data.source, key: key || check.name || '' });
    setMode('preview');
    setQuestion(''); setAnswer(''); setHistory([]);
    setUndo(before);
  }

  async function save() {
    const name = key || preview?.name;
    if (!name) throw Error('请填写名称');
    const check = await window.workflowEditor({ action: 'inspect', kind, key: name, source });
    if (kind === 'flow' && (kindOf(check) !== 'flow' || check.issue)) throw Error(check.issue || '流程前言必须包含 mount');
    if (kind === 'knowledge' && (kindOf(check) !== 'knowledge' || check.issue)) throw Error(check.issue || '知识库前言必须包含 kind: knowledge');
    if (check.issue && previous !== null && !window.confirm('保存草稿后，该工作流将暂停使用。继续保存？')) return;
    const result = await window.workflowEditor({ action: 'save', kind, key: name, source, previous });
    open({ key: name, source, previous: source });
    setRevision(value => value + 1);
    toast.success(result.issue ? '草稿已保存' : `${meta.label}已保存`);
  }

  function remove() {
    if (!doc || previous === null || !window.confirm(`删除${meta.label}「${key}」？未保存的修改也会丢弃。`)) return;
    void run(async () => {
      await window.workflowEditor({ action: 'delete', kind, key, previous });
      open(null);
      setRevision(value => value + 1);
    });
  }

  const empty = <section className="flex min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-xl bg-card p-8 text-center shadow-card">
    <span aria-hidden="true" className="grid size-12 place-items-center rounded-2xl bg-primary/10 text-primary [&_svg]:size-6">
      {KIND_ICONS[kind]}
    </span>
    <div className="max-w-md space-y-1.5">
      <h2 className="text-sm font-semibold">{meta.label}</h2>
      <p className="text-xs leading-relaxed text-muted-foreground">{meta.intro}</p>
    </div>
    <div className="flex gap-2">
      <Button variant="primary" disabled={busy} onClick={() => open({ key: '', source: '', previous: null })}><Plus />新建{meta.label}</Button>
      <Button disabled={busy} onClick={() => file.current?.click()}><FileUp />从文件导入</Button>
    </div>
  </section>;

  return <Page title="技能与知识库" fill
    description="工作流授权会话使用命令；流程 Skill 在命令命中时提供说明；知识库沉淀个人项目与资料，对话前自动检索并按范围可见。">
    <input hidden ref={file} type="file" accept=".md,.markdown,.txt" onChange={event => {
      const selected = event.target.files?.[0];
      event.target.value = '';
      if (selected) void run(() => importFile(selected));
    }} />
    <div className="max-w-3xl shrink-0">
      <SegmentedTabs label="类型" value={kind} onChange={switchKind} items={SKILL_KINDS.map(item => ({
        key: item, label: KIND_META[item].label, caption: KIND_META[item].caption, icon: KIND_ICONS[item], count: counts[item],
      }))} />
    </div>
    <div className="flex min-h-0 flex-1 gap-3 text-xs text-foreground">
      <SkillList kind={kind} items={listed} filter={filter} selected={saved ? key : null} busy={busy}
        onFilterChange={setFilter} onRefresh={() => setRevision(value => value + 1)}
        onCreate={() => { if (confirmLeave()) open({ key: '', source: '', previous: null }); }}
        onImport={() => { if (confirmLeave()) file.current?.click(); }}
        onSelect={row => {
          if (row === key && saved) return;
          if (confirmLeave()) void run(async () => {
            const text = await window.workflowEditor({ action: 'read', key: row });
            open({ key: row, source: text, previous: text });
          });
        }} />
      {!doc ? empty : <section className="@container flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-card shadow-card">
        <header className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <span aria-hidden="true" className="hidden size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary
            @md:grid [&_svg]:size-3.5">
            {KIND_ICONS[kind]}
          </span>
          {saved
            ? <h2 className="min-w-0 truncate text-sm font-semibold" title={key}>{key}</h2>
            : <Input className="h-7 min-w-0 flex-1 @xl:max-w-64" aria-label={meta.namePlaceholder} disabled={busy}
              placeholder={preview?.name || meta.namePlaceholder} value={key} onChange={event => edit({ key: event.target.value })} />}
          {!saved ? <Badge tone="info">新建</Badge> : preview?.issue ? <Badge tone="warning">草稿</Badge> : preview ? <Badge tone="success">可用</Badge> : null}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {!source.trim() && <Button variant="ghost" size="xs" disabled={busy} title="插入模板" aria-label="插入模板"
              onClick={() => { edit({ source: meta.template.replace('name: ', `name: ${key}`) }); setMode('source'); }}>
              <LayoutTemplate /><span className="hidden @2xl:inline">插入模板</span>
            </Button>}
            <div role="tablist" aria-label="编辑模式" className="flex items-center rounded-lg bg-muted p-0.5">
              {MODES.map(item => <button key={item.key} type="button" role="tab" aria-selected={mode === item.key} title={item.label}
                onClick={() => setMode(item.key)}
                className={`flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] transition-colors [&_svg]:size-3.5
                  ${mode === item.key ? 'bg-card text-foreground shadow-card [&_svg]:text-primary' : 'text-muted-foreground hover:text-foreground'}`}>
                {item.icon}<span className="hidden @lg:inline">{item.label}</span>
              </button>)}
            </div>
            {saved && <Button variant="danger" size="icon-xs" title={`删除${meta.label}`} aria-label={`删除${meta.label}`}
              disabled={busy} onClick={remove}><Trash2 /></Button>}
          </div>
        </header>
        {preview && (preview.issue || Boolean(preview.missing?.length)) && <div className="space-y-2 px-4 pt-3">
          {preview.issue && <Notice tone="warning" className="max-h-24 overflow-auto">草稿 · {preview.issue}</Notice>}
          {preview.missing?.length ? <Notice>
            {preview.missing.join('、')} 还没有登记，对应插件启用后会自动挂载。
          </Notice> : null}
        </div>}
        {mode === 'source'
          ? <textarea disabled={busy} spellCheck={false} aria-label={kind === 'flow' ? '流程源码' : kind === 'knowledge' ? '知识库源码' : '工作流源码'} value={source}
            placeholder={meta.sourcePlaceholder}
            onChange={event => { edit({ source: event.target.value }); setHistory([]); setQuestion(''); setAnswer(''); }}
            className="ui-scroll min-h-24 flex-1 resize-none bg-transparent px-4 py-3 font-mono text-xs leading-6 outline-none
              placeholder:font-sans placeholder:text-muted-foreground/70 disabled:opacity-60" />
          : <div className="ui-scroll min-h-24 flex-1 overflow-y-auto wrap-break-word px-5 py-4">
            <SkillPreview kind={kind} preview={preview} source={source} abilities={abilities} />
          </div>}
        {question && <div className="space-y-2 border-t border-border bg-primary/5 px-4 py-3">
          <p className="flex items-start gap-2 text-xs leading-relaxed text-foreground">
            <Sparkles aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-primary" />
            <span className="max-h-24 overflow-auto">{question}</span>
          </p>
          <Input aria-label="回答 Agent" disabled={busy} value={answer} placeholder="补充信息后按 Enter 继续"
            onChange={event => setAnswer(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || !answer.trim()) return;
              event.preventDefault();
              void run(analyze);
            }} />
        </div>}
        <footer className="flex items-center gap-1.5 border-t border-border px-3 py-2">
          {undo && <Button variant="ghost" title="撤销修正" disabled={busy} onClick={() => { edit(undo); setUndo(undefined); }}>
            <Undo2 /><span className="hidden @md:inline">撤销修正</span>
          </Button>}
          <span className="mr-auto min-w-0 truncate">
            {dirty ? <StatusDot tone="warning">未保存</StatusDot> : saved ? <StatusDot tone="success">已保存</StatusDot> : null}
          </span>
          <Button variant="soft" title="让 Agent 校验并补全 SKILL.md" disabled={busy || !source.trim()} onClick={() => void run(analyze)}>
            <Sparkles />{question ? '继续分析' : <><span className="hidden @lg:inline">Agent </span>校验纠正</>}
          </Button>
          <Button variant="primary" onClick={() => void run(save)}
            disabled={busy || !dirty || !source.trim() || !preview || (strictKind && (kindOf(preview) !== kind || !!preview.issue))}>
            <Save />{preview?.issue && !strictKind ? '保存草稿' : '保存'}
          </Button>
        </footer>
      </section>}
    </div>
  </Page>;
}
