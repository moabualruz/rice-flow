// The reducer entry: `step(ir, state, event, env)` returns the next state and the commands the adapter must execute.
// The input state is never mutated; the step works on a JSON copy.
import type { BpmnIr } from './ir.js';
import { Engine } from './scopes.js';
import { initialState } from './state.js';
import type { EngineEvent, EngineState, StepEnv, StepResult } from './types.js';

export function step(ir: BpmnIr, state: EngineState, event: EngineEvent, env: StepEnv): StepResult {
  if (event.inputId !== undefined && state.dedupe.includes(event.inputId)) return { state, commands: [] };
  const run = new Engine(ir, JSON.parse(JSON.stringify(state)) as EngineState, env);
  run.apply(event);
  return run.finish(event.inputId);
}

export function start(ir: BpmnIr, event: Extract<EngineEvent, { type: 'start' }>, env: StepEnv): StepResult {
  return step(ir, initialState(), event, env);
}
