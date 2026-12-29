/** OpenRouter said no. It names the kind of request, never a key, a question or an answer. */
export class OpenRouterError extends Error {
  constructor(
    readonly status: number,
    readonly what: string,
    /** Such as "refusal" or "rate_limit_exceeded", if it is a plain word. */
    readonly kind?: string,
    /** Dollars, if it says that this cost something. Empty when that isn't known. */
    readonly cost: number | null = null,
  ) {
    super(`OpenRouter answered ${status} to ${what}${kind === undefined ? '' : `, with ${kind}`}`);
  }
}

/** It could not be reached, or took too long. What it cost isn't known. */
export class OpenRouterAway extends Error {
  constructor(cause: unknown) {
    super('OpenRouter could not be reached', { cause });
  }
}
