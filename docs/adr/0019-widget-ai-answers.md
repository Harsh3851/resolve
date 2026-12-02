# ADR-0019: Autonomous, grounded AI answers in the chat widget with human handover

Status: Accepted (01-12-2026). Amends ADR-0010 ("All outbound replies and tool executions require
human approval") for one case only: AI answers in the chat widget that pass every check below.
Tool executions and every other outbound reply still require human approval.

**Context.** Widget visitors expect an immediate answer. Most questions are already answered by
the workspace's public knowledge base, and leading support products answer first with AI and hand
over to a person when they cannot (Intercom Fin, Zendesk AI agents, Freshchat, Swiggy and Zomato
help chat). Resolve already has the pieces to decide when an answer is safe: workspace-scoped
hybrid retrieval over public articles, per-sentence citations, a ground check and output policy,
verified policy articles, a link allowlist, prompt-injection layers and an independent entailment
judge. What it lacked was a path that sends without a person, and a handover that preserves
context. Constraints: free-tier LLM limits (requests and tokens per day), anonymous visitors on a
publishable key (Phase 7 review H1 deferred all anonymous AI work), the operator switch that gates
tenant AI (`AI_TENANT_ENABLE_ALLOWED`, RS-M6), and EU AI Act Art. 50 transparency (applies from
02-08-2026).

**Decision.**

- Per-widget opt-in `aiAnswers.enabled` (default off), recorded with actor, time and confirmation
  text version (`AI_ANSWERS_CONFIRMATION_VERSION`), changeable only with `ai.configure`, available
  only when the operator switch allows tenant AI, workspace AI is enabled with the current consent,
  PII redaction is on, a provider is usable and the widget is enabled. Turning any of these off
  stops AI answers within the 10 s settings cache: new chats are classic human chats, and a chat
  the AI still holds hands over (`ai_off`) on the visitor's next message.
- Audience: everyone (default) or verified visitors only; default max 3 AI answers per
  conversation (1-5).
- The AI answers only from published, public KB articles (optionally verified-only). An answer is
  sent only if every sentence cites an offered passage, the ground check and output policy hold
  nothing back, policy-type claims are backed by verified articles, and the entailment judge
  returns `supported` for every sentence. One failed sentence means no answer (all-or-nothing);
  an unavailable judge means no answer. The model writes no free text (greetings, closings);
  framing and the AI disclosure (intro line, chip, `(AI)` suffix) are rendered by code.
- The model never proposes or runs tools in this path, and may only signal (needsHuman,
  humanRequested, needsAccountData, topic id, sentiment, confidence); code maps signals to reasons.
- Handover is the fallback for every failure and for fixed triggers tenants cannot disable:
  explicit request for a person (English, Hindi, Hinglish), suspected injection, frustration or
  repeated question, turn cap; plus tenant sensitive topics, no confident retrieval, model
  abstention, account-specific questions, budget exhaustion, slow mode, provider failure, timeout
  (13 s turn deadline, 20 s watchdog) and switches off. Reasons come from a fixed enum set by code.
- Handover is sticky (no AI after a person has the conversation, including after an agent reply,
  assignment or explicit take-over); the SLA starts at handover (`slaStartedAt`); the agent sees an
  AI summary card (intent, turns, articles shown, reason, sentiment). AI and system messages never
  count as a first response, never count as outbound, and never make the chat "answered".
- Resolution is reported honestly: confirmed by the visitor ("Yes"), or assumed after 30 minutes
  without a reply, feedback or handover; both are reversed when the visitor writes again, and
  reopens are counted separately.
- Cost: rule and retrieval gates before any LLM call; widget AI calls use the existing widget slice
  of the workspace quota, the platform provider fair share, and the platform token share for chat,
  plus per-conversation, per-prefix, per-network and per-workspace AI-turn caps; slow mode turns
  anonymous AI answers into handovers. This deliberately relaxes Phase 7 H1 for opted-in
  workspaces, within these bounds.
- Every AI answer, handover, AI resolution, takeover and settings change is audited; each turn's
  decision, sources, verdicts and reason are kept in `ai_chat_turns` (no prompt or sentence text).
- Evals gate the decision policy in CI (suite `chat`): zero unsupported sentences sent, handover
  recall 1.0 for human requests, injections and sensitive topics.

**Consequences.**

- Visitors get immediate answers for covered questions and a person, with context, otherwise;
  agents see fewer repetitive tickets and never a conversation the AI is still handling (the
  default inbox hides AI-active chats; `ai=active` shows them for supervision).
- Answer rate is traded for safety: all-or-nothing and the mandatory judge make the AI hand over
  more often than a sentence-dropping draft would, and when the judge is unavailable the AI does
  not answer.
- No token streaming: answers appear whole after the checks (typing indicator and a 20 s fallback).
- Anonymous visitors can now spend part of a workspace's AI quota; the spend is bounded and, once
  exhausted, the experience degrades to handover, never to an error.
- New collection (`ai_chat_turns`), new ticket fields (`aiChat`, `slaStartedAt`, `counts.ai`), new
  message metadata (`ai`), new widget routes (feedback, handover, follow-up email), a take-over
  route and an SSE event (`ai.chat.handover`).
- Follow-up emails of anonymous visitors are stored unverified and never mailed in P1 (mailing
  them later needs double opt-in within ADR-0018).
- Legal: the subprocessor register states that widget chat text reaches the generation provider in
  real time; no real tenant enables this before the RS-M6 legal review (the operator switch stays
  off in production until then).

**Implementation notes (01-12-2026).**

- Code: `modules/ai/chat.ts` (`decideChatTurn`, gates G2-G10, and `ChatAnswerService`: jobs,
  watchdog, idle resolution, feedback, "talk to a person"), `modules/ai/rules.ts` (free gates),
  `modules/ai/prompts/chat.ts` (`chat-v2`), `modules/ai/pipeline.ts` (retrieval and judge shared
  with drafts), `modules/widget/ai-copy.ts` (fixed lines), tickets service (`widgetAiAnswer`,
  `widgetHandover`, `widgetAiResolve`, take-over in reply/assign), widget service (settings,
  availability, AI-turn caps, visitor routes).
- Every state change is a conditional write on `aiChat.state` (and, for answers, on the latest
  visitor message id `aiChat.lastInboundId`), so a newer visitor message, a handover or a takeover
  always wins over a running job, and double clicks are idempotent. `ai_chat_turns` is unique per
  (workspace, ticket, visitor message).
- The first-turn prompt carries only the redacted question and passages, so common first
  questions are workspace-cache hits; the judge is cached the same way.
- The retrieval floor `CHAT_MIN_TOP_SIMILARITY` is 0.70 (the KB floor); the chat eval's tune sweep
  is recorded in `evals/ai/chat-baseline.json` (`tuneFloorSweep`).
