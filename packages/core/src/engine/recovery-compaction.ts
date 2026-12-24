/** Real compaction operations, returning proposals for Session's sole writer. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Item, ItemId, Model, ModelRef, ModelRequest, ProviderOpaqueItem, Usage } from '../model/index.js';
import { resolveModelContextPolicy } from './agent-runtime/model-context-policy.js';
import { defaultCompactionPrompts, type CompactionPrompts } from './prompts/context-compaction.js';
import { hasCompleteDirectToolPairs } from './recovery-history.js';
import { selfContained } from './recovery-continuity.js';
import { toolReceipts } from './compaction-receipts.js';
import { toModelError } from './turn-model-errors.js';

export type { CompactionPrompts };

/** Host behaviour for compaction that is not serializable settings. Every hook is optional. */
export type DirectCompactionHooks = {
  /** Summary prompts and the checkpoint wrapper; defaults to `defaultCompactionPrompts`. */
  readonly prompts?: CompactionPrompts;
  /**
   * A `user_message` the host wrote itself (task updates, background deliveries) rather than a person.
   * Local compaction protects every other user message verbatim; host messages may be summarized.
   */
  readonly isHostMessage?: (item: Extract<Item, { type: 'user_message' }>) => boolean;
  /** The argument preview in a tool receipt line; defaults to the raw arguments. */
  readonly receiptArguments?: (toolName: string, rawArguments: string) => string;
};

export type DirectCompactionSettings = {
  readonly enabled: boolean;
  readonly mode: 'native' | 'auto' | 'local';
  readonly compactThreshold: number;
  readonly compactThresholdTokens: number | null;
};
/** A real compaction attempt, not a physical-dispatch or history-acceptance claim.
 * `lastCompletedInputTokens` is the provider's count; absent when no request has reported one. */
export type DirectCompactionStart = {
  readonly trigger: 'manual' | 'automatic';
  readonly model: ModelRef;
  readonly strategy?: 'native' | 'local';
  readonly contextWindow?: number;
  readonly maxRequestInputTokens?: number | null;
  readonly lastCompletedInputTokens?: number;
};
/** Observed auxiliary request evidence; unavailable usage/cost stays absent. */
export type DirectCompactionRequest = {
  readonly requestId: string;
  readonly modelStep: number;
  readonly model: ModelRef;
  readonly outcome: 'completed' | 'failed' | 'cancelled';
  readonly usage?: Usage;
  readonly costUsd?: number | string;
};
export type DirectCompactionInput = DirectCompactionHooks & {
  readonly request: ModelRequest;
  readonly model: Model;
  readonly settings: DirectCompactionSettings;
  readonly signal: AbortSignal;
  /** Use catalog capacity, not Model.contextWindow's synthetic fallback. */
  readonly contextWindow?: number;
  /** The host's scheduling assumption (the resolved Model.contextWindow). Used only to
   * schedule automatic compaction when `contextWindow` is unknown; never a capacity or
   * admission limit. The core supplies no default. */
  readonly assumedContextWindow: number;
  readonly maxRequestInputTokens?: number | null;
  readonly lastCompletedInputTokens?: number;
  /** Automatic compaction waits until the provider reports at least this much input. */
  readonly holdUntilInputTokens?: number;
  /** Host-recorded receipt previews from the last accepted local checkpoint. */
  readonly checkpointReceipts?: readonly string[];
  readonly manual?: boolean;
  /** A rejected main request cannot be retried unchanged or used as a live summary prefix. */
  readonly providerOverflow?: boolean;
  /** A provider-native compaction checkpoint, which local compaction cannot summarize. */
  readonly isProviderCheckpoint?: (item: ProviderOpaqueItem) => boolean;
  /** Await acceptance before attempting compaction. Automatic no-op scheduling
   * emits nothing; manual evaluation starts even if its plan is then blocked. */
  readonly onStarted?: (evidence: DirectCompactionStart) => Promise<void>;
  /** Request-local accounting, including usage observed before a failed summary. */
  readonly onSummaryUsage?: (usage: Usage, requestOrdinal: number) => void;
};
export type DirectCompactionResult =
  | { readonly kind: 'not_needed' }
  | { readonly kind: 'deferred'; readonly reason: 'hysteresis' }
  | {
      readonly kind: 'blocked';
      readonly reason:
        | 'disabled'
        | 'native_unavailable'
        | 'unsettled_tools'
        | 'no_complete_cold_turn'
        | 'opaque_context'
        | 'summary_input_too_large'
        | 'non_reducing';
      readonly usage?: readonly Usage[];
    }
  | {
      readonly kind: 'compacted';
      readonly strategy: 'native' | 'local';
      readonly history: readonly Item[];
      readonly replaces: readonly ItemId[];
      /** Provider-reported input of the last request on the replaced history. */
      readonly measuredInputTokens?: number;
      readonly usage: readonly Usage[];
      readonly checkpointReceipts: readonly string[];
      readonly disableChaining: true;
    };

