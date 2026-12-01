import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Contracts, MainProfileView, MainSessionDetail, MainSessionView } from '@zgent/contracts';
import { Local, StreamError } from './client.ts';

type Project = { id: string; label: string; root: string; branch: string };
type Task = Contracts['TaskView'];
type Approval = Contracts['PendingRequestView'];
type Workspace = {
  changed_paths: number | null;
  workspace: { state: string; managed_path: string } | null;
  application: { state: string } | null;
};
type Worker = Contracts['ProfileList']['profiles'][number];

import { commandHelp } from './commands.ts';
const commands = Object.keys(commandHelp);
export const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
export type Option = { id: string; label: string; disabled?: boolean };
export type HistoryKind = 'text' | 'diff' | 'task' | 'assistant';
export const clean = (input: string) => input.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const fullPath = (path: string) =>
  resolve(path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path);
const qp = (name: string, value: string) => '?' + new URLSearchParams({ [name]: value });
const displayError = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function complete(line: string): [string[], string] {
  const prefix = '/project ';
  if (line.startsWith(prefix)) {
    const value = line.slice(prefix.length);
    const parent = value.endsWith('/') ? value : value ? dirname(value) + '/' : '';
    const part = value.endsWith('/') || !value ? '' : basename(value);
    try {
      return [
        readdirSync(fullPath(parent || '.'), { withFileTypes: true })
          .filter((item) => item.isDirectory() && item.name.startsWith(part))
          .map((item) => prefix + parent + item.name + '/'),
        line,
      ];
    } catch {
      return [[], line];
    }
  }
  return [commands.filter((command) => command.startsWith(line)), line];
}

export function requestDetails(request: Approval) {
  if (request.kind === 'user_question') {
    return request.questions
      .map((question) =>
        [
          question.prompt,
          ...(question.choices ?? []).map((choice, index) => `${index + 1}. ${choice.label}`),
        ].join('\n'),
      )
      .join('\n');
  }
  if (request.kind === 'permission_grant') return JSON.stringify(request.requested_permissions, null, 2);
  return 'operation_preview' in request ? request.operation_preview : request.kind;
}

export class Tui {
  local = new Local();
  change?: () => void;
  history: { text: string; kind: HistoryKind }[] = [];
  picker?: { command: string; options: Option[]; selected: number };
  counts = new Map<string, number | null>();
  fetching = new Set<string>();
  discardPath?: string;
  private decision?: { payload: string; id: string };
  pulse?: ReturnType<typeof setInterval>;
  project?: Project;
  chat?: MainSessionDetail;
  opening?: AbortController;
  streaming?: AbortController;
  tasks = new Map<string, Task>();
  taskLines = new Map<string, string>();
  seenTurns = new Map<string, { output: string; state: string }>();
  summarizing = new Set<string>();
  workers: Worker[] = [];
  approval?: Approval;
  readingApproval = false;
  discard?: string;
  recent?: Project[];
  sessions: MainSessionView[] = [];
  models: MainSessionDetail['models'] = [];
  stopped = false;

  print(text = '', kind: HistoryKind = 'text') {
    text = clean(text);
    if (this.change) {
      this.history = [...this.history, { text, kind }];
      this.change();
    } else process.stdout.write(text + '\n');
  }

  get sessionPath() {
    if (!this.chat) throw new Error('请先用 /new 创建主会话。');
    return '/api/v1/sessions/' + this.chat.session_id;
  }

  status() {
    if (this.change) {
      this.change();
      return;
    }
    if (!this.project) return;
    const workerId = this.chat?.default_worker;
    const worker = this.workers.find((item) => item.profile_id === workerId);
    this.print(
      `${this.project.root} (${this.project.branch})  ${this.chat?.profile.model ?? '等待主会话'}  ` +
        `Worker ${workerId ?? '—'}${worker ? ' · ' + worker.model.id : ''}  基线 ${this.chat?.base_mode ?? 'snapshot'}`,
    );
  }

