import { recordValidatedExecution } from '@jovita-ai/runtime';
import { ToolContext } from './tool.js';
import type { JovitaApp } from './app.js';
import { validateValue } from './schema.js';

export async function runCli(app: JovitaApp, argv = process.argv.slice(2)): Promise<void> {
  const [toolId, rawInput] = argv;
  if (toolId === 'health') { process.stdout.write(JSON.stringify({ ok: true }) + '\n'); return; }
  const tool = app.tools().find(candidate => candidate.config.id === toolId);
  if (!tool) throw new Error(`Unknown tool: ${toolId ?? ''}`);
  const input = rawInput ? JSON.parse(rawInput) : {};
  const context = new ToolContext(app.config.id, tool.config.id, tool.config.uses);
  const preparedInput = await context.resources.prepareInput(input);
  const validatedInput = validateValue(tool.config.input, preparedInput, 'Tool input');
  const result = await tool.run(context, validatedInput);
  const validatedOutput = validateValue(tool.config.output, result, 'Tool output');
  // Capture is auxiliary: a disk failure must not turn a delivered provider
  // result into a failed command that a caller might submit and pay for again.
  let resources: Awaited<ReturnType<typeof context.resources.capturedResources>> = [];
  try { resources = await context.resources.capturedResources(validatedInput); }
  catch { process.stderr.write('Reusable resource capture unavailable; execution result is preserved.\n'); }
  await recordValidatedExecution({ toolId: app.config.id, version: app.config.version,
    operationId: tool.config.id, input: validatedInput, output: validatedOutput,
    resources });
  process.stdout.write(JSON.stringify(validatedOutput) + '\n');
}
