import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { ActionService } from './actions.js';
import type { DraftService } from './drafts.js';
import type { AiService } from './service.js';
import type { AiSettingsService } from './settings.js';
import type { TriageService } from './triage.js';

export function registerAiRoutes(
  bind: Bind,
  s: {
    ai: AiService;
    settings: AiSettingsService;
    triage: TriageService;
    drafts: DraftService;
    actions: ActionService;
  },
): void {
  bind(CONTRACTS.getAiSettings, [], async (_input, _req, res) => {
    res.json(await s.settings.view(tenantContext(res)));
  });

  bind(CONTRACTS.updateAiSettings, [], async ({ body }, _req, res) => {
    res.json(await s.settings.update(tenantContext(res), body));
  });

  bind(CONTRACTS.listAiTools, [], async (_input, _req, res) => {
    res.json(await s.settings.listTools(tenantContext(res)));
  });

  bind(CONTRACTS.upsertOrderStatusTool, [], async ({ body }, _req, res) => {
    res.json(await s.settings.upsertOrderTool(tenantContext(res), body));
  });

  bind(CONTRACTS.listAiVerifiedDocuments, [], async (_input, _req, res) => {
    res.json(await s.settings.listVerified(tenantContext(res)));
  });

  bind(CONTRACTS.verifyAiDocument, [], async ({ params }, _req, res) => {
    res.json(await s.settings.verifyDocument(tenantContext(res), params.documentId));
  });

  bind(CONTRACTS.unverifyAiDocument, [], async ({ params }, _req, res) => {
    await s.settings.unverifyDocument(tenantContext(res), params.documentId);
    res.status(204).end();
  });

  bind(CONTRACTS.listAiCalls, [], async ({ query }, _req, res) => {
    res.json(await s.ai.listCalls(tenantContext(res), query));
  });

  bind(CONTRACTS.getTicketAi, [], async ({ params }, _req, res) => {
    res.json(await s.ai.ticketAi(tenantContext(res), params.ticketId));
  });

  bind(CONTRACTS.takeOverAiChat, [], async ({ params }, _req, res) => {
    res.json(await s.ai.takeOverChat(tenantContext(res), params.ticketId));
  });

  bind(CONTRACTS.runTicketTriage, [], async ({ params }, _req, res) => {
    res.status(202).json(await s.ai.requestTriage(tenantContext(res), params.ticketId));
  });

  bind(CONTRACTS.overrideTicketTriage, [], async ({ params, body }, _req, res) => {
    res.json(await s.triage.override(tenantContext(res), params.ticketId, body));
  });

  bind(CONTRACTS.generateDraft, [], async ({ params }, _req, res) => {
    res.status(202).json(await s.ai.requestDraft(tenantContext(res), params.ticketId));
  });

  bind(CONTRACTS.approveDraft, [], async ({ params, body }, _req, res) => {
    res.json(await s.drafts.approve(tenantContext(res), params.ticketId, params.draftId, body));
  });

  bind(CONTRACTS.rejectDraft, [], async ({ params, body }, _req, res) => {
    res.json(
      await s.drafts.reject(tenantContext(res), params.ticketId, params.draftId, body.reason),
    );
  });

  bind(CONTRACTS.approveAction, [], async ({ params, body }, _req, res) => {
    res.json(await s.actions.approve(tenantContext(res), params.ticketId, params.actionId, body));
  });

  bind(CONTRACTS.rejectAction, [], async ({ params, body }, _req, res) => {
    res.json(
      await s.actions.reject(tenantContext(res), params.ticketId, params.actionId, body.reason),
    );
  });
}
