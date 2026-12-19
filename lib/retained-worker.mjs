import { injectSenderArgv } from './security-core.mjs';
import { messageArgs, parseTurnRequest, snapshot } from './session-status.mjs';
import { retainedFields } from './state-ownership.mjs';

const denied = (error = 'session_unavailable') => ({ ok: false, error });
const uncertain = () => denied('delivery_uncertain');
const present = v => typeof v === 'string' && v.trim().length > 0;

function startReceipt(row) {
  return {
    ok: true, stage: 'ready', conversation_id: row.conversationId, follow_up_capable: true,
    run_id: row.runId, task_id: row.taskId, dispatch_id: row.dispatchId,
    parent_dispatch_id: row.parentDispatchId, next: { action: 'await', run_id: row.runId },
  };
}

function messageReceipt(row, id) {
  return { ok: true, conversation_id: row.conversationId, dispatch_id: row.dispatchId,
    message_id: id, delivery: 'accepted', next: { action: 'await', run_id: row.runId } };
}

/** Only the caller's original, signed pin and terminal are eligible. No raw CLI grants. */
export function createRetainedWorkers({ store, runJson, sender, bind, withContract, timeoutMs, ready }) {
  const read = async argv => {
    const res = await runJson([...argv, '--environment', 'local', '--json'], { timeoutMs: 10_000 });
    if (!res.ok || !res.envelope?.ok) throw new Error('session_unavailable');
    return res.envelope.result;
  };

  async function inspect(row) {
    const result = await read(['orchestration', 'worker-show', '--dispatch', row.dispatchId, '--full']);
    const status = snapshot(row, result);
    const { terminal: t, dispatch: d } = result;
    if (!t || t.executionHostId !== 'local' || t.orphaned !== false || t.connected !== true ||
        t.writable !== true || ![t.handle, t.worktreeId, t.tabId, t.leafId, t.ptyId, t.incarnationId].every(present) ||
        t.handle !== row.terminalHandle || d.assigneeHandle !== t.handle ||
        d.assigneePaneKey !== t.tabId + ':' + t.leafId ||
        d.processIncarnation !== t.ptyId + ':' + t.incarnationId) throw new Error('session_unavailable');

    const { agents } = await read(['agent', 'list', '--worktree', 'id:' + t.worktreeId]);
    const hits = agents.filter(a => a.kind === 'terminal' && a.worktreeId === t.worktreeId &&
      a.paneKey === d.assigneePaneKey);
    if (hits.length !== 1 || !present(hits[0].orcaSessionId)) throw new Error('session_unavailable');
    const identity = { worktreeId: t.worktreeId, paneKey: d.assigneePaneKey,
      processIncarnation: d.processIncarnation, orcaSessionId: hits[0].orcaSessionId };
    if (row.keepOpen && Object.keys(identity).some(k => identity[k] !== row[k])) throw new Error('session_unavailable');
    return { result, status, identity, state: hits[0].state };
  }

  // Only called during the original launch. Never enroll an old handle on first use.
  async function capture(row, senderHandle) {
    if (!present(senderHandle) || !present(row.dispatchId)) return null;
    for (let i = 0; i < 3; i++) {
      try {
        const { identity } = await inspect(row);
        return { ...identity, keepOpen: true, senderHandle, conversationId: row.dispatchId };
      } catch {
        if (i < 2) await new Promise(resolve => setTimeout(resolve, 350));
      }
    }
    return null;
  }

  async function status(clientKey, args) {
    if (!present(args.conversationId) || Object.keys(args).some(k => !['action', 'conversationId'].includes(k))) {
      return denied('invalid_conversation');
    }
    try {
      const row = await store.latest(clientKey, args.conversationId);
      const current = await inspect(row);
      const latest = await store.latest(clientKey, args.conversationId);
      if (latest.dispatchId !== row.dispatchId) return denied('stale_dispatch');
      return { ok: true, conversation_id: row.conversationId, ...current.status,
        agent_state: ['working', 'waiting', 'blocked', 'done'].includes(current.state) ? current.state : 'unknown', observed_at: new Date().toISOString(),
        ...(latest.pendingTurn ? { delivery: 'unconfirmed' } : {}) };
    } catch { return denied(); }
  }

  async function checkReady(row, action) {
    const { status, result, state } = await inspect(row);
    if (status.human_input !== 'clear' || result.terminal.agentWait !== null ||
        ['waiting', 'blocked'].includes(state)) return 'worker_waiting';
    if (action === 'message') {
      return state === 'working' && result.dispatch.status === 'dispatched' && status.outcome === 'in_progress' ? null : 'dispatch_inactive';
    }
    if (action === 'follow_up' && (!row.acceptedOutcome || row.acceptedOutcome !== status.outcome)) {
      return 'report_required';
    }
    if (!['completed', 'failed'].includes(result.dispatch.status) ||
        !['succeeded', 'failed'].includes(status.outcome) || state !== 'done') return 'worker_busy';
    const { wait } = await read(['terminal', 'wait', '--terminal', row.terminalHandle,
      '--for', 'tui-idle', '--timeout-ms', '1500']);
    return wait?.satisfied === true && wait.handle === row.terminalHandle ? null : 'worker_busy';
  }

  async function turn(clientKey, args, release) {
    const action = args.action;
    let request;
    try {
      request = release ? { action: 'release', dispatchId: args.dispatchId } : parseTurnRequest(args);
      if (Buffer.byteLength(request.spec ?? request.body ?? '') > 64 * 1024) return denied('request_too_large');
    } catch { return denied('invalid_request'); }
    let claim;
    try {
      claim = await store.reserve(clientKey, request);
    } catch (e) {
      return denied(['delivery_uncertain', 'stale_dispatch'].includes(e.message) ? e.message : 'session_unavailable');
    }
    if (claim.replay) return startReceipt(claim.replay);
    const { row, digest, messageId } = claim;
    if (messageId) return messageReceipt(row, messageId);
    const refuse = async code => {
      try { await store.finish(clientKey, row.dispatchId, digest); } catch { return uncertain(); }
      return denied(code);
    };
    let pin;
    try {
      await ready();
      pin = await sender();
      if (!pin || !present(pin.handle) || pin.handle !== row.senderHandle) return refuse('sender_changed');
      const reason = await checkReady(row, action);
      if (reason) return refuse(reason);
    } catch { return refuse('session_unavailable'); }

    // The mutation can outlive a disconnected client. Never clear a claim on ambiguous delivery.
    try {
      if (release) return await release(async () => (await checkReady(row, action)) === null);
      const mail = action === 'message';
      const argv = mail ? messageArgs(row.dispatchId, request.kind) : [
        'orchestration', 'worker-start', '--environment', 'local', '--run', row.runId,
        '--terminal', row.terminalHandle, '--keep-open', '--spec-file', '-', '--json', '--full',
      ];
      const sent = await runJson(injectSenderArgv(argv, pin.handle), {
        timeoutMs, injectSender: false, stdin: mail ? request.body : withContract(request.spec),
      });
      const env = sent.envelope;
      if (!sent.ok || !env?.ok) {
        if (env?.error?.effectsApplied === false || env?.error?.data?.effectsApplied === false) {
          return refuse(env.error.code === 'recipient_busy' ? 'recipient_busy' : 'delivery_refused');
        }
        return uncertain();
      }
      const r = env.result;
      if (mail) {
        const id = r.message?.id ?? r.messageId;
        if (!present(id)) return uncertain();
        await store.finish(clientKey, row.dispatchId, digest, id);
        return messageReceipt(row, id);
      }

      if (r.state !== 'ready' || r.stage !== 'input_accepted' || r.keptOpen !== true ||
          !present(r.dispatchId) || !present(r.taskId) || r.runId !== row.runId ||
          r.dispatchId === row.dispatchId || r.taskId === row.taskId) return uncertain();
      const child = { ...retainedFields(row), runId: r.runId, taskId: r.taskId, dispatchId: r.dispatchId,
        terminalHandle: row.terminalHandle, parentDispatchId: row.dispatchId, requestDigest: digest };
      delete child.launchKey;
      const { result } = await inspect(child);
      const resource = result.terminalResource;
      if (resource?.releaseState !== 'retained' || resource.retainedReason !== 'user_requested' ||
          resource.autoReleaseAt !== null || result.autoReleaseAt != null) return uncertain();
      const bound = await bind({
        clientKey, runId: child.runId, taskId: child.taskId, dispatchId: child.dispatchId,
        terminalHandle: child.terminalHandle, agent: row.agent, worktree: row.worktree, name: row.name,
        extra: { ...retainedFields(child), workerIsolation: false, workerCapabilityMinted: false },
      });
      if (!bound?.durable || !bound.ok || bound.conflict) return uncertain();
      return startReceipt(child);
    } catch { return uncertain(); }
  }
  return { capture, status, turn };
}
