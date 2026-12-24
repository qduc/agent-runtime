/** Compaction proposal and summary lifecycle; TurnModel retains root request recovery. */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Item, ItemId, Model, ModelError, ModelEvent, ModelRequest, Usage } from '../model/index.js';
import type { DirectCompactionResult, DirectCompactionRequest } from './recovery-compaction.js';
import { compactDirectHistory, measuredTokens } from './recovery-compaction.js';
import { resolveModelContextPolicy } from './agent-runtime/model-context-policy.js';
import type { TurnCompactionEvent, TurnDeps, TurnSpec } from './types.js';
import { NativeBudgetExhausted, serviceTierForRequest, type TurnBudgetControl } from './turn-budget.js';
import { ModelFailure } from '../model/failure.js';
import { recoveryDelay } from './recovery.js';
import { TurnEvents, cancelled } from './turn-events.js';
import { turnText, type TurnNoticeSource } from './host-text.js';

type Done = Extract<ModelEvent, { type: 'done' }>;
export class CompactionWrapUp extends Error {}
/** Blocked automatic outcomes reported through `TurnDeps.warn`. */
const LOGGED_BLOCKS: ReadonlySet<string> = new Set([
  'no_complete_cold_turn',
  'opaque_context',
  'summary_input_too_large',
  'non_reducing',
]);

export type CompactionAttemptResult = DirectCompactionResult | { readonly kind: 'unavailable' | 'wrap_up' | 'failed' };

/** Owns private summary work and accepts only a durable history replacement. */
export class TurnCompaction<AppCtx = unknown> {
  #state: TurnSpec['compactionState'];
  readonly #hold: { rearmAt?: number };
  #unmeasuredCompaction = false;
  #lastInputTokens: number | undefined;
  #noticeOrdinal = 0;
  /** A run is told once that local compaction cannot shorten its history yet. */
  #coldTurnNoticed = false;

  constructor(
    readonly spec: TurnSpec,
    readonly deps: TurnDeps<AppCtx>,
    readonly signal: AbortSignal,
    readonly events: TurnEvents,
    readonly budget: TurnBudgetControl<AppCtx>,
    readonly prepareAuxiliary: (
      request: ModelRequest,
      history: Item[],
      preparedInstructions: string,
    ) => Promise<{ request: ModelRequest; modelStep: number }>,
    readonly acceptedReplacement: () => void,
  ) {
    this.#state = spec.compactionState;
    this.#hold = deps.compactionHold ?? {};
    const last = this.#state?.lastInput;
    if (last && last.provider === spec.model.provider && last.model === spec.model.model && last.tokens > 0)
      this.#lastInputTokens = last.tokens;
  }

  /** Admit each host context-milestone reminder as a notice item before the request. */
  async milestones(history: Item[]): Promise<boolean> {
    const reminders = this.deps.contextMilestones?.observe(this.#lastInputTokens) ?? [];
    for (const reminder of reminders) await this.#notice(history, reminder, 'context_milestone');
    return reminders.length > 0;
  }

  async #notice(history: Item[], text: string, source: TurnNoticeSource): Promise<void> {
    const item: Item = {
      type: 'summary',
      id: `${this.spec.turnId}:notice:${++this.#noticeOrdinal}` as ItemId,
      text: turnText(this.deps.text, 'notice')(text, source),
      replaces: [],
    };
    await this.events.publish({ type: 'item', item });
    history.push(item);
  }

