import crypto from 'node:crypto';
import path from 'node:path';
import { applyProgressEvent, createInitialProgress } from './progress-tracker.mjs';
import {
  runFixWorkflow,
  runPlanDirectoryWorkflow,
  runQueueWorkflow,
  runSpecWorkflow,
  runTestWorkflow,
} from './workflows.mjs';

const MAX_EVENTS = 500;
const ACTIVE_STATUSES = new Set(['running', 'awaiting_approval']);

function makeJobId() {
  return `job_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
}

/**
 * Decoupled asynchronous job manager so closing/reloading an MCP App iframe
 * never kills an in-flight 7B/14B run and state survives in SessionStore.
 */
export class JobManager {
  constructor({ sessionStore, mcpClientFactory, onEvent = null }) {
    this.sessionStore = sessionStore;
    this.mcpClientFactory = mcpClientFactory;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.jobs = new Map();
  }

  _pushEvent(job, event) {
    const entry = {
      index: job.events.length,
      ts: new Date().toISOString(),
      ...event,
    };
    job.events.push(entry);
    if (job.events.length > MAX_EVENTS) {
      const overflow = job.events.length - MAX_EVENTS;
      job.events.splice(0, overflow);
      job.baseCursor += overflow;
    }
    applyProgressEvent(job.progress, entry);
    if (this.onEvent) {
      this.onEvent({ jobId: job.jobId, sessionId: job.sessionId, status: job.status, event: entry });
    }
  }

  getActiveJobForSession(sessionId) {
    for (const job of this.jobs.values()) {
      if (job.sessionId === sessionId && ACTIVE_STATUSES.has(job.status)) {
        return job;
      }
    }
    return null;
  }

  listActiveJobs() {
    const out = [];
    for (const job of this.jobs.values()) {
      if (ACTIVE_STATUSES.has(job.status)) {
        out.push({
          jobId: job.jobId,
          sessionId: job.sessionId,
          mode: job.mode,
          status: job.status,
          startedAt: job.startedAt,
          pendingPlan: job.pendingPlan,
        });
      }
    }
    return out;
  }

  async startJob({ sessionId, mode, params = {} }) {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const existingActive = this.getActiveJobForSession(sessionId);
    if (existingActive) {
      throw new Error(`Session "${sessionId}" already has an active job (${existingActive.jobId}).`);
    }

    const jobId = makeJobId();
    const controller = new AbortController();
    const job = {
      jobId,
      sessionId,
      mode: mode || session.settings?.mode || 'run',
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      controller,
      mcpClient: null,
      events: [],
      baseCursor: 0,
      pendingPlan: null,
      pendingPlanMsgId: null,
      approvalResolver: null,
      result: null,
      error: null,
    };
    this.jobs.set(jobId, job);

    const promptSummary =
      job.mode === 'plan-dir'
        ? `Run plan: ${params.planDir || session.planDir || ''}${params.startFromPhase ? ` (from phase ${params.startFromPhase})` : ''}`
        : job.mode === 'test'
          ? `Generate tests (14B): ${params.targetFile || ''}`
          : job.mode === 'fix'
            ? `Fix log: ${params.logFile || ''}`
            : job.mode === 'queue'
              ? `Run queue: ${params.queueFile || ''}`
              : String(params.task || '').trim();

    job.progress = createInitialProgress({
      mode: job.mode,
      startedAt: job.startedAt,
      summary: promptSummary,
    });

    await this.sessionStore.appendMessage(sessionId, {
      role: 'user',
      kind: 'prompt',
      text: promptSummary || `Job ${job.mode}`,
      payload: { mode: job.mode, jobId },
    });

    await this.sessionStore.updateSession(sessionId, {
      activeJob: { jobId, status: 'running', mode: job.mode },
      lastStatus: 'running',
      ...(params.repoDir ? { repoDir: params.repoDir } : {}),
      ...(params.planDir ? { planDir: params.planDir } : {}),
    });

    this._pushEvent(job, { stage: 'job_started', mode: job.mode, summary: promptSummary });

    // Launch execution detached from the RPC response so startJob returns in <50ms
    void this._runJob(job, session, params);

    return {
      jobId,
      sessionId,
      mode: job.mode,
      status: job.status,
      startedAt: job.startedAt,
    };
  }

  async _runJob(job, session, params) {
    const repoDir = path.resolve(params.repoDir || session.repoDir || process.cwd());
    const settings = { ...(session.settings || {}), ...(params.settings || {}) };
    const autoApprove = params.autoApprove ?? settings.autoApprove ?? false;
    const dryRun = params.dryRun ?? settings.dryRun ?? false;
    const allowDirty = Boolean(params.allowDirty ?? settings.allowDirty ?? false);
    const verifyCmd = params.verifyCmd !== undefined ? params.verifyCmd : settings.verifyCmd || '';
    const web = Boolean(params.web ?? settings.web ?? false);
    const webQuery = params.webQuery || '';
    const webProvider = params.webProvider || settings.webProvider || '';
    const numCtx = Number.isInteger(params.numCtx) ? params.numCtx : settings.numCtx || 8192;
    const maxSteps = Number.isInteger(params.maxSteps) ? params.maxSteps : settings.maxSteps || 5;
    const hasExplicitMaxMinutes = Number.isInteger(params.maxMinutes) && params.maxMinutes > 0;
    const maxMinutes = hasExplicitMaxMinutes ? params.maxMinutes : settings.maxMinutes || 15;

    const allowedRoots = [repoDir];
    if (params.logFile) allowedRoots.push(path.dirname(path.resolve(params.logFile)));
    if (params.specPath) allowedRoots.push(path.dirname(path.resolve(params.specPath)));
    if (params.planDir) allowedRoots.push(path.resolve(params.planDir));

    let mcpClient = null;
    try {
      mcpClient = await this.mcpClientFactory({
        allowedRoots,
        abortSignal: job.controller.signal,
        onProgress: (p) => this._pushEvent(job, { stage: 'progress', ...p }),
      });
      job.mcpClient = mcpClient;
      if (job.controller.signal.aborted) {
        if (typeof mcpClient?.close === 'function') {
          await mcpClient.close('Cancelled by user.');
        }
        const abortErr = new Error('Cancelled by user.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const confirmPlan = async (plan) => {
        if (autoApprove || dryRun) return true;
        if (job.controller.signal.aborted) return false;
        const planMsg = await this.sessionStore.appendMessage(job.sessionId, {
          role: 'assistant',
          kind: 'plan',
          payload: { jobId: job.jobId, ...plan, approval: 'pending' },
        });
        job.pendingPlan = { ...plan, messageId: planMsg.id };
        job.pendingPlanMsgId = planMsg.id;
        job.status = 'awaiting_approval';
        await this.sessionStore.updateSession(job.sessionId, {
          activeJob: { jobId: job.jobId, status: 'awaiting_approval', mode: job.mode },
          lastStatus: 'awaiting_approval',
        });
        this._pushEvent(job, { stage: 'awaiting_approval', plan });

        const approved = await new Promise((resolve) => {
          job.approvalResolver = resolve;
          const onAbort = () => {
            if (job.approvalResolver) {
              const fn = job.approvalResolver;
              job.approvalResolver = null;
              fn(false);
            }
          };
          job.controller.signal.addEventListener('abort', onAbort, { once: true });
        });

        job.pendingPlan = null;
        await this.sessionStore.updateMessage(job.sessionId, planMsg.id, {
          payload: { approval: approved ? 'approved' : 'rejected' },
        });
        if (!approved) {
          job.status = 'cancelled';
          return false;
        }
        job.status = 'running';
        await this.sessionStore.updateSession(job.sessionId, {
          activeJob: { jobId: job.jobId, status: 'running', mode: job.mode },
          lastStatus: 'running',
        });
        this._pushEvent(job, { stage: 'plan_approved' });
        return true;
      };

      const onEvent = (ev) => {
        this._pushEvent(job, ev);
        if (ev.stage === 'branch_ready' && ev.branch) {
          void this.sessionStore.updateSession(job.sessionId, {
            activeBranch: ev.branch,
            ...(ev.baseBranch ? { baseBranch: ev.baseBranch } : {}),
          });
        }
        if (ev.stage === 'step_committed' || ev.stage === 'step_rolled_back' || ev.stage === 'phase_done') {
          void this.sessionStore.appendMessage(job.sessionId, {
            role: 'assistant',
            kind: 'step_event',
            payload: { jobId: job.jobId, ...ev },
          });
        }
        if (ev.stage === 'web_research_done' && ev.ok) {
          void this.sessionStore.appendMessage(job.sessionId, {
            role: 'assistant',
            kind: 'web_research',
            payload: { jobId: job.jobId, provider: ev.provider, sources: ev.sources },
          });
        }
      };

      let result;
      const common = {
        mcpClient,
        repoDir,
        verifyCmd,
        dryRun,
        allowDirty,
        yes: autoApprove,
        maxSteps,
        maxMinutes,
        numCtx,
        codeModel: params.codeModel || settings.codeModel || undefined,
        verifyModel: params.verifyModel || settings.verifyModel || undefined,
        web,
        webQuery,
        webProvider,
        confirmPlan,
        onEvent,
        abortSignal: job.controller.signal,
      };

      if (job.mode === 'plan-dir') {
        const planMaxMinutes = hasExplicitMaxMinutes
          ? params.maxMinutes
          : Number.isInteger(settings.planMaxMinutes) && settings.planMaxMinutes > 0
            ? settings.planMaxMinutes
            : null;
        result = await runPlanDirectoryWorkflow({
          ...common,
          maxMinutes: planMaxMinutes,
          planDir: params.planDir || session.planDir,
          continueOnError: Boolean(params.continueOnError ?? settings.continueOnError ?? false),
          startFromPhase: params.startFromPhase ?? null,
          selectedPhases: Array.isArray(params.selectedPhases) ? params.selectedPhases : null,
        });
      } else if (job.mode === 'test') {
        result = await runTestWorkflow({
          ...common,
          targetFile: params.targetFile,
          outputFile: params.outputFile,
          overwrite: Boolean(params.overwrite),
        });
      } else if (job.mode === 'fix') {
        result = await runFixWorkflow({
          ...common,
          logFile: params.logFile,
          explicitFiles: Array.isArray(params.explicitFiles) ? params.explicitFiles : [],
        });
      } else if (job.mode === 'queue') {
        result = await runQueueWorkflow({
          ...common,
          queueFile: params.queueFile,
        });
      } else {
        result = await runSpecWorkflow({
          ...common,
          task: params.task,
          specPath: params.specPath,
          specText: params.specText || '',
          explicitFiles: Array.isArray(params.explicitFiles) ? params.explicitFiles : [],
        });
      }

      job.result = result;
      job.status = result?.status || 'completed';
      job.finishedAt = new Date().toISOString();
      const finishedProgress = structuredClone(job.progress);
      applyProgressEvent(finishedProgress, { stage: 'job_finished', status: job.status, ts: job.finishedAt });

      await this.sessionStore.appendMessage(job.sessionId, {
        role: 'assistant',
        kind: 'report',
        payload: {
          jobId: job.jobId,
          status: result?.status,
          mode: result?.mode || job.mode,
          branch: result?.branch || null,
          steps: result?.steps || null,
          results: result?.results || null,
          review: result?.review || null,
          diffStat: result?.diffStat || '',
          blockedReason: result?.blockedReason || null,
          webResearch: result?.webResearch
            ? {
                ok: result.webResearch.ok,
                provider: result.webResearch.provider,
                sources: result.webResearch.sources,
                skipped: result.webResearch.skipped,
                reason: result.webResearch.reason,
              }
            : null,
          durationMs: result?.durationMs || 0,
          progress: finishedProgress,
        },
      });

      await this.sessionStore.updateSession(job.sessionId, {
        activeJob: null,
        lastStatus: job.status,
        ...(result?.branch?.branch ? { activeBranch: result.branch.branch } : {}),
        ...(result?.branch?.baseBranch ? { baseBranch: result.branch.baseBranch } : {}),
      });
      this._pushEvent(job, { stage: 'job_finished', status: job.status });
    } catch (err) {
      if (job.controller.signal.aborted) {
        job.status = 'cancelled';
        job.error = 'Cancelled by user.';
        job.finishedAt = new Date().toISOString();
        const finishedProgress = structuredClone(job.progress);
        applyProgressEvent(finishedProgress, {
          stage: 'job_finished',
          status: 'cancelled',
          ts: job.finishedAt,
        });
        await this.sessionStore.appendMessage(job.sessionId, {
          role: 'assistant',
          kind: 'report',
          payload: {
            jobId: job.jobId,
            mode: job.mode,
            status: 'cancelled',
            blockedReason: 'Cancelled by user.',
            progress: finishedProgress,
          },
        });
        await this.sessionStore.updateSession(job.sessionId, {
          activeJob: null,
          lastStatus: 'cancelled',
        });
        this._pushEvent(job, { stage: 'job_finished', status: 'cancelled' });
      } else {
        job.error = err?.message || String(err);
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        const finishedProgress = structuredClone(job.progress);
        applyProgressEvent(finishedProgress, { stage: 'job_finished', status: job.status, error: job.error, ts: job.finishedAt });
        await this.sessionStore.appendMessage(job.sessionId, {
          role: 'assistant',
          kind: 'error',
          text: job.error,
          payload: { jobId: job.jobId, status: job.status, progress: finishedProgress },
        });
        await this.sessionStore.updateSession(job.sessionId, {
          activeJob: null,
          lastStatus: job.status,
        });
        this._pushEvent(job, { stage: 'job_finished', status: job.status, error: job.error });
      }
    } finally {
      job.approvalResolver = null;
      job.pendingPlan = null;
      job.mcpClient = null;
      if (mcpClient && typeof mcpClient.close === 'function') {
        try {
          await mcpClient.close('Job finished.');
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  pollJob(jobId, cursor = 0) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }
    const startIdx = Math.max(0, (Number.isInteger(cursor) ? cursor : 0) - job.baseCursor);
    const slice = job.events.slice(startIdx);
    const nextCursor = job.baseCursor + job.events.length;
    return {
      jobId: job.jobId,
      sessionId: job.sessionId,
      mode: job.mode,
      status: job.status,
      cursor: nextCursor,
      events: slice,
      pendingPlan: job.pendingPlan,
      progress: job.progress,
      result: job.result,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    };
  }

  approvePlan(jobId, approved) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (!job.approvalResolver || job.status !== 'awaiting_approval') {
      throw new Error(`Job "${jobId}" is not awaiting approval (status=${job.status}).`);
    }
    const resolve = job.approvalResolver;
    job.approvalResolver = null;
    resolve(Boolean(approved));
    return { jobId, approved: Boolean(approved), status: approved ? 'running' : 'cancelled' };
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (!ACTIVE_STATUSES.has(job.status)) {
      return { jobId, cancelled: false, status: job.status };
    }
    job.controller.abort();
    if (job.mcpClient && typeof job.mcpClient.close === 'function') {
      void job.mcpClient.close('Cancelled by user.');
    }
    if (job.approvalResolver) {
      const resolve = job.approvalResolver;
      job.approvalResolver = null;
      resolve(false);
    }
    this._pushEvent(job, { stage: 'cancel_requested' });
    return { jobId, cancelled: true, status: 'cancelling' };
  }
}