/**
 * At a settled request boundary, compact via the actual injected model. No
 * synthetic success, automatic retry, persistence or tool execution. Exceptions
 * (including cancellation) propagate for the engine to report truthfully.
 * Session must commit a successful replacement before advancing, clear provider
 * continuity, and carry its rearm threshold forward only after that commit.
 */
export async function compactDirectHistory(input: DirectCompactionInput): Promise<DirectCompactionResult> {
  input.signal.throwIfAborted();
  validateSettings(input);
  // Selection is source-backed capability/configuration, not proof of dispatch.
  // Explicit native unavailability has no selected available strategy.
  const strategy =
    input.settings.mode === 'native' && !input.model.compact
      ? undefined
      : input.settings.mode !== 'local' && input.model.compact
      ? 'native'
      : 'local';
  const start = (): Promise<void> =>
    input.onStarted?.({
      trigger: input.manual ? 'manual' : 'automatic',
      model: input.request.model,
      ...(strategy !== undefined ? { strategy } : {}),
      ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
      ...(input.maxRequestInputTokens !== undefined ? { maxRequestInputTokens: input.maxRequestInputTokens } : {}),
      ...(input.lastCompletedInputTokens !== undefined
        ? { lastCompletedInputTokens: input.lastCompletedInputTokens }
        : {}),
    }) ?? Promise.resolve();
  if (input.manual) {
    await start();
    input.signal.throwIfAborted();
  }
  // The setting schedules automatic maintenance; an explicit compact command is independent (source compactContext).
  if (!input.manual && !input.settings.enabled) return { kind: 'blocked', reason: 'disabled' };
  const policy = resolveModelContextPolicy({
    contextWindow: input.contextWindow,
    maxOutputTokens: input.request.maxOutputTokens,
    inputLimit: input.maxRequestInputTokens,
    ratio: input.settings.compactThreshold,
    rawTrigger: input.manual ? undefined : input.settings.compactThresholdTokens,
  });
  if (!hasCompleteDirectToolPairs(input.request.input)) return { kind: 'blocked', reason: 'unsettled_tools' };
  // The assumption schedules maintenance only; it must never become a hard admission limit.
  const softTrigger =
    input.manual || input.contextWindow !== undefined
      ? policy.softTrigger
      : Math.min(
          policy.softTrigger ?? Infinity,
          Math.floor(input.assumedContextWindow * input.settings.compactThreshold),
        );
  // Only the provider's own count schedules maintenance. Without one the request is simply sent; a provider
  // that finds it too large says so, and that overflow forces a compaction.
  const measured = measuredTokens(input.lastCompletedInputTokens);
  if (!input.manual && !input.providerOverflow) {
    if (measured === undefined || softTrigger === undefined || measured < softTrigger) return { kind: 'not_needed' };
    if (input.holdUntilInputTokens !== undefined && measured < input.holdUntilInputTokens)
      return { kind: 'deferred', reason: 'hysteresis' };
  }
  const started = async (): Promise<void> => {
    if (!input.manual) await start();
    input.signal.throwIfAborted();
  };
  const useNative = input.settings.mode !== 'local' && !!input.model.compact;
  // An explicit native choice never silently substitutes local summarization.
  if (useNative || input.settings.mode === 'native') await started();
  if (input.settings.mode === 'native' && !input.model.compact)
    return { kind: 'blocked', reason: 'native_unavailable' };
  const operation = useNative
    ? {
        history: await input.model.compact!(selfContained(input.request), input.signal),
        usage: [] as Usage[],
        checkpointReceipts: input.checkpointReceipts ?? [],
      }
    : await compactLocally(input, started);
  input.signal.throwIfAborted();
  if ('kind' in operation) return operation;
  if (
    !operation.history.length ||
    isDeepStrictEqual(operation.history, input.request.input) ||
    // A local summary can be longer than what it replaces. A provider's own checkpoint is opaque, so trust it.
    (!useNative && jsonLength(operation.history) >= jsonLength(input.request.input))
  ) {
    return { kind: 'blocked', reason: 'non_reducing', usage: operation.usage };
  }
  if (!hasCompleteDirectToolPairs(operation.history))
    throw new Error('Compaction returned orphaned tool calls/results');
  const retained = new Set(operation.history.map((item) => item.id));
  return {
    kind: 'compacted',
    strategy: useNative ? 'native' : 'local',
    history: operation.history,
    replaces: input.request.input.filter((item) => !retained.has(item.id)).map((item) => item.id),
    ...(measured === undefined ? {} : { measuredInputTokens: measured }),
    usage: operation.usage,
    checkpointReceipts: operation.checkpointReceipts,
    disableChaining: true,
  };
}

