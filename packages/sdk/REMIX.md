# Reusable resources

Remix uses a tool's normal input schema and execution handler. `runCli()` captures
validated input, effective settings and output metadata into a private runtime
record. The author reviews what becomes public in a Library entry. Capturing a
record never publishes it or approves spending.

Stateless JSON workflows and workspace file inputs need no separate Remix
declaration. The runtime binds shared files to named input locations, including
nested JSON pointers such as `json:/tracks/0/media`. Settings beside a file remain
editable data; private file paths are not copied into the public recipe.

## Stateful tools

Use `ctx.resources` as the ordinary local state API for portable definitions and
editable files. There is no second export/restore command to implement:

```ts
// In the normal create operation:
const template = await ctx.resources.create('template', {
  columns: 2,
  palette: { foreground: '#224433', background: '#f7f4ed' },
}, templateDirectory);

// In the normal render operation:
const record = await ctx.resources.get(input.template);
return render(record.definition, record.root, input.heading);
```

When a used record is bound to the operation input, `runCli()` captures its
portable definition and current project files. During Remix, the standard runner
imports the approved `.jovita-resource.json` input into independent buyer-local
state before invoking that same handler. The creator keeps using a record handle;
the author’s handle is never shared. Keep paths relative inside project files and
use the returned `root` to access them. Connections, authorization and hosting
identities stay outside portable resource definitions.

Supported resource roles are `identity`, `style`, `composition`, `source`,
`template` and `project`. A result image or PDF stays a finished result; it does
not become an editable identity, template or project merely because it is shared.

Existing CLIs with their own opaque state stores continue to run, but the runtime
cannot infer the meaning of a private record ID. They need a format adapter or a
migration to the ordinary shared state API. Missing editable sources remain
reference-based support and must be shown before paid execution. Unknown original
settings for a manual upload remain unknown.

## Workflows and retries

The agent receives a versioned recipe in task context, checks current tool
releases, inputs, connections and prices, then invokes signed operations normally.
For repeated uses of the same operation, it supplies the reserved
`--jovita-remix-stage <id>` option. The runtime strips that option before invoking
the creator CLI. Checkpoints identify each stage and preserve provider job IDs;
an uncertain provider outcome must be recovered rather than submitted again.

The resource format contains data and files, never a restore shell command.
Import does not execute project files. Capture failure preserves a delivered tool
result rather than making it appear failed and encouraging another paid call.

These contracts are under local validation. They do not claim pixel-identical
generation or verified restoration for every third-party CLI.
