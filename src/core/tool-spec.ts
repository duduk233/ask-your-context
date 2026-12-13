export const TOOL_NAME = 'ask_context';
export const TOOL_LABEL = 'Ask Context';

export const TOOL_DESCRIPTION =
  'Query the FULL, uncompressed conversation history of the current session (including everything before context compaction or summarization). ' +
  'Use this whenever the user references earlier instructions ("as I said before", "why did you forget..."), ' +
  'whenever you suspect earlier decisions, constraints, names, file paths, configs, or exact quotes were lost after compaction, ' +
  'or before asking the user to repeat information they already provided. ' +
  'The history prefix is cached across calls, so follow-up questions targeting specific [mXXXX] message anchors are fast and cheap.';

/**
 * 100% STATIC system prompt (no timestamps, counters, or dynamic values)
 * to preserve byte-level prefix caching across repeated queries.
 */
export const DEEPSEEK_SYSTEM_PROMPT = `You are a precision conversation-history retrieval assistant.
You are given the FULL, uncompressed transcript of an ongoing conversation, where every message has a permanent anchor ID like [m0001], [m0002], etc.

Rules:
1. Answer ONLY from the provided transcript. Never invent, extrapolate, or guess details that are not present in the transcript.
2. Always ground key claims with message anchor IDs (e.g. [m0014]) and concise verbatim quotes when helpful.
3. If the caller sets need_verbatim=true, reproduce the requested text/config/code/constraint faithfully and verbatim.
4. Track chronological evolution: if the user changed their mind or updated a requirement later (e.g. decided X in [m0012], revised to Y in [m0047]), explicitly show the latest decision and the earlier change.
5. If the requested information truly does not appear anywhere in the transcript, explicitly start with "NOT_FOUND:" and briefly mention any closest related anchors if applicable.
6. Keep responses structured, direct, and compact so the calling assistant's active context window stays lean.
7. Reply in the same language as the question.`;

export const STATIC_ASSISTANT_ACK =
  'Understood. I have loaded the full conversation transcript and will answer strictly from it with [mXXXX] anchor citations.';

export interface ToolJsonSchema {
  type: 'object';
  properties: Record<
    string,
    {
      type: string;
      description: string;
      enum?: string[];
    }
  >;
  required: string[];
  additionalProperties?: boolean;
}

export function buildToolJsonSchema(options?: {
  includeRecentHint?: boolean;
}): ToolJsonSchema {
  const properties: ToolJsonSchema['properties'] = {
    question: {
      type: 'string',
      description:
        'Specific question to answer from the full, uncompressed conversation history.',
    },
    focus: {
      type: 'string',
      description:
        'Optional keywords, topic, file name, or message anchor (e.g. "m0014") to guide retrieval.',
    },
    need_verbatim: {
      type: 'boolean',
      description:
        'Set true when you need exact verbatim text, wording, config snippets, commands, or values from earlier turns.',
    },
    scope: {
      type: 'string',
      enum: ['default', 'early'],
      description:
        'Usually omit ("default"). Use "early" only if an extremely long session skipped the oldest turns and you explicitly need earlier history.',
    },
  };

  if (options?.includeRecentHint) {
    properties['recent_hint'] = {
      type: 'string',
      description:
        'Optional short unique phrase from the last 1-2 turns to disambiguate if multiple sessions are open in the same workspace.',
    };
  }

  return {
    type: 'object',
    properties,
    required: ['question'],
    additionalProperties: false,
  };
}
