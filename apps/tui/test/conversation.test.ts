import { layout } from '../src/layout.ts';

import assert from 'node:assert/strict';
import test from 'node:test';
import { edit, empty, paste, visibleDraft } from '../src/editor.ts';
import { Tui } from '../src/store.ts';
import type { MainSessionDetail } from '@zgent/contracts';

test('a grapheme occupies one editing position across wraps and pasted lines', () => {
  const pasted = edit(empty, '甲👩‍💻乙\n下');
  const moved = edit(pasted, '', -3);
  assert.equal(edit(moved, '', -1, true).text, '甲乙\n下');
  assert.deepEqual(visibleDraft(moved, 4, 1), [{ before: '', cursor: '乙', after: '' }]);
});

test('session replay commits a final answer once and summarizes a late worker once', () => {
  const store = new Tui();
  store.change = () => {};
  const calls: string[] = [];
  store.local.api = async <T>(path: string) => {
    calls.push(path);
    return {} as T;
  };
  const snapshot: MainSessionDetail = {
    project_id: 'project',
    title: 'chat',
    checkout: null,
    previous_session_id: null,
    updated_at: '2026-01-01',
    runtime_version: null,
    default_worker: 'sol',
    base_mode: 'snapshot',
    models: [],
    notifications: [],
    profile: {
      id: 'main',
      label: 'Main',
      model: 'test',
      runtime: 'antigravity_acp',
      projects: [],
      worker_profiles: ['sol'],
      billing: 'unknown',
    },
    session_id: 'session',
    state: 'ready',
    turns: [
      {
        turn_id: 'turn',
        state: 'completed',
        created_at: '2026-01-01',
        usage: null,
        error: null,
        summary_of: null,
        input: 'question',
        output: 'final',
        completed_at: '2026-01-01',
      },
    ],
    tasks: [
      {
        turn_id: 'turn',
        snapshot: {
          project_id: 'project',
          profile_id: 'sol',
          created_at: '2026-01-01',
          updated_at: '2026-01-02',
          summary: 'done',
          review_state: 'unreviewed',
          artifacts: [],
          artifacts_truncated: false,
          pending_requests_truncated: false,
          task_id: 'task',
          version: 3,
          state: 'succeeded',
          pending_requests: [],
          completed_at: '2026-01-02',
        },
      },
    ],
  };
  const task = snapshot.tasks[0]!.snapshot;
  store.tasks.set(task.task_id, task);
  store.showChat(snapshot);
  store.showChat({ ...snapshot, turns: [] });
  assert.equal(store.chat?.turns.length, 1);
  store.showChat(snapshot);
  store.observeTask({ ...task, version: 2, state: 'running' });
  assert.equal(store.tasks.get(task.task_id)?.state, 'succeeded');
  assert.deepEqual(store.history, [
    { kind: 'text', text: '你 › question' },
    { kind: 'assistant', text: 'final' },
  ]);
  assert.deepEqual(calls, ['/api/v1/sessions/session/summary']);
  store.tasks.set(task.task_id, { ...task, state: 'running', version: 2 });
  store.observeTask(task);
  store.observeTask(task);
  assert.equal(store.history.filter((item) => item.kind === 'task').length, 1);
});

test('multiple paste folds track graphemes while submission keeps the full text', () => {
  const block = '日志\n'.repeat(7) + '末行';
  let draft = paste(edit(paste(empty, block), '甲'), block);
  draft = edit(edit(draft, '', -Infinity), '👩‍💻');
  assert.equal(draft.folds?.length, 2);
  assert.equal(draft.folds?.[0]?.start, 1);
  draft = edit(edit(draft, '', Infinity), '', -1);
  assert.equal(draft.folds?.length, 1);
  assert.equal(edit(draft, 'X').text, '👩‍💻' + block + '甲' + block.slice(0, -1) + 'X行');
});

test('a 40 by 16 terminal reserves one compact worker row beside the focused card', () => {
  const { panelRows, workerRows, hintRows, liveRows } = layout(16, 40, 4, 8, 2, true);
  assert.equal(workerRows, 1);
  assert.equal(panelRows, 8);
  assert.equal(1 + 4 + panelRows + workerRows + hintRows + liveRows, 16);
});

test('a lost decision response keeps the same id and the original request revision', async () => {
  const store = new Tui();
  store.change = () => {};
  const request: NonNullable<Tui['approval']> = {
    kind: 'file_approval',
    pending_request_id: 'r',
    task_id: 'task',
    attempt_id: 'a',
    project_id: 'p',
    revision: 2,
    operation_hash: 'hash',
    state: 'pending',
    created_at: '2026-01-01',
    expires_at: '2099-01-01',
    runtime: 'codex_app_server',
    summary: 'edit',
    provider_request_id: null,
    decision: null,
    delivery_state: 'not_sent',
    operation_preview: 'edit',
    artifact_ids: [],
    allowed_choices: ['accept_once', 'deny'],
  };
  store.approval = request;
  const submitted: unknown[] = [];
  store.local.api = async <T>(_path: string, body?: unknown) => {
    if (!body) return request as T;
    submitted.push(body);
    if (submitted.length === 1) throw new Error('disconnected');
    return {} as T;
  };
  await assert.rejects(store.answer(request, 'y'), /disconnected/);
  await store.answer(request, 'y');
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted[0], submitted[1]);
  assert.equal(store.approval, undefined);
});

test('discard confirmation uses the workspace shown in the preview', async () => {
  const store = new Tui();
  store.change = () => {};
  store.project = { id: 'p', label: 'demo', root: '/demo', branch: 'main' };
  const calls: string[] = [];
  store.local.api = async <T>(path: string) => {
    calls.push(path);
    return { workspace: { state: 'retained', managed_path: '/candidates/A' } } as T;
  };
  await store.line('/discard A');
  assert.equal(store.discardPath, '/candidates/A');
  await store.line('y');
  assert.deepEqual(calls, ['/api/v1/tasks/A/workspace', '/api/v1/tasks/A/discard']);
});