  /** A reminder may defer compaction only while the last measured request left room for the next one. */
  canDefer(request: ModelRequest): boolean {
    const { inputBudget } = resolveModelContextPolicy({
      contextWindow: this.deps.compaction?.contextWindow ?? this.deps.models.resolve(request.model).catalogContextWindow,
      maxOutputTokens: request.maxOutputTokens,
      inputLimit: this.deps.compaction?.maxRequestInputTokens,
    });
    const measured = measuredTokens(this.#lastInputTokens);
    return inputBudget !== undefined && measured !== undefined && measured <= inputBudget;
  }

  /**
   * The user's own cost ceiling, checked against the provider's count of the last request, after compaction had
   * its chance. Model capacity is never checked here: only the provider knows whether a request fits.
   */
  enforceInputCeiling(): void {
    const limit = this.deps.compaction?.maxRequestInputTokens;
    const measured = measuredTokens(this.#lastInputTokens);
    if (limit == null || measured === undefined || measured <= limit) return;
    // The `request_input_limit: ` prefix carries the refusal's code to clients.
    const text = turnText(this.deps.text, 'requestInputLimit')({ measured, limit });
    throw new ModelFailure({ kind: 'context_overflow', retryable: false, message: `request_input_limit: ${text}` });
  }

  /** The turn ended: hand its last completed input tokens to the next turn's reminders. */
  settleMilestones(): void {
    this.deps.contextMilestones?.settle(this.#lastInputTokens);
  }

  recordInputTokens(inputTokens: number | undefined): void {
    this.#lastInputTokens = inputTokens;
    // The first response after a compaction measures its result. A history that is still large must grow
    // before compaction runs again, or every request would compact.
    if (this.#unmeasuredCompaction && measuredTokens(inputTokens) !== undefined) {
      this.#unmeasuredCompaction = false;
      this.#holdOff();
    }
  }

  /** Leave automatic compaction alone until measured input grows by a tenth. */
  #holdOff(): void {
    const measured = measuredTokens(this.#lastInputTokens);
    if (measured !== undefined) this.#hold.rearmAt = measured + Math.max(1_000, Math.ceil(measured * 0.1));
  }

  async compact(
    request: ModelRequest,
    history: Item[],
    mode: 'automatic' | 'manual' | 'overflow' = 'automatic',
  ): Promise<CompactionAttemptResult> {
    if (!this.deps.compaction) return { kind: 'unavailable' };
    const manual = mode === 'manual';
    const sourceLength = history.length;
    let attempt: { compactionId: string; started: number; accepted: boolean } | undefined;
    let outcomeChosen = false;
    const requests: DirectCompactionRequest[] = [];
    const failed = async (
      failure: Extract<TurnCompactionEvent, { type: 'compaction_failed' }>['failure'],
    ): Promise<void> => {
      if (!attempt?.accepted || outcomeChosen) return;
      outcomeChosen = true;
      await this.events.publish({
        type: 'compaction_failed',
        compactionId: attempt.compactionId,
        failure,
        durationMs: performance.now() - attempt.started,
        requests,
      });
    };
    const model = this.deps.models.resolve(request.model);
    const summaryModel: Model = {
      ref: model.ref,
      contextWindow: model.contextWindow,
      stream: (summary, signal) =>
        retrySummary(
          () => this.#summary(model, summary, history, signal, request.instructions, (record) => requests.push(record)),
          this.deps.recovery?.maxTransientRetries ?? 0,
          signal,
        ),
      ...(model.compact
        ? {
            compact: (native: ModelRequest, signal: AbortSignal) =>
              retryAuxiliary(() => this.#nativeCompact(model, native, history, signal, request.instructions, requests),
                this.deps.recovery?.maxTransientRetries ?? 0,
                signal,
              ),
          }
        : {}),
    };
    try {
      const result = await compactDirectHistory({
        ...this.deps.compaction,
        contextWindow: this.deps.compaction.contextWindow ?? model.catalogContextWindow,
        assumedContextWindow: model.contextWindow,
        request,
        model: summaryModel,
        signal: this.signal,
        ...this.#state,
        lastCompletedInputTokens: this.#lastInputTokens,
        ...(this.#hold.rearmAt === undefined ? {} : { holdUntilInputTokens: this.#hold.rearmAt }),
        ...(manual ? { manual: true } : {}),
        ...(mode === 'overflow' ? { providerOverflow: true } : {}),
        ...(this.deps.isProviderCheckpoint ? { isProviderCheckpoint: this.deps.isProviderCheckpoint } : {}),
        onStarted: async (evidence) => {
          const started = {
            compactionId: `compaction_${randomUUID()}`,
            started: performance.now(),
            accepted: false,
          };
          attempt = started;
          await this.events.publish(
            { type: 'compaction_started', compactionId: started.compactionId, ...evidence },
            () => {
              started.accepted = true;
            },
          );
        },
      });
      if (result.kind !== 'compacted') {
        if (result.kind === 'blocked') {
          await failed({ kind: 'blocked', reason: result.reason });
          if (!manual && result.reason === 'no_complete_cold_turn' && !this.#coldTurnNoticed) {
            this.#coldTurnNoticed = true;
            await this.#notice(history, turnText(this.deps.text, 'compactionNoColdTurn')(), 'compaction');
          }
          if (!manual && result.reason !== 'disabled' && result.reason !== 'unsettled_tools') this.#holdOff();
          if (!manual && LOGGED_BLOCKS.has(result.reason))
            this.deps.warn?.('Local context compaction blocked; continuing with uncompacted history', {
              provider: request.model.provider,
              model: request.model.model,
              reason: result.reason,
              lastCompletedInputTokens: this.#lastInputTokens,
            });
        }
        return result;
      }
      const replacement = [...result.history, ...history.slice(sourceLength)];
      await this.events.publish({
        type: 'history_replaced',
        history: replacement,
        reason: 'compaction',
        ...(attempt ? { compactionId: attempt.compactionId } : {}),
        checkpointReceipts: result.checkpointReceipts,
      });
      history.splice(0, history.length, ...replacement);
      this.#state = {
        checkpointReceipts: result.checkpointReceipts,
      };
      this.#lastInputTokens = undefined;
      delete this.#hold.rearmAt;
      this.#unmeasuredCompaction = true;
      this.acceptedReplacement();
      if (attempt?.accepted) {
        outcomeChosen = true;
        await this.events.publish({
          type: 'compaction_completed',
          compactionId: attempt.compactionId,
          strategy: result.strategy,
          durationMs: performance.now() - attempt.started,
          requests,
        });
      }
      return result;
    } catch (error) {
      await failed(
        this.signal.aborted
          ? { kind: 'cancelled' }
          : error instanceof CompactionWrapUp
          ? { kind: 'interrupted', reason: 'budget_wrap_up' }
          : error instanceof NativeBudgetExhausted
          ? { kind: 'interrupted', reason: 'budget_exhausted' }
          : { kind: 'failed', error: toModelError(error) },
      );
      if (error instanceof CompactionWrapUp) return { kind: 'wrap_up' };
      // A failed automatic attempt is logged, holds off further attempts and continues with the full context.
      // Cancellation and budgets still end the turn.
      if (manual || this.signal.aborted || error instanceof NativeBudgetExhausted) throw error;
      this.#holdOff();
      this.deps.warn?.('Automatic local context compaction failed; continuing with uncompacted history', {
        provider: request.model.provider,
        model: request.model.model,
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: 'failed' };
    }
  }

  /** One native compaction call (the provider's own compact endpoint), recorded like a summary request. */
  async #nativeCompact(
    model: Model,
    native: ModelRequest,
    history: Item[],
    signal: AbortSignal,
    preparedInstructions: string,
    requests: DirectCompactionRequest[],
  ): Promise<readonly Item[]> {
    const { request: prepared, modelStep } = await this.prepareAuxiliary(native, history, preparedInstructions);
    this.budget.dispatched();
    let outcome: DirectCompactionRequest['outcome'] = 'failed';
    try {
      const items = await model.compact!(prepared, signal, () => {
        this.deps.onTurnBoundary?.({ turnId: this.spec.turnId, kind: 'request_dispatched' });
      });
      await this.events.publish({ type: 'model_response_completed', modelStep, stopReason: 'end_turn' });
      outcome = 'completed';
      return items;
    } finally {
      const record: DirectCompactionRequest = {
        requestId: `${this.spec.turnId}:model:${modelStep}`,
        modelStep,
        model: prepared.model,
        outcome: signal.aborted ? 'cancelled' : outcome,
      };
      requests.push(record);
      await this.budget.record({ ...record, serviceTier: serviceTierForRequest(prepared) });
    }
  }

  async *#summary(
    model: Model,
    request: ModelRequest,
    history: Item[],
    signal: AbortSignal,
    preparedInstructions: string,
    onRequest: (record: DirectCompactionRequest) => void,
  ): AsyncGenerator<ModelEvent> {
    const prepared = await this.prepareAuxiliary(request, history, preparedInstructions);
    const requestId = `${this.spec.turnId}:model:${prepared.modelStep}`;
    let usage: Usage | undefined;
    let done: Done | undefined;
    let outcome: 'completed' | 'failed' | 'cancelled' = 'failed';
    this.budget.dispatched();
    try {
      for await (const event of model.stream(prepared.request, signal, () => {
        this.deps.onTurnBoundary?.({ turnId: this.spec.turnId, kind: 'request_dispatched' });
      })) {
        if (signal.aborted) throw cancelled();
        if (event.type === 'usage') {
          usage = event.usage;
          await this.events.publish({ type: 'usage', usage, modelStep: prepared.modelStep });
        }
        if (event.type === 'done') {
          done = event;
          await this.events.publish({
            type: 'model_response_completed',
            modelStep: prepared.modelStep,
            stopReason: event.stopReason,
            ...(event.continuation !== undefined ? { continuation: event.continuation } : {}),
            ...(event.providerMetadata !== undefined ? { providerMetadata: event.providerMetadata } : {}),
            ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
          });
          outcome = 'completed';
        }
        yield event;
      }
    } catch (error) {
      outcome = 'failed';
      throw error;
    } finally {
      const record: DirectCompactionRequest = {
        requestId,
        modelStep: prepared.modelStep,
        model: prepared.request.model,
        // Preserve optional billable cache dimensions too; an aggregator's upstream provider
        // is display data, not part of the compaction record.
        ...(usage !== undefined
          ? {
              usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cachedInputTokens: usage.cachedInputTokens,
                ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
                ...(usage.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: usage.cacheWrite1hTokens } : {}),
              },
            }
          : {}),
        ...(done?.costUsd !== undefined ? { costUsd: done.costUsd } : {}),
        outcome: signal.aborted ? 'cancelled' : outcome,
      };
      onRequest(record);
      await this.budget.record({
        ...record,
        serviceTier: serviceTierForRequest(prepared.request),
      });
    }
  }
}