/** A provider-reported count, or nothing. Zero often means usage was absent. */
export function measuredTokens(reported: number | undefined): number | undefined {
  return reported !== undefined && Number.isSafeInteger(reported) && reported > 0 ? reported : undefined;
}

/** Relative size only: compared with another length, never converted to tokens. */
const jsonLength = (value: unknown): number => JSON.stringify(value).length;

type LocalOperation =
  | { history: readonly Item[]; usage: readonly Usage[]; checkpointReceipts: readonly string[] }
  | Extract<DirectCompactionResult, { kind: 'blocked' }>;

/** A history with no complete cold turn is refused before the attempt is announced. */
async function compactLocally(input: DirectCompactionInput, started: () => Promise<void>): Promise<LocalOperation> {
  const plan = planTail(input);
  const prompts = input.prompts ?? defaultCompactionPrompts;
  if (plan === 'no_complete_cold_turn') return { kind: 'blocked', reason: plan };
  await started();
  if (plan.cold.some((item) => item.type === 'provider_opaque' && input.isProviderCheckpoint?.(item))) {
    return { kind: 'blocked', reason: 'opaque_context' };
  }
  const summaryOutputCap = Math.max(
    256,
    Math.min(32_000, input.request.maxOutputTokens ?? 32_000, Math.floor((input.contextWindow ?? Infinity) * 0.1)),
  );
  const liveRequest = selfContained({
    ...input.request,
    toolChoice: 'none',
    input: [...input.request.input, summaryMessage(prompts.request)],
    maxOutputTokens: summaryOutputCap,
  });
  let summaryText = '';
  const usage: Usage[] = [];
  let ordinal = 0;
  const summarize = (request: ModelRequest): Promise<string> => {
    input.signal.throwIfAborted();
    ordinal += 1;
    return generateSummary(input.model, request, input.signal, (record) => {
      usage.push(record);
      input.onSummaryUsage?.(record, ordinal);
    });
  };
  // The live prefix reuses the provider's cache. A prefix the provider just refused, or refuses now, is replaced
  // by the cold history as text, split in half each time the provider says a piece is still too large.
  const live = input.providerOverflow ? undefined : await unlessOverflow(summarize(liveRequest));
  if (live !== undefined) summaryText = live;
  else {
    const pending: (readonly string[])[] = [
      plan.cold.map((item) => stringifyWithoutImages(item)),
    ];
    let refusedLength = Infinity;
    while (pending.length) {
      const piece = pending.shift()!;
      const text = `[${piece.join(',')}]`;
      if (text.length < refusedLength) {
        const next = await unlessOverflow(
          summarize(
            selfContained({
              ...input.request,
              instructions: prompts.instructions,
              tools: [],
              toolChoice: 'none',
              input: [summaryMessage(prompts.buildInput(summaryText || null, text))],
              maxOutputTokens: summaryOutputCap,
            }),
          ),
        );
        if (next !== undefined) {
          summaryText = next;
          continue;
        }
        refusedLength = text.length;
      }
      const halves = halve(piece);
      if (!halves) return { kind: 'blocked', reason: 'summary_input_too_large', usage };
      pending.unshift(...halves);
    }
  }
  input.signal.throwIfAborted();
  const removed = plan.cold.filter((item) => item.type !== 'user_message');
  // Every receipt stays in the checkpoint; the model sees the newest 40.
  const checkpointReceipts = [
    ...(input.checkpointReceipts ?? []),
    ...toolReceipts(plan.cold, input.receiptArguments),
  ];
  const shown = checkpointReceipts.slice(-40);
  const omitted = checkpointReceipts.length - shown.length;
  const rendered = [...(omitted > 0 ? [`(${omitted} earlier calls omitted)`] : []), ...shown].join('\n');
  const checkpoint: Item = {
    type: 'summary',
    id: `compact_${randomUUID()}` as ItemId,
    text: prompts.wrapSummary(summaryText, rendered || undefined),
    replaces: removed.map((item) => item.id),
  };
  return { history: [checkpoint, ...plan.hot], usage, checkpointReceipts };
}

