// typeRef parsing: a DMN typeRef is a FEEL type name (`number`, `date and time`), a generic FEEL type
// (`list<number>`, `context<a: string>`, `range<date>`, `function<number> -> string`), an XML Schema alias the TCK uses
// (`dateTime`, `dayTimeDuration`), an item definition name, or an imported item definition (`prefix.tPerson`). Item
// definition names become `named` types keyed by namespace and path, so one registry serves every model.
import type { FeelType } from '@moabualruz/rice-flow-feel';

export function itemKey(namespace: string, ...path: string[]): string {
  return JSON.stringify([namespace, ...path]);
}

const BUILTIN: Record<string, FeelType> = {
  Any: { kind: 'any' },
  Null: { kind: 'null' },
  number: { kind: 'number' },
  string: { kind: 'string' },
  boolean: { kind: 'boolean' },
  date: { kind: 'date' },
  time: { kind: 'time' },
  'date and time': { kind: 'dateTime' },
  'days and time duration': { kind: 'daysTimeDuration' },
  'years and months duration': { kind: 'yearsMonthsDuration' },
  context: { kind: 'context', fields: [] },
  list: { kind: 'list', item: { kind: 'any' } },
  range: { kind: 'range', item: { kind: 'any' } },
  function: { kind: 'function', result: { kind: 'any' } },
  // XML Schema names used by older models and the TCK.
  dateTime: { kind: 'dateTime' },
  dayTimeDuration: { kind: 'daysTimeDuration' },
  yearMonthDuration: { kind: 'yearsMonthsDuration' },
  decimal: { kind: 'number' },
  integer: { kind: 'number' },
  double: { kind: 'number' },
};

/** Resolves an item definition name (possibly import-prefixed) to its registry key, or undefined. */
export type NameResolver = (name: string) => string | undefined;

export function builtinType(name: string): FeelType | undefined {
  const plain = name.replace(/^(feel|xsd|FEEL):/, '');
  return BUILTIN[plain.replace(/\s+/g, ' ')];
}

/** Parses a typeRef. Unknown names resolve through `resolveName`; an unresolvable name is undefined. */
export function parseTypeRef(text: string, resolveName: NameResolver): FeelType | undefined {
  const parser = new TypeParser(text.trim(), resolveName);
  try {
    const type = parser.type();
    return parser.done() ? type : undefined;
  } catch {
    return undefined;
  }
}

class TypeParser {
  private pos = 0;
  constructor(
    private readonly src: string,
    private readonly resolveName: NameResolver,
  ) {}

  done(): boolean {
    this.skip();
    return this.pos === this.src.length;
  }

  private skip(): void {
    while (/\s/.test(this.src[this.pos] ?? '')) this.pos++;
  }

  private eat(token: string): boolean {
    this.skip();
    if (this.src.startsWith(token, this.pos)) {
      this.pos += token.length;
      return true;
    }
    return false;
  }

  private expect(token: string): void {
    if (!this.eat(token)) throw new Error(`expected ${token}`);
  }

  /** A name up to a structural character. */
  private name(): string {
    this.skip();
    const m = /^[^<>,:()]+/.exec(this.src.slice(this.pos));
    if (!m) throw new Error('expected a name');
    this.pos += m[0].length;
    return m[0].trim().replace(/\s+/g, ' ');
  }

  type(): FeelType {
    const save = this.pos;
    const head = this.name();
    this.skip();
    if (this.src[this.pos] === '<' && ['list', 'range', 'context', 'function'].includes(head)) {
      this.expect('<');
      if (head === 'list' || head === 'range') {
        const item = this.type();
        this.expect('>');
        return { kind: head, item };
      }
      if (head === 'context') {
        const fields: { name: string; type: FeelType }[] = [];
        if (!this.eat('>')) {
          do {
            const field = this.name();
            this.expect(':');
            fields.push({ name: field, type: this.type() });
          } while (this.eat(','));
          this.expect('>');
        }
        return { kind: 'context', fields };
      }
      const parameters: FeelType[] = [];
      if (!this.eat('>')) {
        do parameters.push(this.type());
        while (this.eat(','));
        this.expect('>');
      }
      this.expect('->');
      return { kind: 'function', parameters, result: this.type() };
    }
    const builtin = builtinType(head);
    if (builtin) return builtin;
    const key = this.resolveName(head);
    if (key === undefined) {
      this.pos = save;
      throw new Error(`unknown type ${head}`);
    }
    return { kind: 'named', name: key };
  }
}
