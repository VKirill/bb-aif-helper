import { gateResultSchema, type GateResult } from '../model.ts';

const allowed: Record<GateResult['gate'], readonly string[]> = {
  verify: ['/aif-fix', '/aif-rules', '/aif-architecture', '/aif-roadmap', '/aif-commit', '/aif-verify'],
  review: ['/aif-fix', '/aif-rules', '/aif-architecture', '/aif-roadmap', '/aif-commit', '/aif-review'],
  security: ['/aif-fix', '/aif-security-checklist'],
  rules: ['/aif-rules', '/aif-fix', '/aif-rules-check', '/aif-mode'],
};
export const blockedByGate = (id: string, gate: GateResult | null, warning?: string | null) => !!(gate?.blocking || warning)
  && ['aif-commit', 'aif-done', 'aif-archive', 'aif-implement'].includes(id);

/** Normalize a human-readable string blocker to the canonical object shape. */
export function normalizeGateBlocker(blocker: unknown, index: number): unknown {
  if (typeof blocker !== 'string') return blocker;
  const trimmed = blocker.trim();
  const label = trimmed.match(/^([\w.-]{1,200}):\s*/);
  if (label) return { id: label[1], severity: 'error', summary: trimmed.slice(label[0].length).trim() };
  if (/^[\w.-]{1,100}$/.test(trimmed)) return { id: trimmed, severity: 'error', summary: trimmed };
  return { id: `blocker-${index + 1}`, severity: 'error', summary: trimmed };
}

/** Share fence boundaries between QA files and replies, including an unfinished last result. */
export function scanGateFences(text: string) {
  const lines = text.slice(0, 1024 * 1024).split(/\r?\n/);
  const prose: string[] = [];
  let fence: { char: string; size: number; gate: boolean } | null = null;
  let last: { body: string[]; end: number; closed: boolean; proseEnd: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.size) {
        if (fence.gate) { last!.closed = true; last!.end = i; }
        else prose.push(line);
        fence = null;
      } else if (fence.gate) last!.body.push(line);
      else prose.push(line);
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
    if (open) {
      const isGate = open[1] === '```' && open[2].trim() === 'aif-gate-result';
      fence = { char: open[1][0], size: open[1].length, gate: isGate };
      if (isGate) last = { body: [], end: -1, closed: false, proseEnd: prose.length };
      else prose.push(line);
    } else prose.push(line);
  }
  return { lines, prose, last };
}

/** Parse the last real, terminal gate fence. Quoted/nested examples are not results. */
export function parseReplyGate(text: string): { gate: GateResult | null; error: string | null; warning: string | null; prose: string } {
  const { lines, prose, last } = scanGateFences(text);
  const result = (gate: GateResult | null, error: string | null, warning: string | null = null) => ({ gate, error, warning,
    prose: (last ? prose.slice(0, last.proseEnd) : prose).join('\n') });
  if (!last) return result(null, null);
  if (text.length > 1024 * 1024) return result(null, 'Ответ с gate превышает лимит 1 MiB.');
  if (!last.closed) return result(null, 'Последний блок aif-gate-result не закрыт.');
  let value: unknown;
  try { value = JSON.parse(last.body.join('\n')); }
  catch { return result(null, 'Последний блок aif-gate-result содержит некорректный JSON.'); }
  // Some agents emit human-readable blocker strings. Adapt only that input
  // shape; keep one canonical object contract for RPC, history and rendering.
  if (value && typeof value === 'object' && 'blockers' in value && Array.isArray(value.blockers)) {
    value = { ...value, blockers: value.blockers.map(normalizeGateBlocker) };
  }
  const parsed = gateResultSchema.safeParse(value);
  if (!parsed.success) return result(null, 'Gate не соответствует схеме v1: проверьте gate, status, blockers и suggested_next.');
  const gate = parsed.data;
  if (gate.status === 'warn' && !gate.blocking && gate.blockers.length && gate.blockers.every(item => item.severity === 'warning')) {
    return result(gate, 'Для неблокирующего WARN укажите "blockers": [] и перенесите предупреждения в текст перед JSON.');
  }
  if (gate.blocking !== (gate.status === 'fail') || (gate.status === 'fail' ? !gate.blockers.length : !!gate.blockers.length)) {
    return result(gate, 'Противоречивые status, blocking и blockers. Следующий шаг не подтверждён.');
  }
  const next = gate.suggested_next?.command;
  const passCommitSuggestion = (gate.gate === 'verify' || gate.gate === 'review')
    && next?.replace(/^\$/, '/') === '/aif-commit';
  if (gate.status === 'pass' && next != null && !passCommitSuggestion) return result(gate, 'При PASS suggested_next.command должен быть null; следующий шаг указывается в тексте ответа.');
  // Codex emits $skill, other runtimes /skill. Normalize only for validation;
  // retain the original gate data and all gate-specific restrictions.
  if (next && (!allowed[gate.gate].includes(next.replace(/^\$/, '/')) || blockedByGate(next.slice(1), gate))) {
    return result(gate, 'suggested_next.command недопустим для этого gate или обходит блокирующие проблемы.');
  }
  const warning = lines.slice(last.end + 1).join('\n').trim()
    ? 'После gate есть дополнительный текст. Gate должен завершать ответ; команды после него не считаются handoff.' : null;
  return result(gate, null, warning);
}