/**
 * A summary request runs like any model run, so a retryable failure is retried up to maxTransientRetries
 * with backoff, even after part of the response arrived. The summary is private text, so it is held until the
 * request completes and a retry never repeats any of it. These are the only retries an auxiliary request
 * gets, in automatic and manual compaction alike: manual compaction does not add turn-level recovery on top
 * (TurnModel.compact), so a request that keeps failing reaches the provider maxTransientRetries + 1 times
 * (fewer if the recovery clock runs out) and its own error is what the user sees.
 */
async function* retrySummary(
  attempt: () => AsyncGenerator<ModelEvent>,
  maxRetries: number,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const episode: AuxiliaryRetryEpisode = {};
  for (let retry = 1; ; retry++) {
    const events: ModelEvent[] = [];
    try {
      for await (const event of attempt()) events.push(event);
      yield* events;
      return;
    } catch (error) {
      await auxiliaryBackoff(error, retry, maxRetries, signal, episode);
    }
  }
}

/** The native-compaction counterpart of {@link retrySummary}: the same retry rule for a single call. */
async function retryAuxiliary<T>(attempt: () => Promise<T>, maxRetries: number, signal: AbortSignal): Promise<T> {
  const episode: AuxiliaryRetryEpisode = {};
  for (let retry = 1; ; retry++) {
    try {
      return await attempt();
    } catch (error) {
      await auxiliaryBackoff(error, retry, maxRetries, signal, episode);
    }
  }
}