  async start(path?: string) {
    await this.local.start();
    if (this.stopped) return;
    this.print('Zgent · /help 查看命令');
    try {
      await this.open(fullPath(path ?? process.cwd()));
    } catch (error) {
      this.print(displayError(error));
      if (!this.project) await this.projects();
    }
    if (this.stopped) return;
    this.pulse = setInterval(() => {
      if (this.approval && Date.parse(this.approval.expires_at) <= Date.now()) {
        this.approval = undefined;
        this.change?.();
      }
      void this.findApproval();
      for (const task of this.tasks.values()) if (task.state === 'running') void this.taskLine(task);
    }, 2500);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pulse);
    this.opening?.abort();
    this.streaming?.abort();
  }

  async projects() {
    this.recent = await this.local.api<Project[]>('/api/v1/projects');
    if (this.change && this.recent.length)
      return this.choose(
        '/project',
        this.recent.map((p) => ({ id: p.root, label: p.root })),
        this.project?.root,
      );
    this.print(
      this.recent.map((item, index) => `${index + 1}. ${item.root} · ${item.id}`).join('\n') || '暂无最近项目。',
    );
    this.print('输入编号，或用 /project <路径> 打开仓库。');
  }

  async taskSnapshot(query: string) {
    const path = '/api/v1/tasks' + query;
    const first = await this.local.api<Contracts['TaskList']>(path);
    const tasks = [...first.tasks];
    let next = first.next_cursor;
    while (next) {
      const page = await this.local.api<Contracts['TaskList']>(path + '&' + new URLSearchParams({ cursor: next }));
      tasks.push(...page.tasks);
      next = page.next_cursor;
    }
    return { tasks, snapshot_event_cursor: first.snapshot_event_cursor };
  }

  async open(path: string) {
    const project = await this.local.api<Project>('/api/v1/projects', { path: fullPath(path) });
    this.opening?.abort();
    this.streaming?.abort();
    this.discard = undefined;
    this.models = [];
    this.picker = undefined;
    this.counts.clear();
    this.tasks.clear();
    this.taskLines.clear();
    this.approval = undefined;
    this.chat = undefined;
    this.recent = undefined;
    this.project = project;
    const q = qp('project_id', project.id);
    const [sessions, workers, page] = await Promise.all([
      this.local.api<MainSessionView[]>('/api/v1/sessions' + q),
      this.local.api<Contracts['ProfileList']>('/api/v1/profiles' + q),
      this.taskSnapshot(q),
    ]);
    this.sessions = sessions;
    this.workers = workers.profiles;
    this.tasks = new Map(page.tasks.map((task) => [task.task_id, task]));
    const projectEvents = (this.opening = new AbortController());
    let cursor = page.snapshot_event_cursor;
    void this.follow(
      () => '/api/v1/events' + q + '&after=' + cursor,
      projectEvents,
      (event) => {
        const frame = event as { cursor: string; data: { snapshot?: Task } };
        cursor = frame.cursor;
        if (frame.data.snapshot) this.observeTask(frame.data.snapshot);
      },
      async () => {
        const fresh = await this.taskSnapshot(q);
        if (projectEvents.signal.aborted) return;
        for (const task of fresh.tasks) this.observeTask(task);
        cursor = fresh.snapshot_event_cursor;
      },
    );
    void this.findApproval();
    const recent = sessions.find((item) => item.checkout === project.root && item.state !== 'closed');
    if (recent) await this.attach(recent.session_id);
    else await this.newSession();
    this.status();
  }

  async newSession(profileId?: string) {
    if (!this.project) throw new Error('先用 /project 打开项目。');
    const profiles = await this.local.api<MainProfileView[]>(
      '/api/v1/session-profiles' + qp('project_id', this.project.id),
    );
    const profile = profileId
      ? profiles.find((item) => item.id === profileId)
      : profiles.find((item) => item.available && item.runtime === 'antigravity_acp');
    if (!profile?.available) {
      this.print(
        '主控不可用。请检查本机 AGY CLI 和登录。' +
          (profiles.some((item) => item.available)
            ? ' 可用档案 ' +
              profiles
                .filter((item) => item.available)
                .map((item) => item.id)
                .join(', ')
            : ''),
      );
      return;
    }
    this.print('正在连接 ' + profile.label + '…');
    const chat = await this.local.api<MainSessionDetail>('/api/v1/sessions', {
      project_id: this.project.id,
      checkout: this.project.root,
      profile_id: profile.id,
      title: this.project.label,
    });
    await this.attach(chat.session_id, chat);
    if (chat.models.length) this.modelList(chat);
  }

  async follow(
    path: () => string,
    controller: AbortController,
    receive: (value: unknown) => void,
    refresh?: () => Promise<void>,
  ) {
    while (!this.stopped && !controller.signal.aborted) {
      try {
        await this.local.stream(path(), controller.signal, (value) => {
          if (!controller.signal.aborted) receive(value);
        });
      } catch (error) {
        if (refresh && error instanceof StreamError && error.status === 410 && !controller.signal.aborted) {
          try {
            await refresh();
          } catch {
            /* Retry after reconnecting. */
          }
        }
      }
      if (!controller.signal.aborted) await delay(750, undefined, { ref: false });
    }
  }

  async attach(id: string, initial?: MainSessionDetail) {
    this.streaming?.abort();
    if (!this.change) this.seenTurns.clear();
    const chat = initial ?? (await this.local.api<MainSessionDetail>('/api/v1/sessions/' + id));
    this.chat = chat;
    if (!this.change)
      for (const turn of chat.turns) {
        if (turn.input && !turn.summary_of) this.print('你 > ' + turn.input);
      }
    this.showChat(chat);
    const stream = (this.streaming = new AbortController());
    void this.follow(
      () => '/api/v1/sessions/' + id + '/stream',
      stream,
      (value) => this.showChat(value as MainSessionDetail),
    );
  }

  showChat(chat: MainSessionDetail) {
    // A buffered stream frame can arrive after the acknowledgement for a newer turn.
    if (this.chat?.session_id === chat.session_id && this.chat.turns.length > chat.turns.length) return;
    this.chat = chat;
    for (const turn of chat.turns) {
      const key = chat.session_id + '/' + turn.turn_id;
      const before = this.seenTurns.get(key);
      if (this.change) {
        if (!before && turn.input && !turn.summary_of) this.print('你 › ' + turn.input);
        if (before?.state !== turn.state && turn.state !== 'running') {
          this.print(turn.output || turn.state, 'assistant');
        }
      } else if (turn.output !== before?.output && turn.output) {
        const delta =
          before && turn.output.startsWith(before.output) ? turn.output.slice(before.output.length) : turn.output;
        this.print((before?.output ? '' : '主控 > ') + delta);
      }
      if (turn.state !== before?.state && turn.error) this.print(turn.error);
      if (turn.state !== before?.state && turn.usage?.inputTokens !== undefined) {
        const { inputTokens, cachedReadTokens, outputTokens } = turn.usage;
        const ratio =
          inputTokens && cachedReadTokens !== undefined && cachedReadTokens <= inputTokens
            ? `${((100 * cachedReadTokens) / inputTokens).toFixed(1)}%`
            : '未知';
        this.print(
          `用量 输入 ${inputTokens} · 缓存读取 ${cachedReadTokens ?? '未知'} · 输出 ${outputTokens ?? '未知'} · 缓存占比 ${ratio}`,
        );
      }
      this.seenTurns.set(key, { output: turn.output, state: turn.state });
    }
    this.change?.();
    for (const { snapshot } of chat.tasks) this.observeTask(snapshot);
    if (chat.state === 'ready') {
      const turn = chat.turns.find((item) => {
        if (
          item.summary_of ||
          !item.completed_at ||
          this.summarizing.has(item.turn_id) ||
          chat.turns.some((other) => other.summary_of === item.turn_id)
        )
          return false;
        const tasks = chat.tasks.filter((task) => task.turn_id === item.turn_id).map((task) => task.snapshot);
        return (
          tasks.length &&
          tasks.every((task) => terminal.has(task.state)) &&
          tasks.some((task) => (task.completed_at ?? '') > item.completed_at!)
        );
      });
      if (turn) {
        this.summarizing.add(turn.turn_id);
        void this.local
          .api('/api/v1/sessions/' + chat.session_id + '/summary', { turn_id: turn.turn_id })
          .catch(() => this.summarizing.delete(turn.turn_id));
      }
    }
  }

  observeTask(task: Task) {
    if ((this.tasks.get(task.task_id)?.version ?? -1) > task.version) return;
    const previous = this.tasks.get(task.task_id);
    this.tasks.set(task.task_id, task);
    if (this.change && terminal.has(task.state)) {
      if (previous && !terminal.has(previous.state))
        this.print(`[${task.state}] ${task.profile_id} · ${task.task_id} · ${task.summary}`, 'task');
    } else if (!previous || previous.state !== task.state) void this.taskLine(task);
    if (previous?.version !== task.version) this.change?.();
    if (
      this.approval?.task_id === task.task_id &&
      !task.pending_requests.some((item) => item.pending_request_id === this.approval?.pending_request_id)
    ) {
      this.approval = undefined;
      this.change?.();
    }
    void this.findApproval();
  }

  async taskLine(task: Task) {
    if (this.fetching.has(task.task_id)) return;
    this.fetching.add(task.task_id);
    let count: number | null = null;
    try {
      count = (await this.local.api<Workspace>('/api/v1/tasks/' + task.task_id + '/workspace')).changed_paths;
    } catch {
      /* State is still available without the file count. */
    }
    this.fetching.delete(task.task_id);
    const current = this.tasks.get(task.task_id);
    if (!current || this.stopped) return;
    if (current.state !== task.state) {
      if (!this.change || !terminal.has(current.state)) void this.taskLine(current);
      return;
    }
    if (this.change) {
      if (this.counts.get(task.task_id) !== count) {
        this.counts.set(task.task_id, count);
        this.change();
      }
      return;
    }
    const key = task.state + String(count);
    if (this.taskLines.get(task.task_id) === key) return;
    this.taskLines.set(task.task_id, key);
    const elapsed = Math.max(
      0,
      Math.round(
        (Date.parse(task.completed_at ?? new Date().toISOString()) -
          Date.parse(task.started_at ?? task.created_at)) /
          1000,
      ),
    );
    this.print(`[${task.state}] ${task.profile_id} · ${elapsed}s · ${count ?? '—'} 文件 · ${task.task_id}`);
  }

  async findApproval() {
    if (this.approval || this.readingApproval || this.stopped) return;
    const pending = [...this.tasks.values()].flatMap((task) => task.pending_requests);
    if (!pending.length) return;
    this.readingApproval = true;
    try {
      for (const item of pending) {
        const request = await this.local.api<Approval>('/api/v1/requests/' + item.pending_request_id);
        if (
          request.state !== 'pending' ||
          Date.parse(request.expires_at) <= Date.now() ||
          !this.tasks
            .get(request.task_id)
            ?.pending_requests.some((item) => item.pending_request_id === request.pending_request_id)
        )
          continue;
        this.approval = request;
        if (this.change) {
          this.change();
          return;
        }
        this.print(requestDetails(request));
        if (request.kind === 'user_question') {
          this.print('输入答案。多个问题按顺序用 | 分隔。用 /why 先问主控。');
        } else {
          this.print(
            (request.allowed_choices.includes('accept_once') ? '[y 允许一次] ' : '') +
              '[n 拒绝] [c 取消任务] [/why 解释]',
          );
        }
        return;
      }
    } catch {
      /* The worker may have already resolved the request. */
    } finally {
      this.readingApproval = false;
    }
  }

  async answer(request: Approval, line: string, responses?: string[], cancel = false) {
    let input: Contracts['DecisionRequest'];
    if (this.approval !== request) throw new Error('请求已更新，请重新查看。');
    const fields = {
      expected_revision: request.revision,
      operation_hash: request.operation_hash,
      decision_id: randomUUID(),
    };
    if (cancel) input = { ...fields, kind: 'task_cancellation', decision: 'cancel_task' };
    else if (request.kind === 'user_question') {
      const values =
        responses ?? (request.questions.length === 1 ? [line] : line.split('|').map((value) => value.trim()));
      if (values.length !== request.questions.length) throw new Error('请按顺序回答每个问题。');
      const answers = Object.fromEntries(
        request.questions.map((question, index) => {
          if (question.answer_kind === 'text')
            return [question.question_id, { kind: 'text' as const, value: values[index] }];
          const choice = question.choices?.[Number(values[index]) - 1];
          if (!choice) throw new Error('请选择有效编号。');
          return [question.question_id, { kind: 'single_choice' as const, choice_id: choice.choice_id }];
        }),
      ) as Extract<Contracts['DecisionRequest'], { kind: 'question_answer' }>['answers'];
      input = { ...fields, kind: 'question_answer', answers };
    } else if (line === 'n') input = { ...fields, kind: 'approval_denial', decision: 'deny' };
    else if (line === 'c') input = { ...fields, kind: 'task_cancellation', decision: 'cancel_task' };
    else if (line === 'y' && request.allowed_choices.includes('accept_once')) {
      input =
        request.kind === 'permission_grant'
          ? {
              ...fields,
              kind: 'permissions_approval',
              decision: 'accept_once',
              approved_permissions: request.requested_permissions,
            }
          : { ...fields, kind: 'operation_approval', decision: 'accept_once' };
    } else throw new Error('请选择上面列出的选项。');
    const path = '/api/v1/requests/' + request.pending_request_id;
    const payload = JSON.stringify([path, { ...input, decision_id: undefined }]);
    const sameAttempt = this.decision?.payload === payload;
    if (sameAttempt) {
      const fresh = await this.local.api<Approval>(path);
      if (
        fresh.state !== 'pending' ||
        fresh.revision !== request.revision ||
        fresh.operation_hash !== request.operation_hash
      ) {
        if (this.approval === request) this.approval = fresh.state === 'pending' ? fresh : undefined;
        this.change?.();
        if (fresh.decision?.decision_id === this.decision!.id) {
          this.print('已提交决定。');
          return;
        }
        throw new Error('请求已更新，请重新查看。');
      }
    }
    const decisionId = sameAttempt ? this.decision!.id : input.decision_id;
    input.decision_id = decisionId;
    this.decision = { payload, id: decisionId };
    try {
      await this.local.api(path + '/decision', input);
    } catch (error) {
      const fresh = await this.local.api<Approval>(path).catch(() => undefined);
      if (this.approval === request && fresh) {
        if (fresh.state !== 'pending' || Date.parse(fresh.expires_at) <= Date.now()) this.approval = undefined;
        else if (fresh.revision !== request.revision || fresh.operation_hash !== request.operation_hash)
          this.approval = fresh;
        this.change?.();
      }
      if (fresh?.decision?.decision_id !== decisionId) throw error;
    }
    this.decision = undefined;
    if (this.approval === request) this.approval = undefined;
    this.print('已提交决定。');
  }

  choose(command: string, options: Option[], current?: string) {
    if (!options.length) {
      this.print('暂无可选项。');
      return;
    }
    this.picker = {
      command,
      options,
      selected: Math.max(
        0,
        options.findIndex((o) => o.id === current),
      ),
    };
    this.change?.();
  }

  modelList(chat: MainSessionDetail) {
    this.models = chat.models;
    if (this.change) return this.choose('/model', this.models, chat.profile.model);
    this.print(
      this.models.map((model, index) => `${index + 1}. ${model.label} · ${model.id}`).join('\n') ||
        '运行时未公布模型。',
    );
    if (this.models.length) this.print('用 /model <编号或 ID> 切换。');
  }

  taskId(arg: string) {
    if (arg) return arg;
    const task = [...this.tasks.values()].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (!task) throw new Error('暂无任务。');
    return task.task_id;
  }

  async diff(id: string) {
    const task = await this.local.api<Task>('/api/v1/tasks/' + id);
    const artifact = task.artifacts.find((item) => item.kind === 'diff');
    if (!artifact) throw new Error('暂无可用 Diff。');
    const bytes: Buffer[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page: Contracts['ArtifactSlice'] = await this.local.api(
        '/api/v1/artifacts/' + artifact.artifact_id + '?offset_bytes=' + offset,
      );
      bytes.push(Buffer.from(page.data_base64, 'base64'));
      offset = page.next_offset_bytes;
    }
    const patch = clean(Buffer.concat(bytes).toString('utf8'));
    this.print(patch, 'diff');
  }

  async send(input: string, options: { resume_task_id?: string; mode?: 'execute' | 'read' } = {}) {
    if (!this.chat) await this.newSession();
    if (!this.chat || this.picker) throw new Error('请先选择主控模型或会话。');
    if (this.change && this.chat.turns.some((turn) => turn.state === 'running')) throw new Error('主控回答中');
    const session = this.chat;
    const turnId = randomUUID();
    const accepted = await this.local.api<MainSessionDetail>(this.sessionPath + '/turn', {
      turn_id: turnId,
      input,
      ...options,
    });
    if (
      this.change &&
      this.chat?.session_id === session.session_id &&
      !this.chat.turns.some((turn) => turn.turn_id === turnId)
    ) {
      this.showChat(accepted);
    }
  }

  async explainApproval(question: string, request = this.approval) {
    if (!request || this.approval !== request) throw new Error('当前审批已变更。');
    await this.local.api(this.sessionPath + '/explain-approval', {
      request_id: request.pending_request_id,
      question,
    });
  }

  async line(line: string) {
    if (!line.startsWith('/')) {
      if (this.discard) {
        const task = this.discard;
        this.discard = undefined;
        if (line === 'y') {
          await this.local.api('/api/v1/tasks/' + task + '/discard', { confirm_removal: true });
          this.print('候选工作区已清理。');
        }
        return;
      }
      if (!this.change && this.approval) {
        if (this.approval.kind === 'user_question' || ['y', 'n', 'c'].includes(line))
          return this.answer(this.approval, line);
        return this.explainApproval(line);
      }
      if (!this.change && this.recent && /^\d+$/.test(line)) {
        const project = this.recent[Number(line) - 1];
        if (project) return this.open(project.root);
      }
      return this.send(line);
    }
    const [command, ...rest] = line.split(' ');
    const arg = rest.join(' ').trim();
    if (command === '/project') return arg ? this.open(arg) : this.projects();
    if (command === '/web') {
      const { url } = await this.local.api<{ url: string }>('/console/link', {});
      const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' });
      child.on('error', () => this.print('无法打开浏览器。'));
      child.unref();
      return;
    }
    if (command === '/help') {
      this.print(commands.map((c) => c + '  ' + commandHelp[c]).join('\n'));
      return;
    }
    if (!this.project) throw new Error('先用 /project 打开项目。');
    const projectQuery = qp('project_id', this.project.id);
    switch (command) {
      case '/why':
        return this.explainApproval(arg || '请解释这条请求。');
      case '/run':
      case '/read':
        if (!arg) throw new Error('请输入本轮的任务或问题。');
        return this.send(arg, { mode: command === '/run' ? 'execute' : 'read' });
      case '/new':
        await this.newSession(arg || undefined);
        this.status();
        return;
      case '/sessions':
        this.sessions = await this.local.api<MainSessionView[]>('/api/v1/sessions' + projectQuery);
        if (this.change)
          return this.choose(
            '/session',
            this.sessions.map((s) => ({
              id: s.session_id,
              label: [s.title, s.profile.model, s.checkout, s.session_id].join(' · '),
            })),
            this.chat?.session_id,
          );
        this.print(
          this.sessions
            .map(
              (session, index) =>
                `${index + 1}. ${session.title} · ${session.profile.model} · ${session.session_id}`,
            )
            .join('\n'),
        );
        return;
      case '/session': {
        const id = this.sessions[Number(arg) - 1]?.session_id ?? arg;
        const session = this.sessions.find((item) => item.session_id === id);
        if (!session) throw new Error('先用 /sessions 查看项目主会话。');
        if (session.checkout && session.checkout !== this.project.root) {
          this.project = await this.local.api('/api/v1/projects', { path: session.checkout });
        }
        await this.attach(id);
        this.status();
        return;
      }
      case '/model': {
        const chat = await this.local.api<MainSessionDetail>(this.sessionPath + '/models');
        if (!arg) {
          this.modelList(chat);
          return;
        }
        const model = (this.models[Number(arg) - 1] ?? chat.models.find((item) => item.id === arg))?.id;
        if (!model) throw new Error('用 /model 查看可用模型。');
        this.chat = await this.local.api(this.sessionPath + '/profile', { profile_id: chat.profile.id, model });
        this.status();
        return;
      }
      case '/worker':
      case '/refresh': {
        if (command === '/refresh') await this.local.api('/api/v1/model-catalog', {});
        this.workers = (
          await this.local.api<Contracts['ProfileList']>('/api/v1/profiles' + projectQuery)
        ).profiles;
        if (command === '/worker' && !arg && this.change)
          return this.choose(
            '/worker',
            this.workers.map((w) => ({
              id: w.profile_id,
              label: [w.profile_id, w.model.id, w.availability.reason ?? w.availability.status].join(' · '),
              disabled:
                w.availability.status !== 'available' ||
                !this.chat?.profile.worker_profiles.includes(w.profile_id),
            })),
            this.chat?.default_worker,
          );
        if (command === '/worker' && arg) {
          this.chat = await this.local.api(this.sessionPath + '/preferences', { worker: arg });
          this.status();
        } else
          this.print(
            this.workers
              .map(
                (item) =>
                  `${item.profile_id} · ${item.model.id} · ${item.availability.reason ?? item.availability.status}`,
              )
              .join('\n'),
          );
        return;
      }
      case '/base':
        if (!arg && this.change)
          return this.choose(
            '/base',
            [
              { id: 'snapshot', label: 'snapshot · 下轮包含当前工作区修改' },
              { id: 'head', label: 'head · 下轮使用提交基线' },
            ],
            this.chat?.base_mode,
          );
        if (arg !== 'head' && arg !== 'snapshot') throw new Error('用 /base head 或 /base snapshot。');
        this.chat = await this.local.api(this.sessionPath + '/preferences', { base: arg });
        this.status();
        return;
      case '/tasks': {
        const page = await this.local.api<Contracts['TaskList']>('/api/v1/tasks' + projectQuery);
        for (const task of page.tasks) this.observeTask(task);
        const states = await Promise.all(
          page.tasks.slice(0, 20).map((task) =>
            this.local
              .api<Workspace>('/api/v1/tasks/' + task.task_id + '/workspace')
              .then((workspace) => workspace.application?.state)
              .catch(() => undefined),
          ),
        );
        this.print(
          page.tasks
            .slice(0, 20)
            .map(
              (task, index) =>
                `${task.task_id} · ${task.profile_id} · ${task.state}${states[index] ? ' · ' + states[index] : ''} · ${task.summary}`,
            )
            .join('\n') || '暂无任务。',
        );
        return;
      }
      case '/worktrees': {
        const rows = await this.local.api<{ task_id: string; state: string; managed_path: string }[]>(
          '/api/v1/workspaces' + projectQuery,
        );
        this.print(
          rows.map((row) => `${row.task_id} · ${row.state} · ${row.managed_path}`).join('\n') ||
            '暂无保留工作区。',
        );
        return;
      }
      case '/diff':
        return this.diff(this.taskId(arg));
      case '/apply': {
        const result = await this.local.api<{ state: string; cleanup: string | null }>(
          '/api/v1/tasks/' + this.taskId(arg) + '/apply',
          { checkout: this.project.root },
        );
        this.print(result.state === 'already_applied' ? '已应用过。' : '已应用增量补丁。');
        if (result.cleanup) this.print(result.cleanup);
        return;
      }
      case '/discard': {
        const id = this.taskId(arg);
        if (this.change) {
          const { workspace } = await this.local.api<Workspace>('/api/v1/tasks/' + id + '/workspace');
          if (workspace?.state !== 'retained') throw new Error('当前无可清理的候选工作区。');
          this.discardPath = workspace.managed_path;
          this.discard = id;
          this.change();
          return;
        }
        this.discard = id;
        this.print(`删除候选工作区 ${this.discard}？按 y 确认。`);
        return;
      }
      case '/resolve-apply': {
        const [id, state] = arg.split(' ');
        if (!id || !['applied', 'unapplied'].includes(state))
          throw new Error('核对文件后，输入 /resolve-apply <任务 ID> applied 或 unapplied。');
        await this.local.api('/api/v1/tasks/' + id + '/resolve-application', { applied: state === 'applied' });
        this.print('已记录应用状态。');
        return;
      }
      case '/resume': {
        const [id, ...words] = rest;
        if (!id || !words.join(' ').trim()) throw new Error('用 /resume <任务 ID> <续做说明>。');
        return this.send('请继续任务 ' + id + ' 并派活实现。\n' + words.join(' '), { resume_task_id: id });
      }
      case '/cancel': {
        const id = this.taskId(arg);
        if (terminal.has(this.tasks.get(id)?.state ?? '')) throw new Error('任务已结束。');
        await this.local.api('/api/v1/tasks/' + id + '/cancel', { command_id: randomUUID() });
        return;
      }
      case '/stop':
        await this.local.api(this.sessionPath + '/interrupt', {});
        return;
      default:
        this.print('用 /help 查看可用命令。');
    }
  }
}
