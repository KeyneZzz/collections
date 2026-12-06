/**
 * Session-window observation for dsh-idle-recap.
 *
 * Pure fold layer: events in, observation state mutated, no I/O and no cordis
 * context. The live listener and the durable-log backfill replay share
 * {@link foldEvent}; time caps arrive through the resolved settings so every
 * function here stays a pure function of (state, input, settings).
 */

/** Truncate one text value to a bounded single-line-safe string. */
export function boundText(text, maxChars) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`
}

/** Extract plain text from one content block list. */
export function textOfContent(content) {
  return content
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join(' ')
}

/** One fresh observation + gate record. Exported for tests. */
export function emptyObservationState() {
  return {
    lastActivity: Date.now(),
    turns: 0,
    lastTurnNumber: undefined,
    currentTurn: undefined,
    openApprovals: 0,
    titlePinned: false,
    window: [],
    pendingTurn: undefined,
    recapBusy: false,
    compactBusy: false,
    gateRecap: { baselineTurns: 0, tokenActive: false, baselineOutput: 0 },
    gateCompact: { baselineTurns: 0, tokenActive: false, baselineOutput: 0 },
    backfill: 'off',
  }
}

/** One turn's accumulating pair, keyed by exact turn number; an unknown turn reuses the open pair. */
export function pendingTurnFor(st, turn) {
  if (st.pendingTurn === undefined || (turn !== undefined && st.pendingTurn.turn !== turn)) {
    st.pendingTurn = { turn }
  }
  return st.pendingTurn
}

/**
 * Commit one finished turn as `{ turn, user, assistant?, interrupted?, seqs? }`.
 * A turn without a human message is skipped (model-driven rounds add no
 * intent); a turn whose user input never produced visible assistant text —
 * typically an early interruption — lands as the user half only. `seqs`
 * carries the human message seqs so a provider title can reference them.
 */
export function finalizeTurn(st, maxTurns) {
  const pending = st.pendingTurn
  st.pendingTurn = undefined
  if (pending === undefined || pending.user === undefined) return
  st.window.push({
    turn: pending.turn,
    user: pending.user,
    ...(pending.lastAssistant === undefined ? {} : { assistant: pending.lastAssistant }),
    ...(pending.interrupted === true ? { interrupted: true } : {}),
    ...(pending.seqs === undefined ? {} : { seqs: pending.seqs }),
  })
  while (st.window.length > maxTurns) st.window.shift()
}

/**
 * Fold one session event into an observation state (live listener and log
 * backfill share it). Time caps come from the resolved settings so the fold
 * stays a pure function of (state, event, settings).
 */
export function foldEvent(st, event, settings) {
  st.lastActivity = event.time
  switch (event.type) {
    case 'turn/start': {
      st.currentTurn = event.data.turn
      break
    }
    case 'turn/end': {
      st.turns += 1
      st.lastTurnNumber = event.data.turn
      finalizeTurn(st, settings.window.maxTurns)
      break
    }
    case 'approval/asked':
      st.openApprovals += 1
      break
    case 'approval/decided':
      st.openApprovals = Math.max(0, st.openApprovals - 1)
      break
    case 'session/title':
      st.titlePinned = event.data.source?.kind === 'user'
      break
    case 'user/message': {
      if (event.data.source?.kind !== 'user') break
      const text = boundText(textOfContent(event.data.content), settings.window.entryMaxChars)
      if (text.length === 0) break
      // 0.2.x user messages carry no `turn`; the loop opens `turn/start`
      // before admitting the prompt, so the tracked current turn applies.
      const pending = pendingTurnFor(st, event.data.turn ?? st.currentTurn)
      pending.user = pending.user === undefined
        ? text
        : boundText(`${pending.user}\n${text}`, settings.window.entryMaxChars)
      pending.seqs = pending.seqs ?? []
      pending.seqs.push(event.seq)
      break
    }
    case 'assistant/message': {
      const text = textOfContent(event.data.message?.content ?? [])
      if (text.length === 0) break
      const pending = pendingTurnFor(st, event.data.turn)
      pending.lastAssistant = boundText(text, settings.window.entryMaxChars)
      pending.interrupted = event.data.interrupted === true
      break
    }
    default:
      break
  }
}

/**
 * Merge the replayed window into the live one: the live side wins on turn
 * collisions, entries at or after the live-observed open turn are dropped
 * (their live counterpart may still be accumulating), and the cap applies
 * after the join.
 */
export function mergeBackfill(st, temp, maxTurns) {
  const liveFloor = st.pendingTurn?.turn ?? st.currentTurn
  const incoming = liveFloor === undefined
    ? temp.window
    : temp.window.filter(entry => entry.turn !== undefined && entry.turn < liveFloor)
  const liveTurns = new Set(st.window.map(entry => entry.turn))
  const merged = [...incoming.filter(entry => !liveTurns.has(entry.turn)), ...st.window]
  st.window = merged.length > maxTurns ? merged.slice(merged.length - maxTurns) : merged
  st.titlePinned = st.titlePinned || temp.titlePinned
}

/** Distinct human message seqs across the summarized window, in append order. */
export function windowSeqs(st) {
  const seqs = []
  for (const entry of st.window) for (const seq of entry.seqs ?? []) if (!seqs.includes(seq)) seqs.push(seq)
  return seqs
}
