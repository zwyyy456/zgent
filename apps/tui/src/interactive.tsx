import { ApprovalCard } from './approval.tsx';
import { layout } from './layout.ts';
import { WorkerBar, HistoryItem } from './panels.tsx';
import { commandHelp } from './commands.ts';
import { useEffect, useReducer, useRef, useState } from 'react';
import { Box, Static, Text, render, useApp, useInput, usePaste, useWindowSize } from 'ink';
import { Tui, clean, complete, terminal } from './store.ts';
import { edit, empty, paste, visibleDraft } from './editor.ts';

function useZgentStore(store: Tui, path?: string) {
  const [, update] = useReducer((n) => n + 1, 0);
  const [ready, setReady] = useState(false);
  const { exit } = useApp();
  useEffect(() => {
    store.change = update;
    void store.start(path).then(
      () => setReady(true),
      (error) => exit(error),
    );
    return () => {
      store.stop();
    };
  }, [store, path, exit]);
  return ready;
}

function App({ store, path }: { store: Tui; path?: string }) {
  const ready = useZgentStore(store, path);
  const { exit } = useApp(),
    { rows, columns } = useWindowSize();
  const [draft, setDraft] = useState(empty);
  const [slash, setSlash] = useState(false);
  const [focused, focus] = useState('');
  const [selection, select] = useState<number>();
  const [hint, notify] = useState('');
  const pending = useRef(false);
  const recall = useRef({ lines: [] as string[], position: 0, draft: empty });
  const request = store.approval;
  const approval = request && focused === request.pending_request_id ? request : undefined;
  const current = draft,
    update = setDraft;
  const turn = store.chat?.turns.find((t) => t.state === 'running');
  const picker = store.picker;
  const writingWhy = /^\/why(?: |$)/.test(draft.text);
  const whyRequest = useRef(request);
  useEffect(() => {
    if (writingWhy) whyRequest.current = store.approval;
  }, [writingWhy, store]);
  const matches =
    slash && /^\/[^\s]*$/.test(draft.text) ? Object.keys(commandHelp).filter((c) => c.startsWith(draft.text)) : [];
  const index = Math.min(
    selection ?? picker?.selected ?? 0,
    Math.max(0, (picker?.options.length ?? matches.length) - 1),
  );
  const closeMenu = () => {
    store.picker = undefined;
    select(undefined);
    setSlash(false);
    store.change?.();
  };
  const discard = store.discard;
  useEffect(() => {
    if (!approval) focus('');
  }, [approval]);
  function perform(action: () => Promise<void>, done?: () => void) {
    if (pending.current) return;
    pending.current = true;
    notify('');
    void action()
      .then(done)
      .catch((error) => notify(error.message))
      .finally(() => {
        pending.current = false;
        store.change?.();
      });
  }
  usePaste((text) => {
    if (!picker && !approval && !discard) {
      setSlash(false);
      update((d) => paste(d, clean(text.replace(/\r\n?/g, '\n'))));
    }
  });
  useInput((input, key) => {
    if (approval) return;
    if (key.ctrl && input === 'c') {
      if (turn) perform(() => store.line('/stop'));
      else if (current.text) update(empty);
      else exit();
      return;
    }
    if (key.escape) {
      if (discard) {
        store.discard = undefined;
        store.change?.();
      } else if (picker || matches.length) closeMenu();
      else if (turn) perform(() => store.line('/stop'));
      return;
    }
    if (!ready) return;
    if (discard) {
      if (input === 'y') perform(() => store.line('y'));
      else if (input === 'n' || key.return) {
        store.discard = undefined;
        store.change?.();
      }
      return;
    }
    if (picker) {
      if (key.upArrow) select(Math.max(0, index - 1));
      if (key.downArrow) select(Math.min(picker.options.length - 1, index + 1));
      const item = picker.options[index];
      if (key.return && item && !item.disabled && !(turn && picker.command === '/model'))
        perform(
          () => store.line(picker.command + ' ' + item.id),
          () => {
            if (store.picker === picker) closeMenu();
            else select(undefined);
          },
        );
      return;
    }
    if (matches.length && (key.upArrow || key.downArrow)) {
      select(Math.max(0, Math.min(matches.length - 1, index + (key.upArrow ? -1 : 1))));
      return;
    }
    if (
      matches.length &&
      (key.tab || (key.return && (selection !== undefined || !matches.includes(draft.text))))
    ) {
      update(edit(empty, matches[index]!));
      closeMenu();
      return;
    }
    if (key.ctrl && input === 'p') {
      select(undefined);
      setSlash(false);
      perform(() => store.line('/model'));
      return;
    }
    if (key.tab) {
      if (request && !current.text.startsWith('/project ')) {
        focus(request.pending_request_id);
        setSlash(false);
      } else {
        const [matches] = complete(current.text);
        if (matches.length === 1) update(edit(empty, matches[0]!));
        else if (matches.length) store.print(matches.join('  '));
      }
      return;
    }
    if (key.upArrow || key.downArrow) {
      setSlash(false);
      const history = recall.current;
      if (!history.lines.length) return;
      if (history.position === history.lines.length) history.draft = draft;
      history.position = Math.max(0, Math.min(history.lines.length, history.position + (key.upArrow ? -1 : 1)));
      const line = history.lines[history.position];
      setDraft(line === undefined ? history.draft : edit(empty, line));
      return;
    }
    if (key.return && !key.shift) {
      const line = current.text.trimStart().startsWith('/') ? current.text.trim() : current.text;
      if (!line.trim()) return;
      setSlash(false);
      select(undefined);
      if (line === '/quit') {
        exit();
        return;
      }
      perform(
        async () => {
          if (writingWhy) {
            if (!whyRequest.current) throw new Error('没有选中的请求。');
            await store.explainApproval(line.slice(4).trim() || '请解释这条请求。', whyRequest.current);
          } else await store.line(line);
        },
        () => {
          recall.current.lines.push(line);
          recall.current.position = recall.current.lines.length;
          update((value) => (value === current ? empty : value));
        },
      );
      return;
    }
    if (key.backspace || key.delete || (input && !key.ctrl && !key.meta)) {
      setSlash(true);
      select(undefined);
    }
    if (key.home || key.end) update((d) => edit(d, '', key.home ? -Infinity : Infinity));
    else if (key.backspace || key.delete) update((d) => edit(d, '', key.backspace ? -1 : 1, true));
    else if (key.leftArrow || key.rightArrow) update((d) => edit(d, '', key.leftArrow ? -1 : 1));
    else if (key.return || (key.ctrl && input === 'j')) update((d) => edit(d, '\n'));
    else if (input && !key.ctrl && !key.meta) update((d) => edit(d, clean(input)));
  });

  const editor = visibleDraft(current, Math.max(1, columns - 2), Math.max(1, Math.min(4, rows - 5)));
  const active = [...store.tasks.values()]
    .filter((t) => !terminal.has(t.state))
    .sort((a, b) => b.pending_requests.length - a.pending_requests.length);
  const options =
    picker?.options ?? matches.map((id) => ({ id, label: id + '  ' + commandHelp[id], disabled: false }));
  const requested = discard
    ? 4
    : approval
      ? 8
      : options.length
        ? Math.min(7, options.length + 1)
        : Number(!!request);
  const { panelRows, workerRows, hintRows, liveRows } = layout(
    rows,
    columns,
    editor.length,
    requested,
    active.length,
    !!hint,
  );
  const menuRows = Math.max(0, panelRows - 1);
  const first = Math.max(0, index - menuRows + 1);
  const status = [
    turn ? '回答中 · Esc 停止主控回答' : 'Ctrl+P 模型',
    store.project && store.project.root + ' (' + store.project.branch + ')',
    store.chat?.profile.model,
    store.chat?.default_worker,
    store.chat?.base_mode,
  ]
    .filter(Boolean)
    .join(' · ');
  const queued = [...store.tasks.values()].reduce((n, t) => n + t.pending_requests.length, 0);
  return (
    <>
      <Static items={store.history}>{(item, i) => <HistoryItem key={i} {...item} />}</Static>
      {turn && liveRows > 0 && (
        <Box maxHeight={liveRows} flexDirection="column" justifyContent="flex-end" overflow="hidden">
          <Box flexShrink={0}>
            <Text>{clean(turn.output.slice(-columns * liveRows * 4)) || '主控回答中…'}</Text>
          </Box>
        </Box>
      )}
      {workerRows > 0 && <WorkerBar tasks={active} counts={store.counts} rows={workerRows} columns={columns} />}
      {discard ? (
        <Box maxHeight={panelRows} flexDirection="column" overflow="hidden">
          <Text wrap="truncate">清理候选 {discard}</Text>
          <Text wrap="truncate-middle">{clean(store.discardPath ?? '')}</Text>
          <Text>Enter/n 取消 · y 清理</Text>
        </Box>
      ) : approval ? (
        <ApprovalCard
          key={approval.pending_request_id + ':' + approval.revision}
          store={store}
          request={approval}
          rows={panelRows}
          columns={columns}
          close={() => focus('')}
          perform={perform}
        />
      ) : options.length ? (
        <Box flexDirection="column">
          <Text wrap="truncate">
            {picker
              ? turn && picker.command === '/model'
                ? '模型 · 回答结束后可切换'
                : picker.command + ' ↑↓ 选择 · Esc 返回'
              : '命令 · Tab 补全'}
          </Text>
          {options.slice(first, first + menuRows).map((o, i) => (
            <Text key={o.id} wrap="truncate" inverse={first + i === index} dimColor={o.disabled}>
              {clean(o.label)}
            </Text>
          ))}
        </Box>
      ) : (
        request && (
          <Text wrap="truncate" color="yellow">
            {queued} 待处理 · Tab 进入 · {request.task_id} ·{' '}
            {clean(store.tasks.get(request.task_id)?.profile_id ?? '')} · {clean(request.summary)}
          </Text>
        )
      )}
      {hintRows > 0 && (
        <Text wrap="truncate" color="yellow">
          {clean(hint)}
        </Text>
      )}
      {editor.map((r, i) => (
        <Text key={i}>
          {i === 0 ? '❯ ' : '  '}
          {r.before}
          <Text inverse={!picker && !approval && !discard}>{r.cursor}</Text>
          {r.after}
        </Text>
      ))}
      <Text dimColor wrap="truncate">
        {clean(status || '正在连接…')}
      </Text>
    </>
  );
}

export async function interactive(path?: string) {
  const instance = render(<App store={new Tui()} path={path} />, {
    exitOnCtrlC: false,
    kittyKeyboard: { mode: 'auto' },
  });
  await instance.waitUntilExit();
}
