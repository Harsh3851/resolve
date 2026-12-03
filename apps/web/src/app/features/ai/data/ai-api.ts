import { Injectable, inject } from '@angular/core';
import {
  type AiPurpose,
  type ApproveDraftRequest,
  type OverrideTriageRequest,
  type UpdateAiSettingsRequest,
  type UpsertOrderStatusToolRequest,
  agentActionSchema,
  aiCallListResponseSchema,
  aiDraftSchema,
  aiSettingsSchema,
  aiToolListResponseSchema,
  aiTriageSchema,
  aiVerifiedDocumentSchema,
  listAiVerifiedDocumentsResponseSchema,
  approveDraftResponseSchema,
  ticketAiResponseSchema,
  ticketSchema,
  upsertOrderStatusToolResponseSchema,
} from '@resolve/shared';
import * as z from 'zod';
import { ApiClient } from '../../../core/api/api-client';
import { endpoint } from '../../../core/identity/endpoints';

const queuedSchema = z.object({ queued: z.literal(true) });

/** Typed calls for the Phase 5 AI contracts (packages/shared/src/api/ai.ts). */
@Injectable({ providedIn: 'root' })
export class AiApi {
  private readonly api = inject(ApiClient);

  /** KB articles marked "verified policy" (owner/admin, `ai.configure`). */
  verifiedDocuments(workspaceId: string) {
    return this.api.get(
      endpoint('listAiVerifiedDocuments', { workspaceId }),
      listAiVerifiedDocumentsResponseSchema,
    );
  }

  verifyDocument(workspaceId: string, documentId: string) {
    return this.api.put(
      endpoint('verifyAiDocument', { workspaceId, documentId }),
      {},
      aiVerifiedDocumentSchema,
    );
  }

  unverifyDocument(workspaceId: string, documentId: string) {
    return this.api.send('delete', endpoint('unverifyAiDocument', { workspaceId, documentId }));
  }

  ticket(workspaceId: string, ticketId: string) {
    return this.api.get(endpoint('getTicketAi', { workspaceId, ticketId }), ticketAiResponseSchema);
  }

  /** Takes an AI-first widget chat from the AI (409 AI_CHAT_NOT_ACTIVE when it no longer has it). */
  takeOverChat(workspaceId: string, ticketId: string) {
    return this.api.post(endpoint('takeOverAiChat', { workspaceId, ticketId }), {}, ticketSchema);
  }

  triage(workspaceId: string, ticketId: string) {
    return this.api.post(endpoint('runTicketTriage', { workspaceId, ticketId }), {}, queuedSchema);
  }

  override(workspaceId: string, ticketId: string, body: OverrideTriageRequest) {
    return this.api.put(
      endpoint('overrideTicketTriage', { workspaceId, ticketId }),
      body,
      aiTriageSchema,
    );
  }

  draft(workspaceId: string, ticketId: string) {
    return this.api.post(endpoint('generateDraft', { workspaceId, ticketId }), {}, queuedSchema);
  }

  approveDraft(
    workspaceId: string,
    ticketId: string,
    draftId: string,
    body: Partial<ApproveDraftRequest>,
  ) {
    return this.api.post(
      endpoint('approveDraft', { workspaceId, ticketId, draftId }),
      body,
      approveDraftResponseSchema,
    );
  }

  rejectDraft(workspaceId: string, ticketId: string, draftId: string, reason: string) {
    return this.api.post(
      endpoint('rejectDraft', { workspaceId, ticketId, draftId }),
      { reason },
      aiDraftSchema,
    );
  }

  approveAction(workspaceId: string, ticketId: string, actionId: string, confirm: boolean) {
    return this.api.post(
      endpoint('approveAction', { workspaceId, ticketId, actionId }),
      { confirmUnverifiedSender: confirm },
      agentActionSchema,
    );
  }

  rejectAction(workspaceId: string, ticketId: string, actionId: string, reason: string) {
    return this.api.post(
      endpoint('rejectAction', { workspaceId, ticketId, actionId }),
      { reason },
      agentActionSchema,
    );
  }

  settings(workspaceId: string) {
    return this.api.get(endpoint('getAiSettings', { workspaceId }), aiSettingsSchema);
  }

  updateSettings(workspaceId: string, body: UpdateAiSettingsRequest) {
    return this.api.patch(endpoint('updateAiSettings', { workspaceId }), body, aiSettingsSchema);
  }

  tools(workspaceId: string) {
    return this.api.get(endpoint('listAiTools', { workspaceId }), aiToolListResponseSchema);
  }

  upsertOrderStatusTool(workspaceId: string, body: Partial<UpsertOrderStatusToolRequest>) {
    return this.api.put(
      endpoint('upsertOrderStatusTool', { workspaceId }),
      body,
      upsertOrderStatusToolResponseSchema,
    );
  }

  calls(workspaceId: string, query: { before?: string; purpose?: AiPurpose }) {
    const params: Record<string, string> = { limit: '50' };
    if (query.before) params['before'] = query.before;
    if (query.purpose) params['purpose'] = query.purpose;
    return this.api.get(endpoint('listAiCalls', { workspaceId }), aiCallListResponseSchema, {
      params,
    });
  }
}
