// Origami lift stub: private-registry content-search engine used only
// by Proton's auxiliary content-search worker. Origami search is the
// Rust FTS index; this feature stays disabled in the lift. Exports
// mirror every name the mail app imports (enums as key-returning
// proxies, builders as no-op classes) so webpack resolves cleanly.
function enumOf() {
  return new Proxy(
    {},
    {
      get: (_t, p) => (typeof p === 'string' ? p : undefined),
    },
  );
}

class Stub {
  constructor() {}
}

class Document {
  constructor() {}
  add() {}
  remove() {}
  search() {
    return [];
  }
}

class QueryOptionsStub {
  setScoringMethod() {}
  setImplicitTermFunction() {}
  setRanking() {}
}

async function initFoundation() {
  return {};
}

module.exports = {
  Document,
  Engine: Stub,
  Expression: Stub,
  Func: Stub,
  TermValue: Stub,
  TextIndex: Stub,
  ProcessorConfig: Stub,
  BooleanIndex: Stub,
  IntegerIndex: Stub,
  TagIndex: Stub,
  Value: Stub,
  setPanicHook: () => {},
  enableTracing: () => {},
  Highlighting: enumOf(),
  QueryOptions: QueryOptionsStub,
  ScoringMethod: enumOf(),
  ImplicitTermFunction: enumOf(),
  Ranking: enumOf(),
  SerDes: enumOf(),
  CleanupEventKind: enumOf(),
  SearchEventKind: enumOf(),
  WriteEventKind: enumOf(),
  ExportEventKind: enumOf(),
  default: initFoundation,
};
