import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { gateSatisfied, rebaseGate } from '../gates.js'
import { emptyObservationState } from '../observe.js'
import { resolveSettings } from '../settings.js'

const settings = resolveSettings({
  debounceMinTurns: 5,
  debounceMinNewTokens: 100_000,
}, () => {})

const usage = (output, newWork = output, hasRequest = true) => ({ hasRequest, output, newWork })

describe('gateSatisfied', () => {
  it('stays closed and disarmed without any usage reading', () => {
    const st = emptyObservationState()
    const gate = st.gateRecap
    assert.equal(gateSatisfied(gate, st, settings, undefined), false)
    assert.equal(gate.tokenActive, false)
    assert.equal(gate.baselineOutput, 0)
  })

  it('arms on the first reported request at the current output position', () => {
    const st = emptyObservationState()
    const gate = st.gateRecap
    assert.equal(gateSatisfied(gate, st, settings, usage(500)), false)
    assert.equal(gate.tokenActive, true)
    assert.equal(gate.baselineOutput, 500)
  })

  it('never arms on an all-zero usage', () => {
    const st = emptyObservationState()
    const gate = st.gateRecap
    assert.equal(gateSatisfied(gate, st, settings, usage(0, 0, false)), false)
    assert.equal(gate.tokenActive, false)
  })

  it('opens on the turns delta alone, without any usage', () => {
    const st = emptyObservationState()
    st.turns = 5
    assert.equal(gateSatisfied(st.gateRecap, st, settings, undefined), true)
  })

  it('opens when the output delta reaches the threshold (boundary inclusive)', () => {
    const st = emptyObservationState()
    const gate = st.gateRecap
    gateSatisfied(gate, st, settings, usage(500))
    assert.equal(gateSatisfied(gate, st, settings, usage(100_500)), true)
    assert.equal(gateSatisfied(gate, st, settings, usage(100_499)), false)
  })

  it('ignores uncached-input spikes: the cache-cold restart case', () => {
    // 2026-10-20 racknerd regression: after a Host restart the first request
    // reported 131,877 uncached input tokens, but real output was 3,564.
    const st = emptyObservationState()
    const gate = st.gateRecap
    gateSatisfied(gate, st, settings, usage(0, 628_506))
    assert.equal(gateSatisfied(gate, st, settings, usage(3_564, 763_947)), false)
  })
})

describe('rebaseGate', () => {
  it('re-arms the gate at the current turn and output position', () => {
    const st = emptyObservationState()
    st.turns = 7
    const gate = st.gateRecap
    gate.tokenActive = true
    gate.baselineOutput = 100_000
    rebaseGate(gate, st, usage(900))
    assert.deepEqual(gate, { baselineTurns: 7, tokenActive: true, baselineOutput: 900 })
    assert.equal(gateSatisfied(gate, st, settings, usage(900)), false)
  })

  it('updates the turn baseline even when no usage reading exists', () => {
    const st = emptyObservationState()
    st.turns = 3
    const gate = st.gateRecap
    gate.tokenActive = true
    gate.baselineOutput = 900
    rebaseGate(gate, st, undefined)
    assert.equal(gate.baselineTurns, 3)
    assert.equal(gate.tokenActive, true)
    assert.equal(gate.baselineOutput, 900)
  })

  it('disarms the token condition when the rebased usage has no requests', () => {
    const st = emptyObservationState()
    st.turns = 1
    const gate = st.gateRecap
    gate.tokenActive = true
    gate.baselineOutput = 900
    rebaseGate(gate, st, usage(0, 0, false))
    assert.deepEqual(gate, { baselineTurns: 1, tokenActive: false, baselineOutput: 0 })
  })
})
