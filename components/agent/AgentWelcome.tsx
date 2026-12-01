'use client';

import * as React from 'react';
import { motion } from 'framer-motion';
import { TrendingUp, Building2, Users, Flame, Rocket, Send, ArrowRight } from 'lucide-react';
import { NoboOrb } from './NoboMascot';

/**
 * The first thing an owner sees in the agent, before any conversation exists.
 *
 * It replaces a small bot glyph and two text links with the same idea done
 * properly: the mascot greets you, says in one sentence what this thing is for,
 * and offers four ways to start. Every card sends a real prompt through the same
 * `handleSend` the composer uses, so nothing here is decorative — there is no
 * second code path to keep working.
 */

interface Suggestion {
  title: string;
  hint: string;
  prompt: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  tint: string;
}

/**
 * The six ways in.
 *
 * WHAT CHANGED AND WHY
 * --------------------
 * These used to be a festival video and "today's work" — creative, demo-shaped ideas. They looked good
 * on a slide and were not what anyone opens this thing to do on a Tuesday. Every card here is a job the
 * owner actually repeats: check the ads, look at the business, judge the agent, find the leads worth
 * calling, launch something.
 *
 * Each prompt is deliberately UNDER-SPECIFIED. It states the outcome and stops, because the agent asks
 * for what it needs (budget, audience, offer) and quoting a full brief here would replace its questions
 * with our guesses — and then it would launch on assumptions instead of on the owner's answer.
 */
const SUGGESTIONS: Suggestion[] = [
  {
    title: 'Campaign performance',
    hint: 'Which ads are working, which are wasting money',
    /**
     * The connection check is IN the prompt, not left to the model's judgement.
     *
     * Measured 1 Dec on an account with no Meta: "analyse my campaigns" spent 142 s and 22 tool calls
     * reading maps and schema before reporting that there was nothing to read. A card on the empty state is
     * the first thing anybody taps, so it must decide in one query: connected → the real analysis,
     * not connected → one sentence naming what to connect. Nothing in between.
     */
    prompt:
      'First check in ONE query whether my Meta ad account is connected. If it is, analyse how my campaigns are performing: which are working, which are wasting money, and exactly what you would change. If it is not connected, say in one line what I need to connect and stop — do not go looking for another way to measure it.',
    icon: TrendingUp,
    tint: '#0ea5e9',
  },
  {
    title: 'Whole business',
    hint: "Everything that's going on, in one picture",
    prompt:
      'Give me the full picture of the business right now — leads, calls, campaigns, ad spend, and anything that looks stuck or at risk. Tell me what needs my attention first.',
    icon: Building2,
    tint: '#7c3aed',
  },
  {
    /**
     * "Agent performance" was read — correctly — as the AI's own performance, and the hint said exactly
     * that ("How your AI is handling calls and chats"). But what an owner wants on the opening screen is
     * how their PEOPLE are doing: who is picking up leads, who is sitting on them, who closes. The card is
     * now that question, and the prompt names team members explicitly so the answer is about staff, not
     * about the bot.
     */
    title: 'Team performance',
    hint: 'How each person is handling their leads',
    prompt:
      'Show me how my team is performing. For each team member, tell me how many leads they were assigned, how many they have actually contacted, how many moved forward or closed, and who is sitting on leads. Name the person who needs attention and why.',
    icon: Users,
    tint: '#14b8a6',
  },
  {
    title: 'Hot leads',
    hint: 'The ones most likely to close, and why',
    prompt:
      'Go through the entire CRM and point out the leads most likely to close soon. Tell me who to contact first and why, with the evidence from their activity.',
    icon: Flame,
    tint: '#f97316',
  },
  {
    title: 'Meta ad campaign',
    hint: 'Quoted before anything is spent',
    // Same rule as the card above: one check first, then either the work or one sentence. Measured on an
    // unconnected account, the unhurried version took 361 s and 35 tool calls to reach "it cannot run yet".
    prompt:
      'First check in ONE query whether my Meta ad account is connected. If it is, create a Meta ad campaign for the business and ask me anything you need before you quote it. If it is not connected, say in one line what I need to connect and stop.',
    icon: Rocket,
    tint: '#ec4899',
  },
  {
    title: 'WhatsApp broadcast',
    hint: 'Ask first, send nothing until approved',
    prompt: 'Set up a WhatsApp broadcast campaign. Ask me what you need before anything is sent.',
    icon: Send,
    tint: '#22c55e',
  },
];

