// A worker's report settles the deferred bot handoff it was started for even when another turn
// intervened, while keeping working-chat, open-child, sender, bot, and chat ownership guards.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  formatOrcaSessionAddress,
  type OrcaSessionId
} from '#shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import type { AgentJournalRenderItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '#shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import type { Bot } from '#shared/bot-types'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { sideChatOwesNoRunsOrAutomations } from '../../../../../bots/runs/bot-side-chat-active-runs'
import type { StructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { OrchestrationDb } from '../../../../orchestration/db/orchestration-db'
import { botChat } from '../federation/sending-bot-turn.test-fixture'
import { settleBotRequestTurn } from './bot-request-outcome'

const CHAT_A = testOrcaSessionId('00000000-0000-4000-8000-000000009401')
const BOT_B_HOME = testOrcaSessionId('00000000-0000-4000-8000-000000009402')
const BOT_B_SIDE = testOrcaSessionId('00000000-0000-4000-8000-000000009403')
const BOT_C_HOME = testOrcaSessionId('00000000-0000-4000-8000-000000009404')

function sessionRecordForBot(bot: Bot, sessionId: OrcaSessionId) {
  const saved = agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId }))
  return agentSessionConversationView({
    ...saved,
    location: { ...saved.location, workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) }
  })
}

function openBotRequestIds(db: OrchestrationDb): string[] {
  return db.db
    .prepare('SELECT message_id FROM open_bot_requests ORDER BY message_id')
    .all()
    .flatMap(({ message_id }) => (typeof message_id === 'string' ? [message_id] : []))
}

