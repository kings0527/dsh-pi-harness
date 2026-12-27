// Pi Harness Bridge — shared file state, tools, doctrine, Live Flux field and recoverable references.
import { boardTool, handoffTool, knowledgeTool } from './lib/tools.js'
import { doctrineText } from './lib/doctrine.js'
import { createReferenceDelivery } from './lib/injection.js'
import { DEFAULT_REFERENCE_BUDGET_TOKENS, MIN_REFERENCE_BUDGET_TOKENS } from './lib/reference.js'
import {
  fieldTool,
  fluxTool,
  getOrCreateFieldRuntime,
  installFieldRuntime,
  registerFluxCommands,
} from './lib/flux.js'

export const name = 'pi-harness'
export const inject = ['tools', 'workingDirectory', 'systemPrompt']

export function apply(ctx, config = {}) {
  const settings = {
    injectReference: config.injectReference !== false,
    doctrine: config.doctrine !== false,
    liveField: config.liveField !== false,
    referenceBudgetTokens: Number.isFinite(config.referenceBudgetTokens)
      ? Math.max(MIN_REFERENCE_BUDGET_TOKENS, Math.floor(config.referenceBudgetTokens))
      : DEFAULT_REFERENCE_BUDGET_TOKENS,
    checkpointEveryTurns: Number.isFinite(config.checkpointEveryTurns) ? config.checkpointEveryTurns : 12,
    retryBaseMs: Number.isFinite(config.retryBaseMs) ? Math.max(0, config.retryBaseMs) : 1000,
    autoExtendGoalRounds: config.autoExtendGoalRounds !== false,
    goalRoundHeadroom: config.goalRoundHeadroom,
    goalRoundStep: config.goalRoundStep,
    minDefaultGoalRounds: config.minDefaultGoalRounds,
    // An explicit [] keeps the admission gate off; anything that is not an array falls back to the default.
    knowledgeGlobalDenyPrefixes: Array.isArray(config.knowledgeGlobalDenyPrefixes) ? config.knowledgeGlobalDenyPrefixes : undefined,
    knowledgeIndexMaxBytes: Number.isFinite(config.knowledgeIndexMaxBytes) ? Math.max(1024, Math.floor(config.knowledgeIndexMaxBytes)) : undefined,
  }
  const delivery = createReferenceDelivery(ctx, settings)
  const getProjectRoot = (exec) => delivery.rootFor(exec?.agent)
  const fieldRuntime = getOrCreateFieldRuntime(ctx)

  if (settings.doctrine) {
    ctx.effect(() => ctx.systemPrompt.section({ name: 'pi-harness-doctrine', order: 900, text: doctrineText() }))
  }
  if (typeof ctx.on === 'function') {
    ctx.effect(() =>
      ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
        if (
          request?.sessionId &&
          !headers.has('x-session-affinity') &&
          !headers.has('x-session-id') &&
          (request.provider === 'qoder' ||
            /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(request.baseURL ?? '')))
        ) {
          headers.set('x-session-affinity', String(request.sessionId))
        }
        return next()
      }),
    )
  }
  if (settings.liveField) {
    installFieldRuntime(ctx, fieldRuntime, { getProjectRoot })
    // If a host already has `commands` mounted synchronously, register `/flux` & `/field` directly;
    // otherwise the sibling `@local/dsh-pi-harness/commands` row registers them once `commands` boots.
    registerFluxCommands(ctx, { runtime: fieldRuntime, getProjectRoot })
  }

  for (const factory of [boardTool, knowledgeTool, handoffTool]) {
    const definition = factory({
      getProjectRoot,
      getActiveScopes: (exec) => exec?.agent ? [...delivery.stateFor(exec.agent).activeScopes] : [],
      pageBudgetTokens: settings.referenceBudgetTokens,
      globalDenyPrefixes: settings.knowledgeGlobalDenyPrefixes,
    })
    ctx.effect(() => ctx.tools.register(definition))
  }

  if (settings.liveField) {
    for (const definition of [
      fieldTool({ runtime: fieldRuntime, getProjectRoot }),
      fluxTool({ ctx, runtime: fieldRuntime, getProjectRoot }),
    ]) {
      ctx.effect(() => ctx.tools.register(definition))
    }
  }
}
