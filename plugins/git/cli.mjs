import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const owner = z.string().regex(/^[a-z0-9][a-z0-9-]*$/i);
const repo = z.string().regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i).refine(value => !['.', '..'].includes(value.split('/')[1]));
const pr = { repo, number: z.number().int().positive().safe() };
const body = z.string().trim().min(1).max(16000);
const ref = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]*$/u).max(250);
const local = { path: z.string().min(1).refine(path.isAbsolute) };
const skill = { audience: 'skill', skill: 'git', executionMode: 'sequential' };

async function execute(program, args, cwd) {
  const { stdout, stderr } = await promisify(execFile)(program, args, { cwd, windowsHide: true,
    timeout: 120000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' } });
  return stdout.trim() || stderr.trim();
}

export function createPlugin({ protectedRoot }, run = execute) {
  const commands = [];
  function register(name, { schema, execute, ...definition }) {
    commands.push({ name, ...skill, ...definition,
      parameters: z.toJSONSchema(schema),
      execute: (args, context) => execute(schema.parse(args), context),
    });
  }
  const gh = (...args) => run('gh', args);
  register('gh.repo.view', {
    description: 'Get GitHub repository visibility, URL and detected license for owner/name.',
    instructions: '核验仓库是否开源，优先用 gh.repo.search 定位并用 gh.repo.view 分别核实可见性和许可证。已知本地仓库可用 git.remote 确认归属。许可证未识别时查仓库根目录的许可文件，公开不等于开源。仅对公开信息用 web.search 补充核验，不要扫描整个工作区。',
    schema: z.strictObject({ repo }),
    execute: async ({ repo }) => JSON.parse(await gh('repo', 'view', repo, '--json', 'nameWithOwner,url,visibility,licenseInfo')),
  });
  register('gh.repo.list', {
    description: 'List repositories visible under a known organization or user. Follow nextCursor until null for a complete inventory.',
    schema: z.strictObject({ owner, cursor: z.string().min(1).optional() }),
    execute: async input => {
      const query = `query($login: String!, $cursor: String) {
        repositoryOwner(login: $login) { repositories(first: 100, after: $cursor, ownerAffiliations: [OWNER]) {
          totalCount nodes { nameWithOwner viewerPermission } pageInfo { hasNextPage endCursor }
        } }
      }`;
      const raw = await gh('api', 'graphql', '-f', 'query=' + query, '-f', 'login=' + input.owner,
        ...(input.cursor ? ['-f', 'cursor=' + input.cursor] : []));
      const { nodes, totalCount, pageInfo } = JSON.parse(raw).data.repositoryOwner.repositories;
      return { repositories: nodes, totalCount, nextCursor: pageInfo.hasNextPage ? pageInfo.endCursor : null };
    },
  });
  register('gh.pr.list', {
    description: 'List open PRs with actual numbers, viewer login, repository permission and self-authorship. Follow nextCursor until null. Permission alone cannot guarantee approval. Never submit a review to probe access.',
    schema: z.strictObject({ repo, cursor: z.string().min(1).optional() }),
    execute: async input => {
      const [login, name] = input.repo.split('/');
      const query = `query($login: String!, $name: String!, $cursor: String) {
        viewer { login }
        repository(owner: $login, name: $name) { viewerPermission pullRequests(states: OPEN, first: 100, after: $cursor) {
          totalCount nodes { number title url author { login } viewerDidAuthor isDraft headRefName baseRefName reviewDecision }
          pageInfo { hasNextPage endCursor }
        } }
      }`;
      const raw = await gh('api', 'graphql', '-f', 'query=' + query, '-f', 'login=' + login, '-f', 'name=' + name,
        ...(input.cursor ? ['-f', 'cursor=' + input.cursor] : []));
      const { viewer, repository } = JSON.parse(raw).data;
      const { nodes, totalCount, pageInfo } = repository.pullRequests;
      return { repo: input.repo, viewer: viewer.login, viewerPermission: repository.viewerPermission,
        pullRequests: nodes, totalCount, nextCursor: pageInfo.hasNextPage ? pageInfo.endCursor : null };
    },
  });
  register('gh.repo.search', { description: 'Search accessible GitHub repositories by name. Empty query returns none.',
    schema: z.strictObject({ query: z.string().trim().max(200) }),
    execute: async ({ query }) => {
      if (!query) return [];
      const raw = await gh('search', 'repos', '--limit', '20', '--json', 'fullName', '--', query);
      return z.array(z.object({ fullName: repo })).parse(JSON.parse(raw)).slice(0, 20).map(row => row.fullName);
    },
  });
  const prArgs = input => [String(input.number), '--repo', 'github.com/' + input.repo];
  for (const action of ['view', 'diff']) {
    register('gh.pr.' + action, { description: 'GitHub PR ' + action + ' for a known number. Use gh.pr.list for discovery. Never guess sequential numbers.', schema: z.strictObject(pr),
      execute: input => gh('pr', action, ...prArgs(input), ...(action === 'view' ? ['--json', 'title,body,state,author,headRefName,baseRefName,url,reviews'] : [])) });
  }
  register('gh.pr.review', { description: 'Post a GitHub PR comment or request changes.',
    schema: z.strictObject({ ...pr, body, event: z.enum(['comment', 'request-changes']).optional() }),
    execute: async input => {
      const event = input.event ?? 'comment';
      const output = await gh('pr', 'review', ...prArgs(input), '--' + event, '--body', input.body);
      return { repo: input.repo, number: input.number, event, output, status: 'submitted' };
    },
  });
  register('gh.pr.approve', { requestKey: args => [String(args.repo).toLowerCase(), args.number], description: 'Approve a GitHub pull request.', schema: z.strictObject({ ...pr, body: body.optional() }),
    execute: async input => {
      const output = await gh('pr', 'review', ...prArgs(input), '--approve', ...(input.body ? ['--body', input.body] : []));
      return { repo: input.repo, number: input.number, status: 'approved', output };
    },
  });

  register('gh.pr.merge', { description: 'Merge a PR after user approval.',
    schema: z.strictObject({ ...pr, method: z.enum(['merge', 'squash', 'rebase']) }),
    execute: (target, context) => context.approved
      ? gh('pr', 'merge', ...prArgs(target), '--' + target.method)
      : { needsDecision: true },
  });

  async function repository(directory) {
    const root = await realpath(directory);
    const denied = await realpath(protectedRoot).catch(() => path.resolve(protectedRoot));
    const contains = (a, b) => {
      const relative = path.relative(a, b);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    };
    if (contains(denied, root) || contains(root, denied)) throw Error('仓库涉及应用用户数据目录');
    const top = await run('git', ['rev-parse', '--show-toplevel'], root);
    if (path.relative(root, await realpath(top))) throw Error('请指定 Git 仓库根目录');
    const common = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], root);
    if (contains(denied, await realpath(common))) throw Error('Git 数据位于应用用户数据目录');
    return root;
  }
  const operations = {
    remote: z.strictObject(local),
    status: z.strictObject(local),
    diff: z.strictObject({ ...local, staged: z.boolean().optional(), base: ref.optional(), head: ref.optional() }),
    log: z.strictObject({ ...local, limit: z.number().int().min(1).max(100).optional() }),
    commit: z.strictObject({ ...local, message: body, files: z.array(z.string().min(1)).min(1).optional() }),
    push: z.strictObject({ ...local, remote: ref, branch: ref, force: z.enum(['force', 'force-with-lease']).optional() }),
    pull: z.strictObject({ ...local, remote: ref, branch: ref }),
    reset: z.strictObject({ ...local, mode: z.literal('hard'), revision: ref }),
    clean: z.strictObject({ ...local }),
    'branch.delete': z.strictObject({ ...local, branch: ref }),
    rebase: z.strictObject({ ...local, upstream: ref }),
  };
  for (const [action, schema] of Object.entries(operations)) {
    const name = 'git.' + action;
    register(name, {
      ...(action === 'push' ? { requestKey: args => [args.path, args.remote, args.branch] } : {}),
      description: action === 'remote' ? 'Identify the origin host and repository at an absolute repository root. Credentials are omitted.'
        : 'Git ' + action + ' at absolute repository root. Commit staged changes or specified tracked files. Push HEAD to branch. Pull fast-forward only.',
      schema,
      execute: async (target, context) => {
        const needsDecision = action === 'push' ? Boolean(target.force) : ['reset', 'clean', 'branch.delete', 'rebase'].includes(action);
        if (needsDecision && !context.approved) return { needsDecision: true };
        const root = await repository(String(target.path));
        target.path = root;
        const args = [];
        switch (action) {
          case 'remote': {
            const raw = await run('git', ['remote', 'get-url', 'origin'], root);
            const url = new URL(raw.replace(/^git@([^:]+):/, 'ssh://$1/'));
            if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) throw Error('非网络远端');
            return { host: url.hostname, repo: url.pathname.replace(/^\//, '').replace(/\.git$/, '') };
          }
          case 'status': args.push('status', '--short', '--branch'); break;
          case 'log': args.push('log', '--oneline', '-n', String(target.limit ?? 20)); break;
          case 'diff':
            args.push('diff', '--no-ext-diff');
            if (target.staged) args.push('--cached');
            if (target.base) args.push(String(target.base));
            if (target.head) args.push(String(target.head));
            args.push('--');
            break;
          case 'commit':
            args.push('--literal-pathspecs', 'commit', '-m', String(target.message));
            if (Array.isArray(target.files)) args.push('--only', '--', ...target.files);
            break;
          case 'push':
          case 'pull': {
            const remote = String(target.remote);
            if (!(await run('git', ['remote'], root)).split(/\r?\n/).includes(remote)) throw Error('未配置该远端');
            if (action === 'pull') args.push('pull', '--ff-only', '--no-rebase', remote, String(target.branch));
            else {
              args.push('push', ...(target.force ? ['--' + target.force] : []), remote, 'HEAD:refs/heads/' + target.branch);
            }
            break;
          }
          case 'reset': args.push('reset', '--hard', String(target.revision)); break;
          case 'clean': args.push('clean', '-fd'); break;
          case 'branch.delete': args.push('branch', '-D', '--', String(target.branch)); break;
          case 'rebase': args.push('rebase', String(target.upstream)); break;
          default: throw Error('Unknown Git operation');
        }
        return { status: 'completed', output: await run('git', args, root) };
      },
    });
  }
  return { commands };
}
