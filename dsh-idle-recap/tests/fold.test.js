import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  boundText, emptyObservationState, foldEvent, mergeBackfill, pendingTurnFor, textOfContent, windowSeqs,
} from '../observe.js'
import { resolveSettings } from '../settings.js'

const settings = resolveSettings({
  sweepSeconds: 10,
  recapIdleSeconds: 300,
  windowMaxTurns: 10,
  entryMaxChars: 200,
  debounceMinTurns: 5,
  debounceMinNewTokens: 100_000,
}, () => {})

const ev = (type, data, time = 1_000, seq = 1) => ({ type, data, time, seq })
const userMsg = (text, seq, turn) =>
  ev('user/message', { content: [{ type: 'text', text }], source: { kind: 'user' }, ...(turn === undefined ? {} : { turn }) }, 1_000, seq)
const assistantMsg = (text, seq, turn, interrupted) =>
  ev('assistant/message', { turn, interrupted, message: { content: [{ type: 'text', text }] } }, 1_000, seq)

describe('foldEvent window building', () => {
  it('collects human messages into the current turn; ignores synthetic sources', () => {
    const st = emptyObservationState()
    foldEvent(st, ev('turn/start', { turn: 3 }), settings)
    foldEvent(st, userMsg('hello', 7), settings)
    foldEvent(st, ev('user/message', { content: [{ type: 'text', text: 'x' }], source: { kind: 'compact-checkpoint' } }, 1_000, 8), settings)
    foldEvent(st, ev('user/message', { content: [{ type: 'text', text: 'x' }], source: { kind: 'time-context' } }, 1_000, 9), settings)
    foldEvent(st, ev('turn/end', { turn: 3 }, 2_000), settings)
    assert.equal(st.window.length, 1)
    assert.deepEqual(st.window[0], { turn: 3, user: 'hello', seqs: [7] })
  })

  it('joins multiple human messages of one turn and records every seq', () => {
    const st = emptyObservationState()
    foldEvent(st, ev('turn/start', { turn: 1 }), settings)
    foldEvent(st, userMsg('first', 2), settings)
    foldEvent(st, userMsg('second', 5), settings)
    foldEvent(st, ev('turn/end', { turn: 1 }, 2_000), settings)
    // The join passes through boundText, which collapses the newline to a space.
    assert.equal(st.window[0].user, 'first second')
    assert.deepEqual(st.window[0].seqs, [2, 5])
  })

  it('drops turns without a human message but still counts them', () => {
    const st = emptyObservationState()
    foldEvent(st, ev('turn/start', { turn: 4 }), settings)
    foldEvent(st, assistantMsg('model-driven output', 5, 4), settings)
    foldEvent(st, ev('turn/end', { turn: 4 }, 2_000), settings)
    assert.equal(st.turns, 1)
    assert.equal(st.window.length, 0)
  })

  it('keeps the last assistant text and the interrupted flag', () => {
    const st = emptyObservationState()
    foldEvent(st, ev('turn/start', { turn: 1 }), settings)
    foldEvent(st, userMsg('q', 2), settings)
    foldEvent(st, assistantMsg('partial', 3, 1), settings)
    foldEvent(st, assistantMsg('more', 4, 1, true), settings)
    foldEvent(st, ev('turn/end', { turn: 1 }, 2_000), settings)
    assert.deepEqual(st.window[0], { turn: 1, user: 'q', assistant: 'more', interrupted: true, seqs: [2] })
  })

  it('truncates entries to the configured character cap', () => {
    const st = emptyObservationState()
    foldEvent(st, ev('turn/start', { turn: 1 }), settings)
    foldEvent(st, userMsg('x'.repeat(500), 2), settings)
    foldEvent(st, ev('turn/end', { turn: 1 }, 2_000), settings)
    assert.equal(st.window[0].user.length, 200)
    assert.ok(st.window[0].user.endsWith('…'))
  })

  it('evicts the oldest turn beyond the window cap', () => {
    const st = emptyObservationState()
    for (let turn = 1; turn <= 11; turn += 1) {
      foldEvent(st, ev('turn/start', { turn }), settings)
      foldEvent(st, userMsg(`t${turn}`, turn), settings)
      foldEvent(st, ev('turn/end', { turn }, 2_000), settings)
    }
    assert.equal(st.window.length, 10)
    assert.equal(st.window[0].turn, 2)
    assert.equal(st.window.at(-1).turn, 11)
  })

  it('tracks pinning, approvals, activity and turn counters', () => {
    const st = emptyObservationState()
    foldEvent(st, ev('session/title', { source: { kind: 'user' } }), settings)
    assert.equal(st.titlePinned, true)
    foldEvent(st, ev('session/title', { title: 'x', source: { kind: 'provider' } }), settings)
    assert.equal(st.titlePinned, false)
    foldEvent(st, ev('approval/asked', {}), settings)
    foldEvent(st, ev('approval/asked', {}), settings)
    foldEvent(st, ev('approval/decided', {}), settings)
    foldEvent(st, ev('approval/decided', {}), settings)
    foldEvent(st, ev('approval/decided', {}), settings)
    assert.equal(st.openApprovals, 0)
    foldEvent(st, ev('some/unknown', {}, 5_000), settings)
    assert.equal(st.lastActivity, 5_000)
    assert.equal(st.turns, 0)
  })
})

