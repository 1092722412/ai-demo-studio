import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { resolveSpeech } from './settings.js';

export type SpeechRenderer = (input: {
  textPath: string; outputPath: string; speech: ReturnType<typeof resolveSpeech>;
  subtitlesPath?: string; signal?: AbortSignal;
}) => Promise<void>;

export class SpeechRenderError extends Error {}

const localCommand = fileURLToPath(new URL(process.platform === 'win32'
  ? '../.runtime/speech/Scripts/edge-tts.exe' : '../.runtime/speech/bin/edge-tts', import.meta.url));

export const renderSpeech: SpeechRenderer = ({ textPath, outputPath, speech, subtitlesPath, signal }) => new Promise((resolve, reject) => {
  const command = process.env.DEMO_STUDIO_EDGE_TTS || (existsSync(localCommand) ? localCommand : 'edge-tts');
  execFile(command, [
    '--file', textPath, '--write-media', outputPath, '--voice', speech.voice,
    '--rate=' + speech.rate, '--pitch=' + speech.pitch, '--volume=' + speech.volume,
    ...(subtitlesPath ? ['--write-subtitles', subtitlesPath] : []),
  ], { windowsHide: true, timeout: 60_000, signal }, (error) => {
    if (!error) return resolve();
    if ('code' in error && error.code === 'ENOENT') {
      return reject(new SpeechRenderError('找不到 edge-tts，请检查工作台语音依赖是否已安装。'));
    }
    reject(new SpeechRenderError('edge-tts 未能完成语音合成，请检查语音服务连接和所选音色。'));
  });
});
