/** File metadata belongs to the execution context, never to the conversation archive. */
export function withoutFileNames(text: string, paths: Iterable<string>) {
  const names = new Set<string>();
  for (const path of paths) {
    if (!path || path === '.' || path === '..') continue;
    names.add(path);
    names.add(path.replaceAll('\\', '/'));
    names.add(path.replaceAll('/', '\\'));
    const name = path.split(/[\\/]/).at(-1);
    if (name) names.add(name);
  }
  for (const name of [...names].sort((a, b) => b.length - a.length)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'gi'), '[文件]');
  }
  return text;
}