/** The hot tail's share of the history's own length. */
const HOT_TAIL_SHARE = 0.1;

/** Protect genuine user items verbatim; prefer the newest two user turns, then settled tool rounds. */
function planTail(
  input: DirectCompactionInput,
): { cold: readonly Item[]; hot: readonly Item[] } | 'no_complete_cold_turn' {
  const history = input.request.input;
  // Host-written messages are task data, not a new human turn; protecting them would fill the hot-tail
  // budget and keep only the newest tool round.
  const protectedUser = (item: Item): boolean => item.type === 'user_message' && !input.isHostMessage?.(item);
  const users: number[] = [];
  const rounds: number[] = [];
  const pending: string[] = [];
  for (const [index, item] of history.entries()) {
    if (protectedUser(item) && !pending.length) users.push(index);
    if (item.type === 'tool_call') pending.push(item.callId);
    if (item.type === 'tool_result') {
      const occurrence = pending.indexOf(item.callId);
      if (occurrence < 0) return 'no_complete_cold_turn';
      pending.splice(occurrence, 1);
      if (!pending.length) rounds.push(index + 1);
    }
  }
  if (pending.length) return 'no_complete_cold_turn';
  const hotAt = (cut: number): readonly Item[] => [
    ...history.slice(0, cut).filter(protectedUser),
    ...history.slice(cut),
  ];
  // Images would dominate a text length without being large to the model.
  const lengths = history.map((item) => stringifyWithoutImages(item).length);
  const lengthAt = (cut: number): number =>
    history.reduce((sum, item, index) => (index >= cut || protectedUser(item) ? sum + lengths[index]! : sum), 0);
  const budget = lengthAt(0) * HOT_TAIL_SHARE;
  const preferred = users.length >= 3 ? users[users.length - 2]! : 0;
  const candidates = rounds.slice(0, -1);
  const cut =
    preferred > 0 && lengthAt(preferred) <= budget
      ? preferred
      : candidates.find((index) => lengthAt(index) <= budget) ?? Math.max(preferred, candidates.at(-1) ?? 0);
  if (!cut) return 'no_complete_cold_turn';
  return { cold: history.slice(0, cut), hot: hotAt(cut) };
}