/**
 * The recovery clock an auxiliary request's retries live within: the same 90 s as a root request's recovery
 * episode, measured from the first failure. A retry whose delay (an upstream Retry-After included) would end
 * past it is not waited for; the failure is rethrown at once.
 */
const AUXILIARY_RECOVERY_MS = 90_000;
type AuxiliaryRetryEpisode = { firstFailureAt?: number };

/** Rethrows unless `error` is a transient or interrupted failure with retries and clock left; otherwise waits. */
async function auxiliaryBackoff(
  error: unknown,
  retry: number,
  maxRetries: number,
  signal: AbortSignal,
  episode: AuxiliaryRetryEpisode,
): Promise<void> {
  const failure = toModelError(error);
  const interrupted =
    (error as { recoveryEvidence?: unknown } | null)?.recoveryEvidence === 'connection_interrupted';
  const transient = failure.retryable && ['network', 'rate_limit', 'provider'].includes(failure.kind);
  if (signal.aborted || retry > maxRetries || !(transient || interrupted)) throw error;
  episode.firstFailureAt ??= performance.now();
  const delayMs = recoveryDelay(retry, failure.retryAfterMs);
  if (performance.now() - episode.firstFailureAt + delayMs >= AUXILIARY_RECOVERY_MS) throw error;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs);
    signal.addEventListener('abort', () => (clearTimeout(timer), reject(cancelled())), { once: true });
  });
}

function toModelError(error: unknown): ModelError {
  const { kind, message, retryable, retryAfterMs } = (error ?? {}) as Partial<ModelError>;
  if (typeof kind === 'string' && typeof message === 'string')
    return {
      kind,
      message,
      retryable: retryable === true,
      ...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}),
    };
  return {
    kind: 'provider',
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}