describe('worker report handoff settlement across intervening turns', () => {
  let db: OrchestrationDb
  let runtime: OrcaRuntimeService
  let botA: Bot
  let botB: Bot
  let botC: Bot
  let journals: Map<string, AgentJournalRenderItem[]>
  let sequence: number

  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
    journals = new Map()
    sequence = 0
    const a = botChat('Bot A', CHAT_A)
    const b = botChat('Bot B', BOT_B_HOME)
    const c = botChat('Bot C', BOT_C_HOME)
    botA = a.bot
    botB = b.bot
    botC = c.bot
    const records = new Map<string, typeof a.record>([
      [CHAT_A, a.record],
      [BOT_B_HOME, b.record],
      [BOT_B_SIDE, sessionRecordForBot(botB, BOT_B_SIDE)],
      [BOT_C_HOME, c.record]
    ])
    const host = {
      deps: {
        store: {
          getConversation: (id: string) => records.get(id) ?? null,
          listConversations: () => [...records.values()]
        }
      },
      journalReads: async (sessionId: string) => ({
        turnAttribution: async (turnId: string) => {
          const items = journals.get(sessionId) ?? []
          const turn = items.findLast(
            (item) => item.body.kind === 'turn' && item.body.turnId === turnId
          )
          const userItemId = turn?.body.kind === 'turn' ? turn.body.userItemId : undefined
          const opener = userItemId
            ? (items.find((item) => item.itemId === userItemId) ?? null)
            : null
          return {
            turnItemId: turn?.itemId ?? null,
            opener,
            stamps: [],
            messages: opener ? [opener] : null
          }
        },
        operationWindow: async () => ({
          complete: true,
          snapshot: { items: journals.get(sessionId) ?? [], submissions: [] }
        })
      })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: settleBotRequestTurn only reads conversation store records and journalReads from the structured host.
    setStructuredAgentSessionHost(host as unknown as StructuredAgentSessionHost)
    const bots = [botA, botB, botC]
    const runtimeStub = {
      parts: {
        bots: { records: { list: () => bots } },
        orchestration: { getOrchestrationDb: () => db },
        chatHost: { ensureStructuredAgentSessionHost: async () => undefined }
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: settleBotRequestTurn only reads bots.records.list, orchestration.getOrchestrationDb, and chatHost.ensureStructuredAgentSessionHost.
    runtime = runtimeStub as unknown as OrcaRuntimeService
  })

  afterEach(() => {
    setStructuredAgentSessionHost(null)
    db.close()
  })

  const appendTurn = (
    sessionId: OrcaSessionId,
    turnId: string,
    body: AgentJournalRenderItem['body']
  ) => {
    const items = journals.get(sessionId) ?? []
    const userItemId = `${turnId}-user`
    sequence += 1
    items.push({
      itemId: userItemId,
      revision: 1,
      sequence,
      observedAt: sequence,
      body
    })
    sequence += 1
    items.push({
      itemId: `${turnId}-row`,
      revision: 1,
      sequence,
      observedAt: sequence,
      body: { kind: 'turn', turnId, state: 'completed', userItemId }
    })
    journals.set(sessionId, items)
  }

  const appendMailTurn = (sessionId: OrcaSessionId, turnId: string, ...messageIds: string[]) => {
    const mailbox = formatOrcaSessionAddress(sessionId)
    db.inbox.markAsReadAndDelivered(messageIds, { kind: 'session', sessionId })
    appendTurn(sessionId, turnId, {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: turnId }],
      from: {
        kind: 'agent',
        senders: [],
        orchestration: {
          message: 'mail-notice',
          mailbox,
          dispatchId: null,
          messages: messageIds.map((messageId) => ({ messageId, runId: '', from: '' }))
        }
      }
    })
  }

  const appendOwnerTurn = (sessionId: OrcaSessionId, turnId: string) =>
    appendTurn(sessionId, turnId, {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Owner follow-up' }]
    })

  const admitHandoff = (input: {
    id: string
    fromBot: Bot
    fromHandle: string
    toBot: Bot
    toHandle: string
    runId?: string
  }) => {
    db.botRequests.admitBotRequest({
      rootKey: input.id,
      fromBotId: input.fromBot.id,
      toBotId: input.toBot.id,
      purpose: 'handoff',
      depth: 1,
      record: JSON.stringify({
        fromBotId: input.fromBot.id,
        fromBotName: input.fromBot.name,
        toBotId: input.toBot.id,
        toBotName: input.toBot.name,
        purpose: 'handoff',
        depth: 1,
        askers: [{ kind: 'owner' }],
        request: null,
        conversation: null
      }),
      message: {
        id: input.id,
        from: input.fromHandle,
        to: input.toHandle,
        subject: `Handoff ${input.id}`,
        type: 'handoff',
        ...(input.runId ? { runId: input.runId } : {})
      }
    })
  }

  const createWorker = (input: {
    coordinatorSessionId: OrcaSessionId
    assigneeHandle: string
    handoffMessageId?: string
    status?: 'dispatched' | 'completed'
    runId?: string
  }) => {
    const runId =
      input.runId ??
      db.runs.createRun({
        objective: 'Worker run',
        coordinatorHandle: null,
        coordinatorPaneKey: null,
        coordinatorOrcaSessionId: input.coordinatorSessionId
      }).id
    const { dispatch } = db.workerStarts.createStartingWorkerDispatch({
      creator: { kind: 'session', orcaSessionId: input.coordinatorSessionId },
      maxDepth: 5,
      taskSpec: 'Handle work',
      taskRunId: runId,
      startOptions: {},
      ...(input.handoffMessageId ? { handoffMessageId: input.handoffMessageId } : {})
    })
    db.db
      .prepare('UPDATE dispatch_contexts SET assignee_handle = ?, status = ? WHERE id = ?')
      .run(input.assigneeHandle, input.status ?? 'dispatched', dispatch.id)
    return { runId, dispatchId: dispatch.id }
  }

  it('settles a deferred handoff when its worker reports after an intervening turn', async () => {
    admitHandoff({
      id: 'msg_handoff_1',
      fromBot: botA,
      fromHandle: formatOrcaSessionAddress(CHAT_A),
      toBot: botB,
      toHandle: formatOrcaSessionAddress(BOT_B_HOME)
    })
    const worker = createWorker({
      coordinatorSessionId: BOT_B_HOME,
      assigneeHandle: 'term_w1',
      handoffMessageId: 'msg_handoff_1',
      status: 'dispatched'
    })

    const chatAOwesNothing = () =>
      sideChatOwesNoRunsOrAutomations(db, [], botA.id, [CHAT_A], new Set([CHAT_A]))

    appendMailTurn(BOT_B_HOME, 'turn-1', 'msg_handoff_1')
    await settleBotRequestTurn(runtime, BOT_B_HOME, 'turn-1')
    expect(openBotRequestIds(db)).toEqual(['msg_handoff_1'])
    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_handoff_1')).toBeNull()
    expect(chatAOwesNothing()).toBe(false)

    appendOwnerTurn(BOT_B_HOME, 'turn-2')
    await settleBotRequestTurn(runtime, BOT_B_HOME, 'turn-2')
    expect(openBotRequestIds(db)).toEqual(['msg_handoff_1'])

    db.db
      .prepare("UPDATE dispatch_contexts SET status = 'completed' WHERE id = ?")
      .run(worker.dispatchId)
    const report = db.messages.insertMessage({
      from: 'term_w1',
      to: `run:${worker.runId}`,
      subject: 'Done',
      type: 'worker_done',
      runId: worker.runId,
      payload: JSON.stringify({ dispatchId: worker.dispatchId, outcome: 'succeeded' })
    })
    appendMailTurn(BOT_B_HOME, 'turn-3', report.id)
    await settleBotRequestTurn(runtime, BOT_B_HOME, 'turn-3')

    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_handoff_1')).toBe('unanswered')
    expect(openBotRequestIds(db)).toEqual([])
    expect(db.botRequestOutcomes.listOpenBotHandoffs(botB.id)).toEqual([])
    expect(chatAOwesNothing()).toBe(true)
  })

  it('settles a Run-routed handoff when Orca reports the worker loss as its Dispatch', async () => {
    const run = db.runs.createRun({
      objective: 'Home run',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: BOT_B_HOME
    })
    admitHandoff({
      id: 'msg_run_handoff',
      fromBot: botA,
      fromHandle: formatOrcaSessionAddress(CHAT_A),
      toBot: botB,
      toHandle: `run:${run.id}`,
      runId: run.id
    })
    const worker = createWorker({
      coordinatorSessionId: BOT_B_HOME,
      assigneeHandle: 'term_w_run',
      handoffMessageId: 'msg_run_handoff',
      status: 'completed',
      runId: run.id
    })

    appendMailTurn(BOT_B_HOME, 'turn-1', 'msg_run_handoff')
    appendOwnerTurn(BOT_B_HOME, 'turn-2')
    const loss = db.messages.insertMessage({
      from: `dispatch:${worker.dispatchId}`,
      to: `run:${run.id}`,
      subject: 'Worker exited',
      type: 'escalation',
      runId: run.id
    })
    appendMailTurn(BOT_B_HOME, 'turn-3', loss.id)
    await settleBotRequestTurn(runtime, BOT_B_HOME, 'turn-3')

    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_run_handoff')).toBe('unanswered')
    expect(openBotRequestIds(db)).toEqual([])
  })

  it('keeps a deferred handoff open while another chat worker is still running', async () => {
    admitHandoff({
      id: 'msg_handoff_active',
      fromBot: botA,
      fromHandle: formatOrcaSessionAddress(CHAT_A),
      toBot: botB,
      toHandle: formatOrcaSessionAddress(BOT_B_HOME)
    })
    const finished = createWorker({
      coordinatorSessionId: BOT_B_HOME,
      assigneeHandle: 'term_w_done',
      handoffMessageId: 'msg_handoff_active',
      status: 'completed'
    })
    createWorker({
      coordinatorSessionId: BOT_B_HOME,
      assigneeHandle: 'term_w_busy',
      status: 'dispatched'
    })

    appendMailTurn(BOT_B_HOME, 'turn-1', 'msg_handoff_active')
    appendOwnerTurn(BOT_B_HOME, 'turn-2')
    const report = db.messages.insertMessage({
      from: 'term_w_done',
      to: `run:${finished.runId}`,
      subject: 'Done',
      type: 'worker_done',
      runId: finished.runId,
      payload: JSON.stringify({ dispatchId: finished.dispatchId, outcome: 'succeeded' })
    })
    appendMailTurn(BOT_B_HOME, 'turn-3', report.id)
    await settleBotRequestTurn(runtime, BOT_B_HOME, 'turn-3')

    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_handoff_active')).toBeNull()
    expect(openBotRequestIds(db)).toEqual(['msg_handoff_active'])
  })

  it('keeps the handoff open while an open child bot request answers it', async () => {
    admitHandoff({
      id: 'msg_handoff_parent',
      fromBot: botA,
      fromHandle: formatOrcaSessionAddress(CHAT_A),
      toBot: botB,
      toHandle: formatOrcaSessionAddress(BOT_B_HOME)
    })
    const worker = createWorker({
      coordinatorSessionId: BOT_B_HOME,
      assigneeHandle: 'term_w_parent',
      handoffMessageId: 'msg_handoff_parent',
      status: 'completed'
    })
    db.botRequests.admitBotRequest({
      rootKey: 'msg_handoff_parent',
      fromBotId: botB.id,
      toBotId: botC.id,
      purpose: 'question',
      depth: 2,
      record: JSON.stringify({
        fromBotId: botB.id,
        fromBotName: botB.name,
        toBotId: botC.id,
        toBotName: botC.name,
        purpose: 'question',
        depth: 2,
        askers: [{ kind: 'owner' }],
        request: null,
        conversation: null,
        answersRequest: 'msg_handoff_parent'
      }),
      message: {
        id: 'msg_child_q',
        from: formatOrcaSessionAddress(BOT_B_HOME),
        to: formatOrcaSessionAddress(BOT_C_HOME),
        subject: 'Need a fact',
        type: 'question'
      }
    })

    appendMailTurn(BOT_B_HOME, 'turn-1', 'msg_handoff_parent')
    appendOwnerTurn(BOT_B_HOME, 'turn-2')
    const report = db.messages.insertMessage({
      from: 'term_w_parent',
      to: `run:${worker.runId}`,
      subject: 'Done',
      type: 'worker_done',
      runId: worker.runId,
      payload: JSON.stringify({ dispatchId: worker.dispatchId, outcome: 'succeeded' })
    })
    appendMailTurn(BOT_B_HOME, 'turn-3', report.id)
    await settleBotRequestTurn(runtime, BOT_B_HOME, 'turn-3')

    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_handoff_parent')).toBeNull()
    expect(openBotRequestIds(db)).toEqual(['msg_child_q', 'msg_handoff_parent'])
  })

  it('rejects spoofed, unrelated, cross-bot, and other-chat worker reports', async () => {
    admitHandoff({
      id: 'msg_b_home',
      fromBot: botA,
      fromHandle: formatOrcaSessionAddress(CHAT_A),
      toBot: botB,
      toHandle: formatOrcaSessionAddress(BOT_B_HOME)
    })
    admitHandoff({
      id: 'msg_b_side',
      fromBot: botA,
      fromHandle: formatOrcaSessionAddress(CHAT_A),
      toBot: botB,
      toHandle: formatOrcaSessionAddress(BOT_B_SIDE)
    })
    admitHandoff({
      id: 'msg_c_home',
      fromBot: botA,
      fromHandle: formatOrcaSessionAddress(CHAT_A),
      toBot: botC,
      toHandle: formatOrcaSessionAddress(BOT_C_HOME)
    })

    const homeWorker = createWorker({
      coordinatorSessionId: BOT_B_HOME,
      assigneeHandle: 'term_b_home',
      handoffMessageId: 'msg_b_home',
      status: 'completed'
    })
    const unrelatedWorker = createWorker({
      coordinatorSessionId: BOT_B_HOME,
      assigneeHandle: 'term_b_unrelated',
      status: 'completed'
    })
    const sideWorker = createWorker({
      coordinatorSessionId: BOT_B_SIDE,
      assigneeHandle: 'term_b_side',
      handoffMessageId: 'msg_b_side',
      status: 'completed'
    })
    const otherBotWorker = createWorker({
      coordinatorSessionId: BOT_C_HOME,
      assigneeHandle: 'term_c_home',
      handoffMessageId: 'msg_c_home',
      status: 'completed'
    })

    appendMailTurn(BOT_B_HOME, 'turn-1', 'msg_b_home')
    appendOwnerTurn(BOT_B_HOME, 'turn-2')

    const spoofed = db.messages.insertMessage({
      from: 'term_spoof',
      to: `run:${homeWorker.runId}`,
      subject: 'Spoofed done',
      type: 'worker_done',
      runId: homeWorker.runId,
      payload: JSON.stringify({ dispatchId: homeWorker.dispatchId, outcome: 'succeeded' })
    })
    const unrelated = db.messages.insertMessage({
      from: 'term_b_unrelated',
      to: `run:${unrelatedWorker.runId}`,
      subject: 'Unrelated done',
      type: 'worker_done',
      runId: unrelatedWorker.runId,
      payload: JSON.stringify({ dispatchId: unrelatedWorker.dispatchId, outcome: 'succeeded' })
    })
    const crossBot = db.messages.insertMessage({
      from: 'term_c_home',
      to: formatOrcaSessionAddress(BOT_B_HOME),
      subject: 'Cross-bot escalation',
      type: 'escalation',
      runId: otherBotWorker.runId,
      payload: JSON.stringify({ dispatchId: otherBotWorker.dispatchId })
    })
    const crossChat = db.messages.insertMessage({
      from: 'term_b_side',
      to: formatOrcaSessionAddress(BOT_B_HOME),
      subject: 'Cross-chat escalation',
      type: 'escalation',
      runId: sideWorker.runId,
      payload: JSON.stringify({ dispatchId: sideWorker.dispatchId })
    })

    const attempts: readonly [string, string][] = [
      ['turn-spoof', spoofed.id],
      ['turn-unrelated', unrelated.id],
      ['turn-cross-bot', crossBot.id],
      ['turn-cross-chat', crossChat.id]
    ]
    for (const [turnId, messageId] of attempts) {
      appendMailTurn(BOT_B_HOME, turnId, messageId)
      await settleBotRequestTurn(runtime, BOT_B_HOME, turnId)
    }

    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_b_home')).toBeNull()
    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_b_side')).toBeNull()
    expect(db.botRequestOutcomes.getBotRequestOutcome('msg_c_home')).toBeNull()
    expect(openBotRequestIds(db)).toEqual(['msg_b_home', 'msg_b_side', 'msg_c_home'])
  })
})
