/**
 * Host half of the research workbench.
 *
 * - one local JSON database under the DSH profile (never uploaded)
 * - one loopback-only HTTP API for the full-page Client workbench
 * - one agent tool that drives the same operations (create a task, advance a
 *   stage, fork from a stage, run the pre-flight validation)
 *
 * The validating "sub-agent" is one isolated model call without tools
 * (lib/validator.js); deterministic checks run in the Host and never depend on
 * a model, so a machine without a configured route still gets real answers.
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { openStore } from './lib/db.js'
import { ResearchService } from './lib/service.js'
import { dictionary, normalizeLang } from './lib/i18n.js'
import * as seed from './lib/seed/index.js'
import { listPresets, readBrief, runAgentTurn, runStageExecutor, stagePrompt, executorAvailability } from './lib/executor.js'

export const inject = ['tools']

// Gate actions the autonomous runner performs itself; an executor agent calling them
// while a run is live would be signing off its own work.
const RUNNER_OWNED_ACTIONS = new Set([
  'audit_stage', 'review_stage', 'accept_stage', 'reopen_stage', 'resolve_escalation',
])

const VERSION = '0.1.0'

function resolveDataDir(config) {
  if (typeof config?.dataDir === 'string' && config.dataDir.trim() !== '' && isAbsolute(config.dataDir.trim())) {
    return config.dataDir.trim()
  }
  const profileDir = process.env.DSH_PROFILE_DIR
    || join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop')
  return join(profileDir, 'dsh-research-workbench')
}

function sameOrigin(request) {
  const origin = request.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  const host = request.headers.host
  try { return new URL(origin).host === host } catch { return false }
}

function isLoopbackRequest(request) {
  const address = request.socket?.remoteAddress ?? ''
  return address === ''
    || address === '::1'
    || address === '127.0.0.1'
    || address.startsWith('127.')
    || address === '::ffff:127.0.0.1'
    || address.endsWith('::1')
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  response.end(text)
}

async function readJsonBody(request, limit = 2 * 1024 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new Error(service.t('h.err.bodyTooLarge'))
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function actionHandler(service, ctx) {
  return async (type, payload = {}) => {
    switch (type) {
      case 'task.create': return service.createTask(payload)
      case 'task.delete': return service.deleteTasks(payload.taskIds, { force: payload.force === true })
      case 'task.deleteImpact': return service.deletionImpact(payload.taskIds)
      case 'task.snapshot.update': return service.updateTaskSnapshot(payload.taskId, payload)
      case 'task.start': return service.startTask(payload.taskId)
      case 'task.resume': return service.resumeTask(payload.taskId)
      case 'task.stage.audit': return service.auditStage(payload.taskId, payload.index)
      case 'task.stage.review': return service.reviewStage(payload.taskId, payload)
      case 'task.rebase': return service.rebaseTask(payload.taskId)
      case 'task.stage.reopen': return service.reopenStage(payload.taskId, payload)
      case 'task.stage.escalate': return service.escalateStage(payload.taskId, payload)
      // Recovery from an escalated stage: retry the run, retry with a reopen, or hand it to
      // the user. Without these three the task had no way forward at all.
      case 'task.escalation.retry': return service.retryAfterEscalation(payload.taskId, payload)
      case 'task.escalation.manual': return service.handleEscalationManually(payload.taskId, payload)
      case 'task.stage.resolve': return service.resolveEscalation(payload.taskId, payload)
      case 'task.stage.accept': return service.acceptStage(payload.taskId, payload)
      case 'task.acknowledge': return service.acknowledgeRisks(payload.taskId)
      case 'task.stage.complete': return service.completeStage(payload.taskId, payload)
      case 'task.validate': {
        const task = service.findTask(payload.taskId)
        return service.validateTaskPreflight(task)
      }
      case 'task.fork': return service.forkTask(payload.taskId, payload)
      case 'task.duplicate': return service.duplicateTask(payload.taskId, payload)
      // Benchmark against a human-written review: read-only, one report file.
      case 'task.benchmark': return service.benchmarkTask(payload)
      case 'template.list': return { ok: true, templates: service.templates() }
      case 'template.query': return service.queryTemplates(payload)
      case 'template.get': return { ok: true, template: service.templateDetail(payload.templateId) }
      case 'template.save': return service.saveTemplate(payload)
      // The loop comparison's auto-store stage calls this through the tool action below.
      case 'template.storeLoop': return service.autoStoreTemplate(payload)
      case 'template.import': return service.importTemplate(payload)
      case 'template.delete': return service.deleteTemplate(payload.templateId)
      case 'revision.list': return service.listRevisions(payload)
      case 'revision.activate': return service.setActiveRevision(payload)
      case 'revision.add': return service.addRevision(payload)
      case 'revision.delete': return service.deleteRevision(payload)
      // Not 	ask.debug: that name already belongs to the runner's debug options.
      case 'task.debugTask': return service.createDebugTask(payload.taskId, payload)
      case 'debug.render': return service.debugRender(payload)
      case 'debug.mark.add': return service.debugMarkAdd(payload)
      case 'debug.mark.update': return service.debugMarkUpdate(payload)
      case 'debug.mark.extend': return service.debugMarkExtend(payload)
      case 'debug.mark.delete': return service.debugMarkDelete(payload)
      case 'debug.lessons': return service.debugLessons(payload)
      case 'debug.improve': return await service.debugImprove(payload)
      case 'project.inspect': {
        const inspected = service.inspectProjectFolder(payload.folder)
        return { ...inspected, project: inspected }
      }
      case 'project.workflows': return { ok: true, workflows: service.projectWorkflows(payload.folder) }
      case 'project.protocol': return service.projectProtocol(payload.folder)
      case 'project.import': return service.importProjectTask(payload.folder, { replace: payload.replace === true })
      case 'workflow.validate': return service.validateWorkflowDraft(payload)
      case 'skill.create': return service.createSkill(payload)
      case 'skill.update': return service.updateSkill(payload)
      case 'skill.delete': return service.deleteSkill(payload.skillId)
      case 'skill.copy': return service.copySkill(payload.skillId)
      case 'skill.restore': return service.restoreSkillVersion(payload.skillId, payload.version)
      case 'workflow.create': return service.createWorkflow(payload)
      case 'workflow.update': return service.updateWorkflow(payload)
      case 'workflow.delete': return service.deleteWorkflow(payload.workflowId)
      case 'workflow.copy': return service.copyWorkflow(payload.workflowId)
      case 'workflow.restore': return service.restoreWorkflowVersion(payload.workflowId, payload.version)
      case 'capabilities.refresh': return { ok: true, capabilities: service.capabilities({ force: true }) }
      // One missing capability, installed by an agent. The action returns while the agent
      // works; the page polls `capability.installState` and the probe decides the outcome.
      case 'capability.install': return {
        ok: true,
        install: service.installCapability(payload.key),
        states: service.capabilityInstallViews(),
      }
      case 'capability.installState': return {
        ok: true,
        states: service.capabilityInstallViews(),
        capabilities: service.capabilities(),
      }
      case 'toggles.update': return service.updateToggles(payload.changes ?? {})
      case 'toggles.get': return { ok: true, rows: await service.toggleViewRows(), toggles: service.toggles() }
      case 'credential.set': return service.setCredential(payload.key, payload.value)
      case 'credential.clear': return service.clearCredential(payload.key)
      case 'executor.presets': return { ok: true, presets: await listPresets(ctx) }
      case 'executor.status': return { ok: true, ...executorAvailability(ctx) }
      case 'task.drive': return service.driveTask(payload.taskId, payload)
      case 'models.list': return { ok: true, ...(await service.listModels()) }
      case 'models.assign': return { ok: true, ...service.setModelRole(payload.role, payload.route ?? null) }
      case 'models.probe': return { ok: true, ...(await service.probeModelRoute(payload.route ?? {})) }
      case 'task.confirm': return service.confirmPreflight(payload.taskId)
      case 'task.debug': return service.setDebugOptions(payload.taskId, payload.debug ?? payload)
      case 'task.run': return service.startRun(payload.taskId, payload)
      case 'task.run.stop': return service.stopRun(payload.taskId)
      case 'task.run.status': return { ok: true, ...service.runStatus(payload.taskId) }
      // The live run feed: what the agent is doing right now. Polled while a run is active,
      // so it must stay cheap — it reads a ring buffer and returns only what is new.
      case 'task.feed': return service.runFeed(payload)
      case 'executor.spike': {
        // Diagnostics: one bare agent turn, reporting the preset it actually mounted.
        const report = await runAgentTurn({
          ctx,
          cwd: payload.folder ?? process.cwd(),
          presetId: payload.presetId ?? undefined,
          prompt: payload.prompt ?? '只回复两个字：就绪',
          timeoutMs: Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : 120_000,
          label: 'spike',
        })
        return { ok: report.ok === true, spike: { ...report, text: String(report.text ?? '').slice(0, 2000) } }
      }
      case 'channel.probe': {
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
        let hasAgent = false
        let error = null
        try {
          hasAgent = agents?.currentInitiator?.() !== undefined
        } catch (err) {
          error = String(err?.message ?? err)
        }
        return {
          ok: true,
          transported: 'http',
          agentsService: agents !== undefined && agents !== null,
          subagentsService: subagents !== undefined && subagents !== null,
          hasCurrentInitiator: typeof agents?.currentInitiator === 'function',
          hasStartActivation: typeof subagents?.startActivation === 'function',
          initiatorReachable: hasAgent,
          error,
        }
      }
      case 'settings.update': return service.updateSettings(payload)
      case 'settings.get': return { ok: true, settings: service.settingsView() }
      case 'model.route.update': {
        const provider = String(payload?.modelRoute?.provider ?? '')
        const model = String(payload?.modelRoute?.model ?? '')
        service.db.settings.modelRoute = { provider, model }
        service.save()
        return { ok: true, settings: service.settingsView() }
      }
      default: throw new Error(service.t('h.err.unknownAction', { action: type }))
    }
  }
}

function toolDefinition(service) {
  return {
    name: 'research_workbench',
    description: [
      'Drive the local research workbench: research tasks (each one runs a workflow of skills stage by stage), forks of a task from a finished stage, the skill library and the workflow library.',
      'Typical flow: research_workbench { action: "list_workflows" } → { action: "create_task", name, folder, workflowId } → { action: "validate_task", taskId } → show the user the checks and warnings, wait for confirmation → { action: "start_task", taskId } → run the first stage yourself → { action: "complete_stage", taskId, index: 1, summary, artifacts } → { action: "audit_stage", taskId, index: 1 } → { action: "review_stage", taskId, index: 1 } → { action: "accept_stage", taskId, index: 1, reviewer, verdictId } → continue until the task completes.',
      'A stage has two separate states: `done` means the executor says it finished, and `accepted` means a deterministic audit passed and a reviewer signed off. Only acceptance advances the task, so never treat a done stage as progress and never invent a reviewer or verdict id.',
      'If a run was interrupted, call resume_task: it re-audits every done-but-unaccepted stage instead of trusting the claim.',
      'A fork inherits every finished stage and its evidence from the parent task; after a fork the returned report tells you whether skipping those stages is justified. All task, skill and workflow data stays in the local database; only the validation call sends workflow text to the configured model route.',
      'The user picks the interface language and the language for the final tables and reports in the Settings page; GET /state reports both as settings.uiLanguage and settings.outputLanguage, and you must write tables, reports and deliverables in settings.outputLanguage.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'overview', 'list_tasks', 'get_task', 'create_task', 'start_task',
            'complete_stage', 'audit_stage', 'review_stage', 'reopen_stage', 'escalate_stage', 'resolve_escalation', 'accept_stage', 'resume_task', 'rebase_task', 'drive_task', 'run_task', 'stop_run', 'run_status', 'confirm_preflight', 'set_debug_options', 'probe_model',
            'validate_task', 'acknowledge_task_risks', 'fork_task', 'duplicate_task',
            'inspect_project', 'import_project', 'project_workflows', 'project_protocol', 'channel_probe',
            'list_skills', 'list_workflows', 'validate_workflow',
            'store_template',
          ],
          description: 'Operation to perform.',
        },
        taskId: { type: 'string', description: 'Research task id.' },
        name: { type: 'string', description: 'For create_task: task name.' },
        folder: { type: 'string', description: 'For create_task: absolute research folder.' },
        workflowId: { type: 'string', description: 'For create_task / validate_workflow: workflow id from list_workflows.' },
        skillKeys: { type: 'array', items: { type: 'string' }, description: 'For a custom workflow: ordered skill keys.' },
        contracts: {
          type: 'object',
          description: 'For a custom workflow: { review, acceptance, exit } contract text.',
          properties: {
            review: { type: 'string' },
            acceptance: { type: 'string' },
            exit: { type: 'string' },
          },
        },
        index: { type: 'number', description: 'For complete_stage: stage index (1-based).' },
        summary: { type: 'string', description: 'For complete_stage: what this stage produced.' },
        artifacts: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, note: { type: 'string' } } },
          description: 'For complete_stage: absolute paths of produced files.',
        },
        failed: { type: 'boolean', description: 'For complete_stage: mark the stage failed instead of done.' },
        stageIndex: { type: 'number', description: 'For fork_task: inherit stages 1..stageIndex.' },
      // duplicate_task takes the same inputs create_task does, because a copy is a fresh
      // task carrying the original's brief.
      retrieval: { type: 'object', description: 'For create_task / duplicate_task: { mode: fresh|reuse, reason } when the target folder already holds a retrieval plan. The user chooses this; the run must not.' },
        replace: { type: 'boolean', description: 'For import_project: overwrite an already imported task.' },
        channel: { type: 'string', description: 'For review_stage: single (default) or agent.' },
        reason: { type: 'string', description: 'For reopen_stage / escalate_stage / resolve_escalation: why (at least 10 characters).' },
        force: { type: 'boolean', description: 'For reopen_stage: required to reopen a stage that is already accepted.' },
        by: { type: 'string', description: 'For escalate_stage: who parked it (defaults to executor).' },
        reviewer: { type: 'string', description: 'For accept_stage: who judged the stage (required).' },
        verdictId: { type: 'string', description: 'For accept_stage: the verdict handle this acceptance rests on (required).' },
        skip: { type: 'boolean', description: 'For accept_stage: mark the stage skipped instead of accepted.' },
        workflowFile: { type: 'string', description: 'For create_task: absolute path of a workflow DSL file under the project .research/workflows/.' },
        reason: { type: 'string', description: 'For accept_stage with skip: why it is skipped (required, >=10 chars).' },
        // Loop comparison: store the template produced by rh-loop-compare. The five
        // metadata arrays are required; leaving one empty is refused by the Host.
        kind: { type: 'string', enum: ['review', 'survey', 'both'], description: 'For store_template: review or survey (both only for manual templates).' },
        notes: { type: 'string', description: 'For store_template: what this template is for and how it was derived.' },
        sections: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              intent: { type: 'string' },
              minWords: { type: 'number' },
              required: { type: 'boolean' },
              argumentPath: { type: 'string', description: 'For store_template: how this section argues — from evidence to its point.' },
              dataSources: { type: 'array', items: { type: 'string' }, description: 'For store_template: where this section’s evidence/data comes from.' },
              argumentResult: { type: 'string', description: 'For store_template: the conclusion this section reaches.' },
              visualRatio: {
                type: 'object',
                description: 'For store_template: share of text, figures and tables in this section (numbers 0–1 summing to 1).',
                properties: { text: { type: 'number' }, figures: { type: 'number' }, tables: { type: 'number' } },
              },
            },
          },
          description: 'For store_template: ordered template sections ({title,intent,minWords,required,argumentPath,dataSources,argumentResult,visualRatio}). At least 3; every section must carry the deep parse fields.',
        },
        genres: { type: 'array', items: { type: 'string' }, description: 'For store_template: report categories this template suits (e.g. 行业研究, 舆情监控, 用户画像, 年度行业报告, 投资并购). Open-ended.' },
        analysis: {
          type: 'object',
          description: 'For store_template: overall analysis of the source works: {overallLogic, conclusionPath, visualRatio}.',
          properties: {
            overallLogic: { type: 'string' },
            conclusionPath: { type: 'string' },
            visualRatio: {
              type: 'object',
              properties: { text: { type: 'number' }, figures: { type: 'number' }, tables: { type: 'number' } },
            },
          },
        },
        expression: {
          type: 'object',
          description: 'For store_template: presentation layer learned from the originals: {frontMatter[], hasExecutiveSummary, hasChapterSummary, titleStyle, pagePattern, chartStyle[], recommendationStyle, sourceStyle}.',
          properties: {
            frontMatter: { type: 'array', items: { type: 'string' } },
            hasExecutiveSummary: { type: 'boolean' },
            hasChapterSummary: { type: 'boolean' },
            titleStyle: { type: 'string' },
            pagePattern: { type: 'string' },
            chartStyle: { type: 'array', items: { type: 'string' } },
            recommendationStyle: { type: 'string' },
            sourceStyle: { type: 'string' },
          },
        },
        topics: { type: 'array', items: { type: 'string' }, description: 'For store_template: related topics this template suits.' },
        sourceReports: { type: 'array', items: { type: 'string' }, description: 'For store_template: which reports produced this template.' },
        applicableProblems: { type: 'array', items: { type: 'string' }, description: 'For store_template: what problems this template applies to.' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'For store_template: keywords for retrieval.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'For store_template: free-form tags.' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, summary: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? service.t('h.tool.done')) }],
    },
    async execute(args) {
      const action = String(args?.action ?? '')
      // While the autonomous runner drives a task, the executor agent may only
      // REPORT. Auditing, reviewing and accepting belong to the runner, otherwise an
      // agent can sign off its own work: that was observed in a real run, where the
      // stage-4 agent called review_stage, got `needs-work`, then called
      // accept_stage itself and bypassed the gate entirely.
      //
      // Escalation stays allowed: giving up honestly is a legitimate executor act.
      if (RUNNER_OWNED_ACTIONS.has(action)) {
        const drivenTaskId = String(args?.taskId ?? '')
        if (drivenTaskId !== '') {
          try {
            if (service.runStatus(drivenTaskId).running === true) {
              return {
                ok: false,
                summary: service.t('h.tool.runnerOwnsGates'),
                reason: 'runner-owns-gates',
              }
            }
          } catch { /* unknown task falls through to the normal error */ }
        }
      }
      if (action === 'overview') {
        const snapshot = service.snapshot()
        return {
          ok: true,
          summary: service.t('h.tool.overview', { tasks: snapshot.stats.tasks, forks: snapshot.stats.forks, skills: snapshot.stats.skills, workflows: snapshot.stats.workflows }),
          tasks: snapshot.tasks,
          stats: snapshot.stats,
        }
      }
      if (action === 'list_tasks') {
        const snapshot = service.snapshot()
        return {
          ok: true,
          summary: snapshot.tasks.length === 0
            ? service.t('h.tool.noTasks')
            : snapshot.tasks.map(task => service.t('h.tool.taskLine', { name: task.name, workflow: task.workflowName, done: task.progress.done, total: task.progress.total })).join(service.t('h.tool.join')),
          tasks: snapshot.tasks,
        }
      }
      if (action === 'list_skills') {
        const snapshot = service.snapshot()
        return { ok: true, summary: service.t('h.tool.skills', { total: snapshot.stats.skills, custom: snapshot.stats.customSkills }), skills: snapshot.skills }
      }
      if (action === 'list_workflows') {
        const snapshot = service.snapshot()
        return { ok: true, summary: service.t('h.tool.workflows', { total: snapshot.stats.workflows, custom: snapshot.stats.customWorkflows }), workflows: snapshot.workflows }
      }
      if (action === 'store_template') {
        const saved = service.autoStoreTemplate({
          taskId: args?.taskId,
          round: args?.round,
          name: args?.name,
          kind: args?.kind,
          notes: args?.notes,
          sections: args?.sections,
          genres: args?.genres,
          analysis: args?.analysis,
          expression: args?.expression,
          topics: args?.topics,
          sourceReports: args?.sourceReports,
          applicableProblems: args?.applicableProblems,
          keywords: args?.keywords,
          tags: args?.tags,
        })
        return {
          ok: true,
          templateId: saved.templateId,
          template: saved.template,
          path: saved.path,
          round: saved.round,
          summary: service.t('h.tool.templateStored', { name: saved.template.name, id: saved.templateId }),
        }
      }
      if (action === 'get_task') {
        const detail = service.detail(String(args?.taskId ?? ''))
        return {
          ok: true,
          summary: service.t('h.tool.taskDetail', { name: detail.task.name, done: detail.task.progress.done, total: detail.task.progress.total, status: detail.task.status }),
          task: detail.task,
        }
      }
      if (action === 'create_task') {
        const result = service.createTask({
          name: args?.name,
          folder: args?.folder,
          workflowId: args?.workflowId,
          workflowFile: args?.workflowFile,
          skillKeys: args?.skillKeys,
          contracts: args?.contracts,
          entry: args?.entry,
        })
        return { ok: true, taskId: result.taskId, summary: service.t('h.tool.created', { taskId: result.taskId }), task: result.task }
      }
      if (action === 'validate_task') {
        const task = service.findTask(String(args?.taskId ?? ''))
        const result = await service.validateTaskPreflight(task)
        const report = result.report
        return {
          ok: true,
          report,
          summary: report.ok
            ? service.t('h.tool.validatedOk', { checks: report.checks.length, warnings: report.warnings.length })
            : (report.hardFail === true
              ? service.t('h.tool.validatedHardFail', { list: report.checks.filter(check => check.status === 'fail').map(check => check.label).join(service.t('h.tool.join')) })
              : service.t('h.tool.validatedJudgeFail')),
        }
      }
      if (action === 'acknowledge_task_risks') {
        const result = service.acknowledgeRisks(String(args?.taskId ?? ''))
        return { ok: true, summary: service.t('h.tool.acknowledged'), task: result.task }
      }
      if (action === 'start_task') {
        const result = service.startTask(String(args?.taskId ?? ''))
        return { ok: true, summary: `任务已开始，当前环节「${result.task.activeStage?.title ?? ''}」。`, task: result.task }
      }
      if (action === 'audit_stage') {
        const result = service.auditStage(String(args?.taskId ?? ''), args?.index)
        return {
          ok: true,
          report: result.report,
          summary: result.report.ok
            ? service.t('h.tool.auditOk', { count: result.report.checks.length })
            : service.t('h.tool.auditFail', {
              list: result.report.checks.filter(item => item.status === 'fail').map(item => item.label).join(service.t('h.tool.join')),
            }),
        }
      }
      if (action === 'probe_model') {
        const probed = await service.probeModelRoute({ provider: args?.provider, model: args?.model })
        return {
          ok: probed.ok === true,
          provider: probed.provider ?? null,
          model: probed.model ?? null,
          error: probed.error ?? null,
          summary: service.t('h.tool.modelProbe', {
            result: probed.ok === true
              ? `OK · ${probed.reply ?? ''}`
              : `FAIL · ${String(probed.error ?? '').slice(0, 160)}`,
          }),
        }
      }
      if (action === 'confirm_preflight') {
        const confirmed = service.confirmPreflight(String(args?.taskId ?? ''))
        return { ok: true, summary: service.t('h.tool.confirmed'), task: confirmed.task }
      }
      if (action === 'set_debug_options') {
        const result = service.setDebugOptions(String(args?.taskId ?? ''), args?.debug ?? {})
        return {
          ok: true,
          debug: result.debug,
          summary: service.t('h.tool.debugSet', {
            list: result.debug === null ? service.t('h.event.debugCleared') : Object.keys(result.debug).join(', '),
          }),
        }
      }
      if (action === 'run_task') {
        // Hands the whole workflow to the autonomous runner; returns immediately.
        const started = service.startRun(String(args?.taskId ?? ''), {
          maxStages: args?.maxStages,
          stageTimeoutMs: args?.stageTimeoutMs,
          rateLimitRetries: args?.rateLimitRetries,
          reviewContent: args?.reviewContent,
        })
        return {
          ok: started.ok === true,
          summary: started.summary,
          reason: started.reason ?? null,
        }
      }
      if (action === 'stop_run') {
        const stopped = service.stopRun(String(args?.taskId ?? ''))
        return { ok: stopped.ok === true, summary: stopped.summary, reason: stopped.reason ?? null }
      }
      if (action === 'run_status') {
        const status = service.runStatus(String(args?.taskId ?? ''))
        return { ok: true, ...status, summary: service.t('h.tool.runStatus', {
          running: status.running === true ? '1' : '0',
          stage: status.stage === null ? '-' : String(status.stage.index),
          reason: String(status.record?.stopReason ?? '-'),
        }) }
      }
      if (action === 'drive_task') {
        // The agent doing the work calls this to hand one stage to a fresh executor.
        const driven = await service.driveTask(String(args?.taskId ?? ''), { timeoutMs: args?.timeoutMs })
        return {
          ok: driven.ok === true,
          summary: driven.summary ?? service.t('h.tool.drove', {
            stopped: String(driven.report?.stopped ?? driven.reason ?? 'unknown'),
            progressed: driven.progressed === true ? '1' : '0',
          }),
          report: driven.report ?? null,
          progressed: driven.progressed === true,
          stageStatus: driven.stageStatus ?? null,
        }
      }
      if (action === 'rebase_task') {
        const result = service.rebaseTask(String(args?.taskId ?? ''))
        return {
          ok: true,
          from: result.from,
          to: result.to,
          summary: service.t('h.tool.rebased', { to: result.to }),
        }
      }
      if (action === 'reopen_stage') {
        // The explicit back edge a contract may allow ("go back to collection when
        // the material is thin"); the plugin counts attempts so it cannot loop.
        const result = service.reopenStage(String(args?.taskId ?? ''), {
          index: args?.index,
          reason: args?.reason,
          force: args?.force === true,
        })
        return {
          ok: true,
          stage: result.stage,
          summary: service.t('h.tool.reopened', {
            index: result.stage.index,
            attempts: result.stage.attempts,
          }),
        }
      }
      if (action === 'escalate_stage') {
        const result = service.escalateStage(String(args?.taskId ?? ''), {
          index: args?.index,
          reason: args?.reason,
          by: args?.by,
        })
        return {
          ok: true,
          stage: result.stage,
          summary: service.t('h.tool.escalated', { index: result.stage.index }),
        }
      }
      if (action === 'resolve_escalation') {
        service.resolveEscalation(String(args?.taskId ?? ''), {
          index: args?.index,
          reason: args?.reason,
          status: args?.status,
        })
        return {
          ok: true,
          summary: service.t('h.tool.resolved', { index: Number(args?.index) }),
        }
      }
      if (action === 'review_stage') {
        const result = await service.reviewStage(String(args?.taskId ?? ''), {
          index: args?.index,
          channel: args?.channel,
        })
        return {
          ok: true,
          review: result.review,
          tracePath: result.tracePath,
          summary: service.t('h.tool.reviewed', {
            score: result.review.score,
            verdict: result.review.verdict,
            model: result.review.reviewerModel,
          }),
        }
      }
      if (action === 'accept_stage') {
        const result = service.acceptStage(String(args?.taskId ?? ''), {
          index: args?.index,
          reviewer: args?.reviewer,
          verdictId: args?.verdictId,
          skip: args?.skip,
          reason: args?.reason,
        })
        return {
          ok: true,
          task: result.task,
          summary: result.task.status === 'completed'
            ? service.t('h.tool.completedAccepted')
            : service.t('h.tool.accepted', { title: result.task.activeStage?.title ?? '' }),
        }
      }
      if (action === 'resume_task') {
        const result = service.resumeTask(String(args?.taskId ?? ''))
        return {
          ok: true,
          task: result.task,
          reaudited: result.reaudited,
          summary: service.t('h.tool.resumed', {
            count: result.reaudited,
            reopened: result.reopened,
            next: result.nextStage === null ? service.t('h.tool.noNext') : result.nextStage.title,
          }),
        }
      }
      if (action === 'complete_stage') {
        const result = service.completeStage(String(args?.taskId ?? ''), {
          index: args?.index,
          summary: args?.summary,
          artifacts: args?.artifacts,
          failed: args?.failed,
        })
        return {
          ok: true,
          awaitingAccept: result.awaitingAccept === true,
          summary: result.task.status === 'completed'
            ? service.t('h.tool.completed')
            : (result.awaitingAccept === true
              ? service.t('h.tool.stageDoneAwaiting')
              : service.t('h.tool.stageAdvanced', { title: result.task.activeStage?.title ?? '' })),
          task: result.task,
        }
      }
      if (action === 'duplicate_task') {
        return service.duplicateTask(String(args?.taskId ?? ''), {
          name: args?.name,
          folder: args?.folder,
          retrieval: args?.retrieval,
        })
      }
      if (action === 'fork_task') {
        const result = await service.forkTask(String(args?.taskId ?? ''), { stageIndex: args?.stageIndex })
        if (result.created !== true) {
          return {
            ok: true,
            created: false,
            report: result.report,
            summary: service.t('h.tool.forkRefused', {
              list: result.report.checks.filter(check => check.status === 'fail').map(check => check.label).join(service.t('h.tool.join')),
            }),
          }
        }
        return {
          ok: true,
          created: true,
          taskId: result.taskId,
          report: result.report,
          summary: service.t('h.tool.forked', {
            taskId: result.taskId,
            state: result.report.ok ? service.t('h.tool.forkStateOk') : service.t('h.tool.forkStateRisk'),
            warnings: result.report.warnings.length,
          }),
        }
      }
      if (action === 'inspect_project') {
        const result = service.inspectProjectFolder(String(args?.folder ?? ''))
        return {
          ok: true,
          project: result,
          summary: result.hasRun
            ? service.t('h.tool.projectFound', {
              name: result.run.name,
              accepted: result.run.accepted,
              total: result.run.stages,
              imported: result.alreadyImported ? service.t('h.tool.projectAlready') : service.t('h.tool.projectNew'),
            })
            : service.t('h.tool.projectEmpty'),
        }
      }
      if (action === 'channel_probe') {
        // Diagnostic: can this tool reach the Agent that invoked it? Only that
        // would make the sub-agent review channels (`agent` / `executor`)
        // possible, because subagents.startActivation needs a parent Agent.
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
        let initiator = null
        let initiatorError = null
        try {
          const agent = agents?.currentInitiator?.()
          if (agent !== undefined && agent !== null) {
            initiator = {
              hasAgent: true,
              sessionId: String(agent.session?.id ?? agent.id ?? ''),
              keys: Object.keys(agent).slice(0, 12),
              hasCtx: agent.ctx !== undefined && agent.ctx !== null,
            }
          } else {
            initiator = { hasAgent: false }
          }
        } catch (error) {
          initiatorError = String(error?.message ?? error)
        }
        let capacity = null
        try {
          capacity = agents?.currentInitiator?.() === undefined ? null : subagents?.capacityOf?.(agents.currentInitiator())
        } catch (error) {
          capacity = { error: String(error?.message ?? error) }
        }
        return {
          ok: true,
          agentsService: agents !== undefined && agents !== null,
          subagentsService: subagents !== undefined && subagents !== null,
          hasCurrentInitiator: typeof agents?.currentInitiator === 'function',
          hasStartActivation: typeof subagents?.startActivation === 'function',
          initiator,
          initiatorError,
          capacity,
          summary: initiator?.hasAgent === true
            ? service.t('h.tool.probeOk', { session: initiator.sessionId })
            : service.t('h.tool.probeNoAgent', { error: initiatorError ?? '' }),
        }
      }
      if (action === 'project_protocol') {
        return service.projectProtocol(String(args?.folder ?? ''))
      }
      if (action === 'project_workflows') {
        const found = service.projectWorkflows(String(args?.folder ?? ''))
        const usable = found.filter(entry => entry.ok === true)
        return {
          ok: true,
          workflows: found,
          summary: found.length === 0
            ? service.t('h.tool.projectWorkflowsNone')
            : service.t('h.tool.projectWorkflowsFound', {
              usable: usable.map(entry => entry.key).join(', '),
              broken: found.length - usable.length,
            }),
        }
      }
      if (action === 'import_project') {
        const result = service.importProjectTask(String(args?.folder ?? ''), { replace: args?.replace === true })
        return {
          ok: true,
          taskId: result.taskId,
          task: result.task,
          summary: service.t('h.tool.imported', { folder: args?.folder ?? '', taskId: result.taskId, status: result.task.status }),
        }
      }
      if (action === 'validate_workflow') {
        const result = await service.validateWorkflowDraft({
          workflowId: args?.workflowId,
          skillKeys: args?.skillKeys,
          contracts: args?.contracts,
          folder: args?.folder,
        })
        return {
          ok: true,
          report: result.report,
          summary: result.report.ok ? service.t('h.tool.draftOk') : service.t('h.tool.draftFail'),
        }
      }
      throw new Error(service.t('h.err.unknownAction', { action }))
    },
  }
}

