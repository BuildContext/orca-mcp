/** Build discovery and routing together so a split client cannot call hidden tools. */
import { ACTION_ANNOTATIONS, STRUCTURED_OUTPUT_ACTIONS, resolveOrcaAction } from './audit.mjs';
import { hsOrchHealth } from './hs-orch.mjs';
import { CLI_PREFIX_TIERS } from './toolsets.mjs';

const mailbox = ['runId', 'waitMs', 'ack', 'types', 'peek'];
// Internal operation -> public schema. Add new operations here after their
// handler, capability tier and action annotations are available.
const operations = {
  health: { fields: ['verbose'] },
  guide: { fields: [] },
  check: { fields: [...mailbox, 'all'] },
  dispatch: {
    fields: ['spec', 'objective', 'agent', 'worktree', 'name', 'repo', 'setup', 'baseBranch', 'runId'],
    required: ['spec'],
  },
  await: { fields: mailbox, required: ['runId'] },
  release: { fields: ['dispatchId', 'terminalHandle', 'taskId'] },
  cli: { fields: ['args', 'timeoutMs', 'cwd'], required: ['args'] },
  orch: { fields: ['command', 'params'], required: ['command'] },
  hs: { name: 'memory', fields: ['command', 'params'], required: ['command'] },
};

const instructions = {
  unified: 'Single tool `orca` + action. ',
  both: 'Use `orca` + action or a listed orca_<action> tool without the action field. ',
  split: 'Translate action examples to listed orca_<action> tools, omitting the action field. ',
};

export function parseToolMode(value = 'unified') {
  if (!Object.hasOwn(instructions, value)) {
    throw new Error('ORCA_BRIDGE_TOOL_MODE must be unified, both or split');
  }
  return value;
}

function namedTool(unified, action, { name = action, fields, required = [] }, commands) {
  const { note, ...annotations } = ACTION_ANNOTATIONS[action];
  const properties = Object.fromEntries(fields.map(key => [key, unified.inputSchema.properties[key]]));
  if (commands) properties.command = { type: 'string', enum: commands };
  return {
    name: 'orca_' + name,
    description: note,
    annotations,
    inputSchema: { type: 'object', additionalProperties: false, properties, required },
    ...(STRUCTURED_OUTPUT_ACTIONS.has(action) ? { outputSchema: unified.outputSchema } : {}),
  };
}

export function createToolSurface({ mode, unified, gate, hostConfig }) {
  const tools = mode === 'split' ? [] : [unified];
  const routes = new Map();
  if (mode !== 'unified') {
    const commands = hsOrchHealth(hostConfig).commands;
    for (const [action, schema] of Object.entries(operations)) {
      if ((action === 'orch' || action === 'hs') && !commands?.[action]) continue;
      // CLI has no single tier. Check the actual argv again at execution.
      const available = action === 'cli'
        ? CLI_PREFIX_TIERS.some(row => gate.enabled.has(row.tier))
        : gate.evaluate(action).ok;
      if (!available) continue;
      const tool = namedTool(unified, action, schema, commands?.[action]);
      tools.push(tool);
      routes.set(tool.name, { action, properties: tool.inputSchema.properties });
    }
  }

  function resolve(name, args) {
    const route = routes.get(name);
    // orca_check predates named tools and historically ignores extra fields.
    if (route && !(mode === 'both' && name === 'orca_check')) {
      const { action, properties } = route;
      if (Object.hasOwn(args, 'action')) return { action, error: 'Named tools do not accept an action selector' };
      if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k))) {
        return { action, error: 'Unexpected arguments for named tool' };
      }
      return { action };
    }
    if (mode === 'split') return { action: null, error: 'Unknown or unavailable tool in split mode' };

    const action = resolveOrcaAction(name, args);
    if (name === 'orca' && !Object.hasOwn(ACTION_ANNOTATIONS, action)) {
      return { action, error: `unknown action "${args.action}". Use health|dispatch|await|release|guide|check|cli|orch|memory` };
    }
    return { action };
  }

  return { tools, resolve, instructions: instructions[mode] };
}
