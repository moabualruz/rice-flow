// Fakes of the Temporal ports, recording every call, over the memory store with a controllable clock.
import { readFileSync } from 'node:fs';
import { feel as stubFeel } from '../../camunda/test/feel-compiler.mjs';
import { createMemoryStore } from '../../store/src/memory/index.ts';
import { createBpmnCompiler, createDmnReader } from '../src/compiler.ts';
import { createRuntimeServices } from '../src/services.ts';

export const T0 = Date.parse('2026-01-01T00:00:00.000Z');

export function fixture(name) {
  return { name, content: readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8') };
}

export function makeHarness({ reject = () => false, transport = () => {}, evaluator, feel = stubFeel } = {}) {
  let now = T0;
  const clock = { now: () => now, advance: (ms) => (now += ms) };
  const store = createMemoryStore({ clock: clock.now, claimPollMs: 10 });
  const calls = { deliveries: [], starts: [], signals: [], completions: [], schedules: new Map(), scheduleOps: [] };
  const gateway = {
    async deliverMessage(processInstanceKey, delivery) {
      transport(processInstanceKey, delivery);
      const verdict = reject(processInstanceKey, delivery) ? 'rejected' : 'accepted';
      calls.deliveries.push({ processInstanceKey, ...delivery, verdict });
      return verdict;
    },
    async startInstance(start) {
      calls.starts.push({ start });
    },
    async signal(processInstanceKey, input) {
      calls.signals.push({ processInstanceKey, ...input });
    },
  };
  const gone = new Set();
  const failOnce = new Set();
  const completion = {
    async complete(taskToken, result) {
      if (failOnce.delete(taskToken)) throw new Error('temporal unreachable');
      if (gone.has(taskToken)) return 'gone';
      calls.completions.push({ taskToken, result });
      return 'completed';
    },
  };
  const key = (r) => `${r.tenantId}|${r.bpmnProcessId}|${r.startEvent}`;
  const schedules = {
    async upsert(s) {
      calls.scheduleOps.push(['upsert', s.bpmnProcessId, s.startEvent, s.definitionKey]);
      calls.schedules.set(key(s), s);
    },
    async remove(r) {
      calls.scheduleOps.push(['remove', r.bpmnProcessId, r.startEvent]);
      calls.schedules.delete(key(r));
    },
    async list(r) {
      return [...calls.schedules.values()].filter((s) => s.tenantId === r.tenantId && s.bpmnProcessId === r.bpmnProcessId).map((s) => s.startEvent);
    },
  };
  const errors = [];
  calls.errors = errors;
  const services = createRuntimeServices({
    onError: (error) => errors.push(error),
    store,
    gateway,
    completion,
    schedules,
    bpmn: createBpmnCompiler({ feel }),
    dmn: createDmnReader(),
    ...(evaluator ? { evaluator } : {}),
  });
  return { store, clock, calls, gone, failOnce, schedules, ...services };
}

export const flush = () => new Promise((r) => setImmediate(r));
