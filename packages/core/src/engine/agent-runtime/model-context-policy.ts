/** Separate model capacity from an optional user cost/latency input ceiling. */
export function resolveModelContextPolicy(input: {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputLimit?: number | null;
  ratio?: number;
  rawTrigger?: number | null;
}) {
  const capacity = input.contextWindow;
  const outputReserve = Math.max(0, Math.ceil(input.maxOutputTokens ?? 0));
  // Room for what the next request adds: only the previous one has been measured.
  const growthReserve = capacity === undefined ? 0 : Math.ceil(capacity * 0.1);
  const capacityInput = capacity === undefined ? undefined : Math.max(0, capacity - outputReserve - growthReserve) || undefined;
  const inputBudget =
    capacityInput === undefined ? input.inputLimit ?? undefined : Math.min(capacityInput, input.inputLimit ?? Infinity);
  const ratioTrigger = capacity === undefined ? undefined : Math.floor(capacity * (input.ratio ?? 0.8));
  const preferred =
    input.rawTrigger == null
      ? ratioTrigger
      : ratioTrigger === undefined
      ? input.rawTrigger
      : Math.min(input.rawTrigger, ratioTrigger);
  const headroomTrigger =
    inputBudget === undefined
      ? undefined
      : Math.floor(
          inputBudget *
            (input.inputLimit != null && (capacityInput === undefined || input.inputLimit <= capacityInput)
              ? 0.75
              : 0.9),
        );
  const softTrigger =
    preferred === undefined
      ? headroomTrigger
      : headroomTrigger === undefined
      ? preferred
      : Math.min(preferred, headroomTrigger);
  return {
    capacity,
    outputReserve,
    growthReserve,
    inputBudget,
    softTrigger,
    limitSource:
      input.inputLimit != null && (capacityInput === undefined || input.inputLimit <= capacityInput)
        ? ('explicit_input_ceiling' as const)
        : ('model_capacity' as const),
  };
}
