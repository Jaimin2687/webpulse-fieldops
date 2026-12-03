import '../packages/pulse-core/bench/forecast.ts'
import {drive} from './forecast-fixture.js'

const transitions = drive('COMMUTER_TUNNEL')
const warning = transitions.find(event => event.to === 'PRE_DEGRADATION')
console.log(JSON.stringify({
  fixture: 'synthetic 1-second observations, seed 42026',
  tunnelWarningMs: warning?.atMs ?? null,
  leadToBlackoutMs: warning ? 28_000 - warning.atMs : null,
  elevatorTransitions: drive('ELEVATOR_FLAP').length,
}))