describe('windowSeqs', () => {
  it('dedupes human seqs across entries in append order', () => {
    const st = emptyObservationState()
    st.window = [
      { turn: 1, user: 'a', seqs: [2, 5] },
      { turn: 2, user: 'b' },
      { turn: 3, user: 'c', seqs: [5, 9] },
    ]
    assert.deepEqual(windowSeqs(st), [2, 5, 9])
  })
})

describe('mergeBackfill', () => {
  const entry = (turn, text = `t${turn}`) => ({ turn, user: text })

  it('keeps backfilled turns strictly below the live floor and drops the rest', () => {
    const st = emptyObservationState()
    st.pendingTurn = { turn: 10 }
    const temp = emptyObservationState()
    temp.window = [entry(7), entry(8), entry(10), entry(11)]
    mergeBackfill(st, temp, 10)
    assert.deepEqual(st.window.map(e => e.turn), [7, 8])
  })

  it('lets the live window win on turn collisions', () => {
    const st = emptyObservationState()
    st.window = [{ turn: 5, user: 'live' }]
    const temp = emptyObservationState()
    temp.window = [entry(4), entry(5, 'stale')]
    mergeBackfill(st, temp, 10)
    assert.deepEqual(st.window.map(e => e.user), ['t4', 'live'])
  })

  it('keeps every backfilled turn when nothing is live yet', () => {
    const st = emptyObservationState()
    const temp = emptyObservationState()
    temp.window = [entry(1), entry(2), entry(3)]
    mergeBackfill(st, temp, 10)
    assert.deepEqual(st.window.map(e => e.turn), [1, 2, 3])
  })

  it('applies the cap after the join, keeping the newest tail', () => {
    const st = emptyObservationState()
    st.window = [entry(10), entry(11)]
    const temp = emptyObservationState()
    temp.window = [entry(1), entry(2), entry(3), entry(4), entry(5), entry(6), entry(7), entry(8), entry(9)]
    mergeBackfill(st, temp, 10)
    assert.equal(st.window.length, 10)
    assert.equal(st.window[0].turn, 2)
    assert.equal(st.window.at(-1).turn, 11)
  })

  it('propagates a backfilled pin to the live side', () => {
    const st = emptyObservationState()
    const temp = emptyObservationState()
    temp.titlePinned = true
    mergeBackfill(st, temp, 10)
    assert.equal(st.titlePinned, true)
  })
})

describe('pendingTurnFor', () => {
  it('reuses the open pair for the same turn and restarts on a new number', () => {
    const st = emptyObservationState()
    const first = pendingTurnFor(st, 1)
    assert.equal(pendingTurnFor(st, 1), first)
    assert.equal(pendingTurnFor(st, undefined), first)
    const second = pendingTurnFor(st, 2)
    assert.notEqual(second, first)
    assert.equal(second.turn, 2)
  })
})

describe('boundText', () => {
  it('collapses whitespace and trims', () => {
    assert.equal(boundText('a\n  b\t c ', 100), 'a b c')
  })
  it('keeps text at or below the cap unchanged', () => {
    assert.equal(boundText('x'.repeat(200), 200), 'x'.repeat(200))
  })
  it('truncates over-cap text with an ellipsis within the cap', () => {
    const out = boundText('x'.repeat(250), 200)
    assert.equal(out.length, 200)
    assert.ok(out.endsWith('…'))
  })
})

describe('textOfContent', () => {
  it('joins text blocks and skips non-text blocks', () => {
    const content = [
      { type: 'text', text: 'a' },
      { type: 'image', url: 'x' },
      { type: 'text', text: 'b' },
    ]
    assert.equal(textOfContent(content), 'a b')
  })
  it('returns an empty string for no text blocks', () => {
    assert.equal(textOfContent([{ type: 'image' }]), '')
  })
})
