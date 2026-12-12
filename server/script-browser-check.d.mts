import type { RecordingTarget } from './recording.js';
import type { compileInputs, RehearsalResult } from './scripts.js';

export function checkScriptInBrowser(target: RecordingTarget, input: ReturnType<typeof compileInputs>,
  signal: AbortSignal, onStep?: (stepId: string) => void): Promise<RehearsalResult>;
