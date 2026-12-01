import { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { clean, type HistoryKind, type Tui } from './store.ts';

type Task = NonNullable<ReturnType<Tui['tasks']['get']>>;
export function WorkerBar({
  tasks,
  counts,
  rows,
  columns,
}: {
  tasks: Task[];
  counts: Tui['counts'];
  rows: number;
  columns: number;
}) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const compact = columns < 56 || tasks.length > rows;
  const waiting = tasks.filter((t) => t.pending_requests.length || t.state === 'waiting_input').length;
  const running = tasks.filter((t) => t.state === 'running' && !t.pending_requests.length).length;
  const other = tasks.length - waiting - running;
  return (
    <Box flexDirection="column">
      {tasks.slice(0, compact ? rows - 1 : rows).map((t) => (
        <Text key={t.task_id} wrap="truncate">
          {clean(
            `${t.profile_id} · ${t.state} · ${Math.max(0, Math.floor((now - Date.parse(t.started_at ?? t.created_at)) / 1000))}s · ${counts.get(t.task_id) ?? '—'} 文件 · ${t.task_id}`,
          )}
        </Text>
      ))}
      {compact && (
        <Text wrap="truncate">
          {waiting} 待处理 · {running} 运行中{other ? ` · ${other} 其他` : ''} · /tasks
        </Text>
      )}
    </Box>
  );
}

function inline(text: string) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**'))
      return (
        <Text key={i} bold>
          {part.slice(2, -2)}
        </Text>
      );
    if (part.startsWith('`') && part.endsWith('`') && part.length > 1)
      return (
        <Text key={i} color="cyan">
          {part.slice(1, -1)}
        </Text>
      );
    return part;
  });
}
export function HistoryItem({ kind, text }: { kind: HistoryKind; text: string }) {
  if (kind === 'text' || kind === 'task') return <Text>{text}</Text>;
  let fence = '';
  return (
    <Box flexDirection="column">
      {kind === 'assistant' && <Text bold>主控 ›</Text>}
      {text.split('\n').map((line, i) => {
        if (kind === 'diff') {
          const color = /^(diff --git|index |--- |\+\+\+ |rename |Binary files)/.test(line)
            ? 'yellow'
            : line.startsWith('@@')
              ? 'cyan'
              : line.startsWith('+')
                ? 'green'
                : line.startsWith('-')
                  ? 'red'
                  : undefined;
          return (
            <Text key={i} color={color}>
              {line || ' '}
            </Text>
          );
        }
        const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
        if (marker && (!fence || (marker[1]!.startsWith(fence) && !marker[2]!.trim()))) {
          fence = fence ? '' : marker[1]!;
          return (
            <Text key={i} dimColor>
              {line}
            </Text>
          );
        }
        if (fence)
          return (
            <Text key={i} color="cyan">
              {line || ' '}
            </Text>
          );
        const heading = /^#{1,6}\s+/.exec(line);
        return (
          <Text key={i} bold={!!heading}>
            {inline(line.replace(/^#{1,6}\s+/, '').replace(/^(\s*)[-*] /, '$1• ') || ' ')}
          </Text>
        );
      })}
    </Box>
  );
}
