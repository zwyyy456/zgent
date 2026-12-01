import { useState } from 'react';
import { Box, Text, useInput, usePaste } from 'ink';
import stringWidth from 'string-width';
import { Tui, clean, requestDetails } from './store.ts';
import { edit, empty, visibleDraft } from './editor.ts';

type Request = NonNullable<Tui['approval']>;
export function ApprovalCard({
  store,
  request,
  rows,
  columns,
  close,
  perform,
}: {
  store: Tui;
  request: Request;
  rows: number;
  columns: number;
  close: () => void;
  perform: (action: () => Promise<void>, done?: () => void) => void;
}) {
  const [mode, setMode] = useState<'actions' | 'why' | 'question'>('actions');
  const [draft, setDraft] = useState(empty);
  const [answers, setAnswers] = useState<string[]>([]);
  const [choice, select] = useState(0),
    [offset, scroll] = useState(0);
  const question = request.kind === 'user_question' ? request.questions[answers.length] : undefined;
  const writing = mode === 'why' || (mode === 'question' && question?.answer_kind === 'text');
  const choices = request.allowed_choices as string[];
  const actions = [
    choices.includes('accept_once') && 'y 允许一次',
    choices.includes('deny') && 'n 拒绝',
    choices.includes('answer') && 'Enter 作答',
    choices.includes('cancel_task') && 'c 取消任务',
    'w 追问',
    'Esc 返回',
  ]
    .filter(Boolean)
    .join(' · ');
  const content =
    mode === 'question' && question
      ? [question.prompt, ...(question.choices ?? []).map((c, i) => (choice === i ? '❯ ' : '  ') + c.label)].join(
          '\n',
        )
      : requestDetails(request);
  const lines: string[] = [];
  for (const line of clean(content).split('\n')) {
    let row = '',
      width = 0;
    for (const char of line) {
      const cells = stringWidth(char);
      if (width && width + cells > columns) {
        lines.push(row);
        row = '';
        width = 0;
      }
      row += char;
      width += cells;
    }
    lines.push(row);
  }
  const bodyRows = Math.max(0, rows - 2 - Number(writing));
  const highlighted = mode === 'question' && !writing ? lines.findIndex((line) => line.startsWith('❯ ')) : -1;
  const start = Math.min(Math.max(offset, highlighted - bodyRows + 1), Math.max(0, lines.length - bodyRows));
  usePaste((text) => {
    if (writing) setDraft((d) => edit(d, clean(text.replace(/\r\n?/g, '\n'))));
  });
  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (store.chat?.turns.some((t) => t.state === 'running')) perform(() => store.line('/stop'));
      else if (draft.text) setDraft(empty);
      else close();
      return;
    }
    if (key.escape || key.tab) {
      if (mode === 'actions') close();
      else {
        setMode('actions');
        setDraft(empty);
        setAnswers([]);
        select(0);
      }
      return;
    }
    if (mode === 'actions') {
      if (key.upArrow || key.downArrow) scroll(Math.max(0, start + (key.upArrow ? -1 : 1)));
      else if (input === 'w') {
        setMode('why');
        setDraft(empty);
      } else if (key.return && question) setMode('question');
      else if (
        (input === 'y' && choices.includes('accept_once')) ||
        (input === 'n' && choices.includes('deny')) ||
        (input === 'c' && choices.includes('cancel_task'))
      )
        perform(() => store.answer(request, input, undefined, input === 'c'), close);
      return;
    }
    if (key.return) {
      if (mode === 'why')
        perform(
          () => store.explainApproval(draft.text.trim() || '请解释这条请求。', request),
          () => setMode('actions'),
        );
      else if (question && request.kind === 'user_question') {
        const value = writing ? draft.text : String(choice + 1);
        if (!value.trim()) return;
        const next = [...answers, value];
        if (next.length === request.questions.length) perform(() => store.answer(request, '', next), close);
        else {
          setAnswers(next);
          setDraft(empty);
          select(0);
          scroll(0);
        }
      }
    } else if (writing) {
      if (key.backspace || key.delete) setDraft((d) => edit(d, '', key.backspace ? -1 : 1, true));
      else if (key.leftArrow || key.rightArrow) setDraft((d) => edit(d, '', key.leftArrow ? -1 : 1));
      else if (input && !key.meta && !key.ctrl) setDraft((d) => edit(d, clean(input)));
    } else if (question?.choices && (key.upArrow || key.downArrow))
      select(Math.max(0, Math.min(question.choices.length - 1, choice + (key.upArrow ? -1 : 1))));
  });
  const row = visibleDraft(draft, Math.max(1, columns - 2), 1)[0]!;
  return (
    <Box flexDirection="column" maxHeight={rows} overflow="hidden">
      <Text color="yellow" wrap="truncate">
        {request.task_id} · {request.kind}
      </Text>
      {lines.slice(start, start + bodyRows).map((l, i) => (
        <Text key={i} wrap="truncate">
          {l || ' '}
        </Text>
      ))}
      {writing && (
        <Text>
          ❯ {row.before}
          <Text inverse>{row.cursor}</Text>
          {row.after}
        </Text>
      )}
      <Text wrap="truncate">
        {mode === 'actions' ? actions : mode === 'why' ? 'Enter 追问 · Esc 返回' : 'Enter 确认答案 · Esc 返回'}
      </Text>
    </Box>
  );
}
