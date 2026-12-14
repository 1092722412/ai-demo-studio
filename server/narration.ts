// 同一步的结果旁白等待真实验证和起步讲解结束，标注仍使用实测时刻。
export function scheduleNarration<T extends { anchor: 'start' | 'verified' }>(
  lines: T[], started: number, verified: number, durationMs: (line: T) => number,
) {
  const clips: { line: T; startMs: number; endMs: number }[] = [];
  let cursor = started;
  for (const anchor of ['start', 'verified'] as const) {
    if (anchor === 'verified') cursor = Math.max(cursor, verified);
    for (const line of lines) {
      if (line.anchor !== anchor) continue;
      const startMs = cursor;
      cursor += durationMs(line);
      clips.push({ line, startMs, endMs: cursor });
    }
  }
  return { clips, endMs: cursor };
}
