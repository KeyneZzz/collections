/**
 * Debounce gates for dsh-idle-recap.
 *
 * Each action (recap, compact) owns one gate instance with the same rule:
 * fire after `minTurns` new turns OR `minNewTokens` new output tokens since
 * that gate last rebased. The token condition counts assistant output only —
 * uncached input spikes on cache-cold first requests after a restart and
 * would masquerade as new work. Usage readings arrive from the caller so
 * both functions stay pure.
 */

/**
 * Whether one gate allows firing. Activates the token condition lazily on
 * the first provider-reported request so the bootstrap prompt never counts.
 * `usage` is the caller's current tokenUsageOf reading; the token condition
 * compares output-token deltas only.
 */
export function gateSatisfied(gate, st, settings, usage) {
  if (st.turns - gate.baselineTurns >= settings.debounce.minTurns) return true
  if (!gate.tokenActive && usage !== undefined && usage.hasRequest) {
    gate.tokenActive = true
    gate.baselineOutput = usage.output
  }
  if (gate.tokenActive && usage !== undefined
    && usage.output - gate.baselineOutput >= settings.debounce.minNewTokens) {
    return true
  }
  return false
}

/** Re-arm one gate at the current turn and output-token position. */
export function rebaseGate(gate, st, usage) {
  gate.baselineTurns = st.turns
  if (usage !== undefined) {
    gate.tokenActive = usage.hasRequest
    gate.baselineOutput = usage.output
  }
}