export default function AgentWelcome({
  onPrompt,
  onGetStarted,
  disabled = false,
}: {
  onPrompt: (text: string) => void;
  onGetStarted: () => void;
  disabled?: boolean;
}) {
  /**
   * A PRESSED CARD HAS TO LOOK PRESSED.
   *
   * Measured in the browser: pressing one of these cards changed nothing on screen until the session round
   * trip came back, so the card read as unresponsive and people pressed it twice. This is set in the same
   * frame as the click and cleared when the turn starts, which removes "nothing happened" as something the
   * screen can say.
   */
  const [pending, setPending] = React.useState<string | null>(null);
  /**
   * THE OWNER'S OWN WORDS, ON SCREEN, IN THE SAME FRAME.
   *
   * The real bubble is rendered from the session log, which cannot exist until the server has created the
   * session — so pressing a card left this whole screen unchanged for a second or more, and it read as a
   * dead button. This shows the exact text that was sent, immediately, with a working line under it. It is
   * replaced by the real transcript the moment the turn starts, because this component unmounts then.
   */
  const [sentText, setSentText] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!disabled) {
      setPending(null);
      setSentText(null);
    }
  }, [disabled]);
  const start = (s: Suggestion) => {
    if (disabled) return;
    setPending(s.title);
    setSentText(s.prompt);
    onPrompt(s.prompt);
  };

  return (
    <div className="nobo-welcome px-1 pt-4 pb-8 sm:pt-8 sm:pb-10 flex flex-col items-center text-center font-sans">
      {sentText && (
        <div className="mb-4 w-full max-w-lg text-left">
          <div
            className="ml-auto max-w-[85%] rounded-2xl px-4 py-2.5 text-[13px] leading-snug"
            style={{
              background: 'rgba(124,58,237,0.10)',
              border: '1px solid rgba(124,58,237,0.28)',
              color: 'var(--dsw-alias-label-primary)',
            }}
          >
            {sentText}
          </div>
          <div className="mt-2 flex items-center gap-2 pl-1">
            <span className="inline-block h-2 w-2 animate-pulse rounded-full" style={{ background: '#7c3aed' }} />
            <span className="text-[12px] font-medium" style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
              Sent — working on it…
            </span>
          </div>
        </div>
      )}
      {/* Mascot + greeting bubble. `lg` rather than `xl`: 148px of orb is what made this screen feel
          crowded on a laptop, and the words were doing the work anyway. */}
      <div className="nobo-welcome-orb relative flex items-start justify-center">
        <NoboOrb size="lg" state="idle" />
        <motion.div
          initial={{ y: 6, scale: 0.9 }}
          animate={{ y: 0, scale: 1 }}
          transition={{ delay: 0.25, duration: 0.4, ease: 'easeOut' }}
          className="hidden xs:block absolute -right-3 top-2 px-3 py-1.5"
          style={{
            // Tokens, not literals: this bubble is painted in both themes, and a hardcoded
            // white box with dark text is the classic "white card on a dark page" bug.
            background: 'var(--nobo-card)',
            border: '1px solid var(--nobo-bubble-user-border, rgba(124,58,237,0.14))',
            borderRadius: 14,
            borderBottomLeftRadius: 6,
            boxShadow: 'var(--nobo-card-shadow)',
            color: 'var(--dsw-alias-label-primary)',
            fontSize: 12.5,
            fontWeight: 600,
            whiteSpace: 'nowrap',
          }}
        >
          Hello!
        </motion.div>
      </div>

      <motion.h1
        initial={{ y: 8 }}
        animate={{ y: 0 }}
        transition={{ delay: 0.08, duration: 0.35 }}
        className="nobo-welcome-head mt-5 text-[26px] sm:text-[30px] font-bold tracking-tight"
        style={{ color: 'var(--dsw-alias-label-primary)', letterSpacing: '-0.02em' }}
      >
        Any tasks?
      </motion.h1>

      <motion.p
        initial={{ y: 8 }}
        animate={{ y: 0 }}
        transition={{ delay: 0.14, duration: 0.35 }}
        className="nobo-welcome-blurb mt-2 max-w-[30rem] text-[13.5px] sm:text-[14.5px] leading-relaxed"
        style={{ color: 'var(--dsw-alias-label-tertiary)' }}
      >
        I&apos;m Nobo, your marketing department. Ask for a creative, a video, a campaign — or just tell me what
        needs doing today. I&apos;ll quote before I spend anything.
      </motion.p>

      <motion.button
        type="button"
        onClick={onGetStarted}
        disabled={disabled}
        initial={{ y: 10, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ delay: 0.2, duration: 0.4, ease: [0.22, 0.9, 0.24, 1] }}
        whileHover={disabled ? undefined : { y: -2 }}
        whileTap={disabled ? undefined : { scale: 0.98 }}
        className="nobo-cta group mt-6 inline-flex items-center gap-2.5 rounded-full pl-6 pr-2.5 py-2.5 text-[14px] font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
        style={{
          backgroundImage: 'linear-gradient(135deg, #7c3aed 0%, #a855f7 48%, #ec4899 100%)',
          color: '#ffffff',
        }}
      >
        <span className="tracking-tight">Get started</span>
        {/* The arrow lives in a glass chip so the button reads as something you press, not a label. */}
        <span
          className="nobo-cta-chip flex h-8 w-8 items-center justify-center rounded-full"
          aria-hidden="true"
        >
          <ArrowRight size={15} strokeWidth={2.75} className="nobo-cta-arrow" />
        </span>
      </motion.button>

      {/* Ways in. Each one sends a real prompt. */}
      <div className="nobo-welcome-ways mt-8 grid w-full max-w-lg grid-cols-1 sm:grid-cols-2 gap-3 text-left">
        {SUGGESTIONS.map((s, i) => {
          const Icon = s.icon;
          return (
            <motion.button
              key={s.title}
              type="button"
              disabled={disabled}
              onClick={() => start(s)}
              aria-busy={pending === s.title || undefined}
              initial={{ y: 10 }}
              animate={{ y: 0 }}
              transition={{ delay: 0.24 + i * 0.05, duration: 0.3 }}
              className="nobo-suggestion group flex items-start gap-3 px-4 py-3 disabled:opacity-50 disabled:cursor-not-allowed"
              style={{
                background: 'var(--nobo-card)',
                border: `1px solid ${pending === s.title ? s.tint : 'var(--dsw-alias-border-l1)'}`,
                borderRadius: 16,
                boxShadow: 'var(--nobo-card-shadow)',
                opacity: pending && pending !== s.title ? 0.55 : 1,
              }}
            >
              <span
                className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
                style={{ background: `${s.tint}14`, color: s.tint }}
              >
                <Icon size={17} />
              </span>
              <span className="min-w-0">
                <span
                  className="block text-[13px] font-semibold truncate"
                  style={{ color: 'var(--dsw-alias-label-primary)' }}
                >
                  {s.title}
                </span>
                <span
                  className="mt-0.5 block text-[11.5px] leading-snug"
                  style={{ color: 'var(--dsw-alias-label-tertiary)' }}
                >
                  {pending === s.title ? 'Starting…' : s.hint}
                </span>
              </span>
            </motion.button>
          );
        })}
      </div>
    </div>
  );
}
