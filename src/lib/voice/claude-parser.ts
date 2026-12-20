/**
 * Haiku-backed parser. One forced tool call per utterance, no thinking
 * (a forced tool call skips it on Haiku 5.5), small prompt. Throws on any
 * failure; the route catches and falls back to the local parser.
 */
import Anthropic from '@anthropic-ai/sdk';

import { VOICE_MODEL } from './config';
import { unglueFor } from './numbers';
import { buildUserMessage, dropEchoedSets, LOG_DRAFT_TOOL, SYSTEM_PROMPT, toolOutputToDraft } from './prompt';
import type { VoiceContext, VoiceDraft } from './types';
import { repairFalseAmbiguity } from './workout-local-parser';
import { parseWorkoutWithClaude, type ClaudeWorkoutResult, type WorkoutParse, type WorkoutParseContext } from './workout-parse';

export type ClaudeParseResult = {
  draft: VoiceDraft;
  usage: { inputTokens: number; outputTokens: number };
};

let cached: Anthropic | null = null;
function client(): Anthropic {
  // 25s total budget (long lists take longer): past that a client mid-set will not wait,
  // and the local parser is a fine answer if Claude is slow.
  cached ??= new Anthropic({ timeout: 25_000, maxRetries: 1 });
  return cached;
}

export function claudeAvailable(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

export async function parseWithClaude(
  transcript: string,
  ctx: VoiceContext,
  draft?: VoiceDraft | null,
  anthropic: Pick<Anthropic, 'messages'> = client(),
): Promise<ClaudeParseResult> {
  const response = await anthropic.messages.create({
    model: VOICE_MODEL,
    max_tokens: 4096, // room for long lists of sets in one go
    output_config: { effort: 'low' },
    system: SYSTEM_PROMPT,
    tools: [{ ...LOG_DRAFT_TOOL, strict: true }],
    tool_choice: { type: 'tool', name: LOG_DRAFT_TOOL.name },
    messages: [{ role: 'user', content: buildUserMessage(ctx, unglueFor(transcript), draft) }],
  });

  if (response.stop_reason === 'refusal') throw new Error('voice parse refused');
  const block = response.content.find(
    (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use' && b.name === LOG_DRAFT_TOOL.name,
  );
  if (!block) throw new Error(`voice parse: no tool call (stop_reason ${response.stop_reason})`);

  return {
    draft: dropEchoedSets(toolOutputToDraft(block.input, ctx), ctx, draft),
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    },
  };
}

/**
 * Whole-workout parse (workout-parse.ts) on the shared client, plus the
 * deterministic false-ambiguity repair. Throws on failure.
 */
export async function parseWorkoutVoice(
  transcript: string,
  ctx: WorkoutParseContext,
  draft?: WorkoutParse | null,
  anthropic: Pick<Anthropic, 'messages'> = client(),
): Promise<ClaudeWorkoutResult> {
  const r = await parseWorkoutWithClaude(transcript, ctx, anthropic, draft);
  return { ...r, parse: repairFalseAmbiguity(r.parse, ctx) };
}
