// bpmn-moddle ships element types under `bpmn-moddle/types` but none for its entry; this declares the constructor it exports.
declare module 'bpmn-moddle' {
  export class BpmnModdle {
    constructor(packages?: Record<string, unknown>, options?: Record<string, unknown>);
  }
}
