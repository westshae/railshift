# railshift

> [!WARNING]
> ## Slop to trial a Ruby on Rails, Graphiti and Sorbet transpiler targeting Bun 1.5
>
> **The goal:** find out whether a real Rails API, including its Graphiti resources and Sorbet types, can be
> converted to TypeScript automatically and still behave the same. Existing transpilers tend to handle Rails or
> plain Ruby, but not Graphiti.
>
> **What "slop" means here:** the code was written by an AI (Claude) as an experiment. It is checked against real
> Rails responses and real Ruby (see [Tests](#tests)), but nobody has reviewed it line by line. Don't use it in production.

Transpiles a Rails + Graphiti application, with or without Sorbet/Tapioca, to TypeScript that runs on Bun 1.5+.
Both the tool and its output target Bun only.
The output is self-contained: one `.ts` file per Ruby file, plus the runtime it needs.

```sh
bun install
bun src/cli.ts check path/to/rails-app                 # what can't be transpiled, without writing anything
bun src/cli.ts build path/to/rails-app --out out/app   # transpile; add --spec to include RSpec files
bun src/cli.ts rbi   path/to/rails-app --out out/app   # only the Tapioca-style RBIs and type information
PORT=3000 DATABASE_DIR=./data bun out/app/index.ts     # run the result (in-memory database if DATABASE_DIR is unset)
```

`build` exits non-zero if anything was reported as an `error`. Constructs it can't translate get an error with the
file and line, and code that throws if reached. Skipped files (initializers, environments, rake tasks) are listed as warnings.

## Where types come from

| Source | Used for |
| --- | --- |
| `sig`, `T.let`, `T::Struct`, `T::Enum`, `T.type_alias` | parameter, return, ivar and local types |
| `sorbet/rbi/dsl`, `sorbet/rbi/shims` in the app | generated and dynamic methods |
| `db/schema.rb` | RBIs in Tapioca's layout, written to `<out>/sorbet/rbi/dsl` and used by the build |
| inference | locals and return types the above don't cover |

Types only choose a simpler spelling of the same operation (`a + b` when both are Integers). Everything else goes through
`rb.call(receiver, "name", args)`, which dispatches as Ruby does.

## Tests

`bun run test` (not `bun test`, which is Bun's own runner) runs everything in parallel at low priority, in about 30 seconds. It downloads `sorbet-runtime` once.

| Check | Compared with |
| --- | --- |
| `test/ruby.ts` | the same Ruby files run by real CRuby 3.4 (WebAssembly) and real `sorbet-runtime`; output must be identical |
| `test/conformance.ts` | responses recorded from the real Rails app in netrunnerdb-api-server |
| `test/spec.ts` | that app's own RSpec suite, transpiled and run on a small RSpec port |
| `test/blog.ts` | a strictly typed Rails + Graphiti + Sorbet app over HTTP; expected values written by hand |
| `test/types.ts` | `bun check` must reject deliberate misuse of the emitted types |
| `test/rbi.ts` | generated RBIs must parse in CRuby |

The two netrunnerdb checks need checkouts of <https://github.com/Null-Signal-Games/netrunnerdb-api-server>: set `NRDB`
to a current one and `NRDB_RECORDED` to commit `3897df93`. They are skipped, with a message, if missing.

## Differences from Ruby

- **Integer and Float are both JS numbers.** `2.0` is only kept apart from `2` where the type is known statically. Integers lose precision past 2^53.
- **Strings are immutable.** `s << "x"` becomes a reassignment, so other references to the same String don't see it.
- **Sorbet checks happen in `bun check`, not at runtime.** `sig`, `T.let` and `T.cast` don't raise. `T.must`, `T.absurd`, `T::Struct` props and `T::Enum` do.
- **`private` is not enforced** on dynamic calls, and `lambda?` is not available.
- **`$~` and `$1`** are per process, not per method.
- **One request at a time per process.** Database calls block, as in a single Puma thread.

## Not implemented

- Graphiti: nested sideposting (creating or changing related records in one request; linking an existing `belongs_to` works),
  cursor pagination, `filter_group`, `dependent:` filters, remote and polymorphic resources.
- Rails: views, jobs, mailers, Action Cable, initializers. PostgreSQL only, through PGlite.
- Ruby: reopening classes, `prepend`, `eval`, `catch`/`throw`, `retry`, pattern matching (`case/in`), refinements.
- `rspec_api_documentation` specs (`spec/acceptance`).
- Tapioca itself is never run. RBIs follow its layout, but only cover columns and associations.

## License and credits

[MIT](LICENSE). `runtime/graphiti.ts` is a port of parts of [Graphiti](https://github.com/graphiti-api/graphiti)
(MIT, © Lee Richmond); its notice is in [runtime/THIRD_PARTY_NOTICES.md](runtime/THIRD_PARTY_NOTICES.md) and is copied into every converted app.
Checking output against the real app is an idea borrowed from [Roundhouse](https://github.com/roundhouse-rb/roundhouse).