async function generateSummary(
  model: Model,
  request: ModelRequest,
  signal: AbortSignal,
  onUsage: (usage: Usage) => void,
): Promise<string> {
  const messages: string[] = [];
  let deltas = '';
  let completed = false;
  for await (const event of model.stream(request, signal)) {
    signal.throwIfAborted();
    if (completed) throw new Error('Summary model emitted events after its terminal response');
    if (event.type === 'text_delta') deltas += event.delta;
    if (event.type === 'usage') onUsage(event.usage);
    if (event.type === 'item') {
      if (event.item.type === 'tool_call') throw new Error('Summary model attempted a tool call');
      if (event.item.type === 'assistant_message') {
        messages.push(
          event.item.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join(''),
        );
      }
    }
    if (event.type === 'done') {
      if (event.stopReason !== 'end_turn') throw new Error(`Summary model stopped with ${event.stopReason}`);
      completed = true;
    }
  }
  const text = (messages.length ? messages.join('\n') : deltas).trim();
  if (!completed || !text) throw new Error('Summary model did not produce a complete nonempty summary');
  return text;
}

function summaryMessage(text: string): Item {
  return { type: 'user_message', id: `compact_request_${randomUUID()}` as ItemId, content: [{ type: 'text', text }] };
}

/** The summary, or undefined when the provider says the request is too large. */
async function unlessOverflow(summary: Promise<string>): Promise<string | undefined> {
  try {
    return await summary;
  } catch (error) {
    if (toModelError(error).kind === 'context_overflow') return undefined;
    throw error;
  }
}

/** Image data as summary text would be large and unreadable; a marker says it was there. */
function stringifyWithoutImages(item: Item): string {
  return JSON.stringify(item, (_key, field: unknown) => {
    if (!field || typeof field !== 'object') return field;
    const { data, mediaType } = field as { data?: unknown; mediaType?: unknown };
    return typeof data === 'string' && typeof mediaType === 'string' && mediaType.startsWith('image/')
      ? { ...field, data: '[image data omitted]' }
      : field;
  });
}

/** A piece this short that the provider still refuses is not refused for its length. */
const SMALLEST_PIECE = 2_000;

/** Split at the item nearest half the length, or inside a lone item. Undefined when too small to split. */
function halve(piece: readonly string[]): [readonly string[], readonly string[]] | undefined {
  const total = piece.reduce((sum, item) => sum + item.length, 0);
  if (total < SMALLEST_PIECE) return undefined;
  if (piece.length > 1) {
    let index = 0;
    for (let length = 0; index < piece.length - 1 && (index === 0 || length < total / 2); index += 1)
      length += piece[index]!.length;
    return [piece.slice(0, index), piece.slice(index)];
  }
  const item = piece[0]!;
  let middle = Math.floor(item.length / 2);
  // Never cut a surrogate pair.
  if (/[\uD800-\uDBFF]/.test(item[middle - 1]!)) middle += 1;
  return [[`${item.slice(0, middle)} [item continues]`], [`[item continued] ${item.slice(middle)}`]];
}

function validateSettings(input: DirectCompactionInput): void {
  const { compactThreshold, compactThresholdTokens } = input.settings;
  if (!Number.isFinite(compactThreshold) || compactThreshold < 0 || compactThreshold > 1)
    throw new RangeError('Invalid compaction ratio');
  if (
    compactThresholdTokens !== null &&
    (!Number.isSafeInteger(compactThresholdTokens) || compactThresholdTokens < 1_000)
  ) {
    throw new RangeError('Compaction token threshold must be null or an integer >= 1000');
  }
  if (input.contextWindow !== undefined && (!Number.isSafeInteger(input.contextWindow) || input.contextWindow <= 0)) {
    throw new RangeError('Context window must be a positive integer or unknown');
  }
  if (
    !input.manual &&
    input.contextWindow === undefined &&
    (!Number.isSafeInteger(input.assumedContextWindow) || input.assumedContextWindow <= 0)
  ) {
    throw new RangeError('Assumed context window must be a positive integer');
  }
  if (
    input.maxRequestInputTokens != null &&
    (!Number.isSafeInteger(input.maxRequestInputTokens) || input.maxRequestInputTokens <= 0)
  ) {
    throw new RangeError('Request input limit must be a positive integer or null');
  }
}