export function apply(ctx, config = {}) {
  const dataDir = resolveDataDir(config)
  const store = openStore(dataDir, seed)

  // Publish the library to DSH's skill registry. Registrations are effects owned
  // by this context; a mutation disposes the old set and registers the new one,
  // because a duplicate runtime name is first-wins and would otherwise stick.
  let skillDisposers = []
  const disposeSkills = () => {
    for (const dispose of skillDisposers) {
      try { dispose() } catch { /* already disposed */ }
    }
    skillDisposers = []
  }
  const refreshSkills = () => {
    disposeSkills()
    if (config.registerSkills === false) return
    const skillsService = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
    if (skillsService === undefined || skillsService === null || typeof skillsService.register !== 'function') {
      ctx.logger?.warn?.('research-workbench: skills service unavailable; the library is only visible in the panel')
      return
    }
    for (const skill of service.skillsForRegistration()) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)) continue
      try {
        const dispose = skillsService.register({
          name: skill.name,
          description: skill.description,
          whenToUse: skill.whenToUse,
          content: skill.content,
          source: 'runtime',
          metadata: skill.metadata,
          invocation: { modelInvocable: true, userInvocable: true },
        })
        if (typeof dispose === 'function') skillDisposers.push(dispose)
      } catch (error) {
        // One bad row must not take the whole library down.
        ctx.logger?.warn?.(`research-workbench: cannot register skill ${skill.name}: ${String(error?.message ?? error)}`)
      }
    }
  }

  const service = new ResearchService({
    store,
    config,
    version: VERSION,
    logger: ctx.logger,
    registrationChanged: refreshSkills,
    getCredentials: () => (typeof ctx.get === 'function' ? ctx.get('credentials') : undefined),
    // Driving needs the plugin's own context (agentLoop/agentPresets come from it)
    // plus the executor module; both are injected so tests can skip them.
    ctx,
    runExecutor: runStageExecutor,
    // Reviewers and judges run as agents too, on the same preset and route rules.
    runAgent: runAgentTurn,
    buildStagePrompt: stagePrompt,
    readBrief,
    getAgentServices: () => ({
      agents: typeof ctx.get === 'function' ? ctx.get('agents') : undefined,
      subagents: typeof ctx.get === 'function' ? ctx.get('subagents') : undefined,
    }),
    getLlm: () => (typeof ctx.get === 'function' ? ctx.get('llm') : undefined),
    getDefaultSelection: () => {
      const agentDefaultModel = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
      try { return agentDefaultModel?.currentSelection?.() } catch { return undefined }
    },
  })

  // A run lives in memory, so this process starting means any leftover `running`
  // marker is stale. Clear it now, before anything can read it as truth.
  try {
    const recovered = service.recoverInterruptedRuns()
    if (recovered > 0) ctx.logger?.info?.(`research workbench: cleared ${recovered} interrupted run marker(s)`)
  } catch (error) {
    ctx.logger?.warn?.(`research workbench: run recovery failed: ${String(error?.message ?? error)}`)
  }

  // A fork is a continuation, so it cannot legitimately carry an empty brief while its
  // parent has one. Folders created before the inheritance existed are filled in here,
  // once, rather than asking the user to retype the survey questions.
  try {
    const filled = service.migrateForkBriefs()
    if (filled > 0) ctx.logger?.info?.(`research workbench: backfilled ${filled} fork brief(s)`)
  } catch (error) {
    ctx.logger?.warn?.(`research workbench: fork brief backfill failed: ${String(error?.message ?? error)}`)
  }

  // Tasks frozen before the loop stages existed keep their old chain. Append the two
  // loop stages to W9/W10 tasks (completed ones return to draft so the comparison can
  // start) instead of asking the user to recreate the whole research run.
  try {
    const migrated = service.migrateLoopStages()
    if (migrated > 0) ctx.logger?.info?.(`research workbench: appended loop stages to ${migrated} task(s)`)
  } catch (error) {
    ctx.logger?.warn?.(`research workbench: loop stage migration failed: ${String(error?.message ?? error)}`)
  }

  ctx.effect(() => {
    refreshSkills()
    return () => disposeSkills()
  }, 'research workbench: skill registry')

  // `webServer` is activated after third-party plugins in DSH 0.2.x, so a bare
  // `ctx.get('webServer')` guard found nothing at apply time and registered no
  // routes at all — the panel then could not reach the local API. `ctx.inject`
  // defers the registration until the service exists.
  const handleAction = actionHandler(service, ctx)
  ctx.inject(['webServer'], inner => {
    const webServer = inner.get('webServer')
    if (webServer === undefined || typeof webServer.register !== "function") return
    inner.effect(() => webServer.register({
      kind: 'prefix',
      path: '/dsh-research-workbench',
      // The workbench holds private local research data: loopback peers only,
      // same-origin mutations, no CORS headers.
      auth: 'anonymous',
      handler: async (request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const prefix = '/dsh-research-workbench/api/'
        if (!url.pathname.startsWith(prefix)) {
          sendJson(response, 404, { ok: false, error: service.t('h.err.notFound') })
          return
        }
        if (!['GET', 'HEAD', 'POST'].includes(request.method ?? 'GET')) {
          response.writeHead(405, { allow: 'GET, HEAD, POST' })
          response.end()
          return
        }
        if (!isLoopbackRequest(request)) {
          sendJson(response, 403, { ok: false, error: service.t('h.err.localOnly') })
          return
        }
        if (request.method === 'POST' && !sameOrigin(request)) {
          sendJson(response, 403, { ok: false, error: service.t('h.err.untrustedOrigin') })
          return
        }
        const route = url.pathname.slice(prefix.length)
        try {
          if (request.method === 'GET' || request.method === 'HEAD') {
            if (route === 'health') {
              sendJson(response, 200, { ok: true, version: VERSION, runtime: 'local' })
              return
            }
            if (route === 'state') {
              sendJson(response, 200, service.snapshot())
              return
            }
            if (route === 'status') {
              sendJson(response, 200, service.statusPanel())
              return
            }
            if (route === 'locale') {
              const lang = normalizeLang(url.searchParams.get('lang') ?? service.uiLanguage())
              sendJson(response, 200, { ok: true, lang, dictionary: dictionary(lang) })
              return
            }
            if (route === 'task') {
              sendJson(response, 200, service.detail(url.searchParams.get('id') ?? ''))
              return
            }
            if (route === 'skill') {
              sendJson(response, 200, service.skillDetail(url.searchParams.get('id') ?? ''))
              return
            }
            if (route === 'workflow') {
              sendJson(response, 200, service.workflowDetail(url.searchParams.get('id') ?? ''))
              return
            }
            if (route === 'dir') {
              sendJson(response, 200, service.listDirectory(url.searchParams.get('path') ?? ''))
              return
            }
            sendJson(response, 404, { ok: false, error: service.t('h.err.notFound') })
            return
          }
          if (route === 'upload') {
            // A file dialog yields bytes, not a path. The bytes land in the plugin's
            // own staging directory and the page gets a path back it can hand to
            // `template.import`. Its own limit, because a review can be a few MB and
            // the action route's 2 MB ceiling is sized for JSON answers.
            const body = await readJsonBody(request, 48 * 1024 * 1024)
            sendJson(response, 200, service.saveUpload(body))
            return
          }
          if (route === 'action') {
            const body = await readJsonBody(request)
            const result = await handleAction(String(body?.type ?? ''), body?.payload ?? {})
            sendJson(response, 200, result)
            return
          }
          sendJson(response, 404, { ok: false, error: service.t('h.err.notFound') })
        } catch (error) {
          sendJson(response, 400, {
            ok: false,
            error: String(error?.message ?? error),
            details: Array.isArray(error?.details) ? error.details : undefined,
          })
        }
      },
    }), 'research workbench: local API')
  })

  ctx.effect(() => ctx.tools.register(toolDefinition(service)), 'research workbench: research_workbench tool')
  ctx.logger?.info?.(`research-workbench ${VERSION} ready at ${dataDir}`)
}
