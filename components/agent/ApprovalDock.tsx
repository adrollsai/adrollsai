'use client';

/**
 * The approval bar that sits directly above the composer.
 *
 * WHY IT IS HERE AND NOT IN THE TRANSCRIPT
 * ----------------------------------------
 * An approval is the one thing in this product that is *blocking* — the agent has stopped and will not
 * continue until a human decides. Rendering it only as a card in the transcript means the owner has to
 * scroll to find what is holding things up, and when the card scrolls out of the loaded window they see
 * a stalled agent with no visible cause. DeepSeek Harness puts the blocking decision above the input,
 * where the eye already is; this is the same idea.
 *
 * The transcript card is deliberately NOT removed. It is the record of what was asked and decided, and
 * deleting history to relocate a button would be a bad trade.
 *
 * The component is presentational: it takes what to show and reports a decision. Fetching and the
 * follow-up message live in the chat, so there is exactly one place that knows how an approval is
 * recorded.
 */
import React, { useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';

export interface PendingApproval {
  actionId: string;
  actionType: string;
  title: string;
  why?: string;
  /**
   * The specifics, drawn from the arguments the tool was called with: which template, which number,
   * how much. An owner cannot honestly approve "a template to a customer" without them, and the card
   * used to show nothing but the title.
   */
  details?: { label: string; value: string }[];
}

/** Plain words for the action type, because "ad_spend" is our word, not the owner's. */
function describeType(actionType: string): string {
  switch (actionType) {
    case 'ad_spend':
      return 'spends real ad budget';
    case 'whatsapp_broadcast':
      return 'messages real customers';
    case 'bulk_call':
      return 'phones real customers';
    case 'create_asset':
      return 'spends credits';
    case 'delete_data':
      return 'deletes data';
    default:
      return 'needs your approval';
  }
}

export default function ApprovalDock({
  approval,
  onDecision,
  disabled,
}: {
  approval: PendingApproval;
  onDecision: (actionId: string, decision: 'approved' | 'rejected') => void | Promise<void>;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState<'approved' | 'rejected' | null>(null);

  const decide = async (decision: 'approved' | 'rejected') => {
    if (busy || disabled) return;
    setBusy(decision);
    try {
      await onDecision(approval.actionId, decision);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="mb-2 flex flex-col gap-2 px-3 py-2.5"
      style={{
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsh-radius-md)',
      }}
      role="group"
      aria-label="Approval needed"
    >
      <div className="flex items-start gap-2">
        <ShieldCheck size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="dsh-t-xs dsh-label-secondary">
            Waiting on you — this {describeType(approval.actionType)}.
          </p>
          <p className="dsh-t-xs dsh-label-primary break-words" style={{ fontWeight: 500 }}>
            {approval.title}
          </p>
          {approval.why && approval.why !== approval.title && (
            <p className="dsh-t-xxxs dsh-label-tertiary mt-0.5 break-words">{approval.why}</p>
          )}
          {/*
            WHAT IT WOULD ACTUALLY DO. An approval card that says only "send template" asks the owner
            to approve something they cannot see: not the template's name, not the number it reaches.
            That is the same blind decision this product no longer offers on WhatsApp, so it must not
            be offered here either.
          */}
          {approval.details?.length ? (
            <dl className="dsh-t-xxxs mt-1.5 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
              {approval.details.map((detail) => (
                <React.Fragment key={detail.label}>
                  <dt className="dsh-label-tertiary">{detail.label}</dt>
                  <dd className="dsh-label-primary break-words" style={{ fontWeight: 500 }}>{detail.value}</dd>
                </React.Fragment>
              ))}
            </dl>
          ) : null}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void decide('approved')}
          disabled={Boolean(busy) || disabled}
          className="dsh-interactive dsh-t-xs px-3 min-h-[44px] sm:min-h-8 flex items-center justify-center"
          style={{
            borderRadius: 'var(--dsh-radius-xs)',
            background: 'var(--dsw-alias-bg-layer-1)',
            border: '1px solid var(--dsw-alias-border-l2)',
            fontWeight: 500,
          }}
        >
          {busy === 'approved' ? 'Approving…' : 'Approve & execute'}
        </button>
        <button
          type="button"
          onClick={() => void decide('rejected')}
          disabled={Boolean(busy) || disabled}
          className="dsh-interactive dsh-t-xs px-3 min-h-[44px] sm:min-h-8 flex items-center gap-1"
          style={{ borderRadius: 'var(--dsh-radius-xs)' }}
        >
          <X size={12} aria-hidden="true" />
          {busy === 'rejected' ? 'Rejecting…' : 'Cancel'}
        </button>
      </div>
    </div>
  );
}
