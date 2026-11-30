'use client';

/**
 * SETTINGS INDEX — categorised, collapsible, and the way into every settings page.
 *
 * The settings page had grown into a long stack of one-purpose cards with no grouping: billing sat
 * next to brand, a calendar sat above team management, and nothing told you which family a thing
 * belonged to. Finding one setting meant reading fifteen rows.
 *
 * So this is the map: six categories, each collapsible and remembered, each row one destination. It is
 * additive — the detailed cards below it are untouched, so nothing that already worked can break.
 */
import * as React from 'react';
import {
  ClipboardList, Workflow, MessageCircle, Phone, Calendar, Palette, Users, Building2,
  CreditCard, BarChart3, Clock, Bell, Plug, ShieldCheck, AlertCircle, ChevronDown,
} from 'lucide-react';

export interface SettingsLink {
  id: string;
  label: string;
  hint: string;
  icon: React.ReactNode;
  /** An ordinary page. */
  href?: string;
  /** An in-page section of the settings screen itself. */
  section?: string;
  /** Small badge, e.g. "New" or a count. */
  badge?: string;
  /** Only show for these roles. */
  roles?: string[];
}

export interface SettingsCategory {
  id: string;
  title: string;
  blurb: string;
  links: SettingsLink[];
}

const iconBox = 'bg-slate-100 text-slate-600 p-2.5 rounded-xl shrink-0';

/**
 * Who owns the business's settings.
 *
 * An `agent` is a team member: the person who works the leads. They need their own profile and their own
 * notifications, and nothing else on this page — not the brand kit, not billing, not broadcasts, not the
 * account audit trail. Reported from a real agent login, where every admin option was visible because only
 * two links ever carried a `roles` list.
 *
 * Written as one constant rather than a `roles` array per link, because the failure mode is exactly that:
 * a new admin option gets added and nobody remembers to gate it. A link with no `roles` is visible to
 * everyone, so the rule going forward is: admin options name their roles, personal ones do not.
 */
const OWNER_ROLES = ['super_admin', 'agency', 'admin', 'client'];

export function buildSettingsCategories(opts: { flaggedCount: number }): SettingsCategory[] {
  return [
    {
      id: 'growth',
      title: 'Growth & Lead Capture',
      blurb: 'Where leads come from and what happens to them next',
      links: [
        {
          id: 'forms',
          label: 'Forms & Registrations',
          hint: 'Webinar and event sign-ups, each one a lead you can broadcast or automate on',
          icon: <ClipboardList size={18} />,
          section: 'forms',
          badge: 'New',
          roles: OWNER_ROLES,
        },
        {
          id: 'automations',
          label: 'Automations',
          hint: 'Follow-ups, drip sequences and AI calling',
          icon: <Workflow size={18} />,
          href: '/dashboard/automations',
          roles: OWNER_ROLES,
        },
        {
          id: 'whatsapp',
          label: 'WhatsApp Automation',
          hint: 'Templates, broadcasts and inbound replies',
          icon: <MessageCircle size={18} />,
          section: 'whatsapp',
          roles: OWNER_ROLES,
        },
      ],
    },
    {
      id: 'ai',
      title: 'AI & Conversation',
      blurb: 'How the agent calls and books people',
      links: [
        {
          id: 'voice',
          label: 'Voice Agent',
          hint: 'Voice, language and the script it speaks',
          icon: <Phone size={18} />,
          section: 'voice',
          roles: OWNER_ROLES,
        },
        {
          id: 'calendar',
          label: 'Calendar & Booking',
          hint: 'Available slots and how bookings are confirmed',
          icon: <Calendar size={18} />,
          section: 'calendar',
          roles: OWNER_ROLES,
        },
      ],
    },
    {
      id: 'brand',
      title: 'Brand & Content',
      blurb: 'What the AI is allowed to look like',
      links: [
        {
          id: 'brand',
          label: 'Brand Kit',
          hint: 'Colour, artwork the AI copies, and the rules it must follow',
          icon: <Palette size={18} />,
          href: '/dashboard/profile/brand',
          roles: OWNER_ROLES,
        },
      ],
    },
    {
      id: 'team',
      title: 'Team & Accounts',
      blurb: 'Who can work the leads, and which accounts you manage',
      links: [
        {
          id: 'team',
          label: 'Team Management',
          hint: 'Agents, permissions and assignment',
          icon: <Users size={18} />,
          href: '/dashboard/team',
          roles: OWNER_ROLES,
        },
        {
          id: 'accounts',
          label: 'Accounts',
          hint: 'Every client account and what is in it',
          icon: <Building2 size={18} />,
          href: '/dashboard/accounts',
          roles: ['super_admin', 'agency'],
        },
      ],
    },
    {
      id: 'billing',
      title: 'Billing & Usage',
      blurb: 'What you pay and what you have used',
      links: [
        {
          id: 'billing',
          label: 'Subscription & Billing',
          hint: 'Plan, invoices and card',
          icon: <CreditCard size={18} />,
          href: '/dashboard/billing',
          roles: OWNER_ROLES,
        },
        {
          id: 'usage',
          label: 'Track Usage & Quotas',
          hint: 'Credits spent on images, video, calls and messages',
          icon: <BarChart3 size={18} />,
          href: '/dashboard/usage',
          roles: OWNER_ROLES,
        },
      ],
    },
    {
      id: 'activity',
      title: 'Activity, Notifications & Compliance',
      blurb: 'What happened, what to be told about, and the legal bits',
      links: [
        {
          id: 'history',
          label: 'Account Activity & Audit History',
          hint: 'Lead transfers, AI generations, launches and credit movements',
          icon: <Clock size={18} />,
          href: '/dashboard/profile/history',
          roles: OWNER_ROLES,
        },
        {
          // Personal, not administrative: an agent must be able to say where their own alerts go.
          id: 'notifications',
          label: 'Notifications',
          hint: 'Which alerts reach you and where',
          icon: <Bell size={18} />,
          href: '/dashboard/notifications',
        },
        {
          id: 'plugins',
          label: 'Plugins & Integrations',
          hint: 'Webhooks and connections to other systems',
          icon: <Plug size={18} />,
          href: '/dashboard/plugins',
          roles: OWNER_ROLES,
        },
        {
          id: 'flagged',
          label: 'Flagged Questions',
          hint: 'Answers the AI was unsure about',
          icon: <AlertCircle size={18} />,
          section: 'flagged',
          roles: OWNER_ROLES,
          ...(opts.flaggedCount > 0 ? { badge: String(opts.flaggedCount) } : {}),
        },
        {
          id: 'legal',
          label: 'Terms & Privacy Compliance',
          hint: 'The policy attached to every form and message',
          icon: <ShieldCheck size={18} />,
          section: 'legal',
          roles: OWNER_ROLES,
        },
      ],
    },
  ];
}

/**
 * Is this section the agent's to open?
 *
 * Hiding a link is not the same as closing a door: the sections are addressable as
 * `/dashboard/profile?section=forms`, and a URL is easy to paste. The profile page asks this before it
 * renders an administrative section, so the gate does not depend on which buttons happened to be drawn.
 */
export function sectionAllowedForRole(section: string, role: string | null): boolean {
  if (!section) return true;
  if (String(role || '') !== 'agent') return true;
  // The agent's own areas. `main` is their profile itself; notifications live on their own page.
  return ['main'].includes(section);
}

const STORAGE_KEY = 'nobogent_settings_collapsed';

export default function SettingsIndex({
  categories,
  role,
  impersonateId,
  onSection,
  onNavigate,
}: {
  categories: SettingsCategory[];
  role: string | null;
  impersonateId: string | null;
  onSection: (section: string) => void;
  onNavigate: (href: string) => void;
}) {
  // Remembered per category, so the shape of this page stays the shape you left it in.
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({});

  React.useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) setCollapsed(JSON.parse(raw));
    } catch { /* a first visit has nothing stored */ }
  }, []);

  const toggle = (id: string) => {
    setCollapsed((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* storage may be full */ }
      return next;
    });
  };

  const visible = categories
    .map((c) => ({
      ...c,
      links: c.links.filter((l) => !l.roles || l.roles.includes(String(role || ''))),
    }))
    .filter((c) => c.links.length > 0);

  return (
    <div className="space-y-3">
      {visible.map((category) => {
        const isCollapsed = collapsed[category.id] === true;
        return (
          <div key={category.id} className="bg-white rounded-2xl border border-slate-200/70 shadow-sm overflow-hidden">
            <button
              onClick={() => toggle(category.id)}
              className="w-full px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-slate-50/70 transition-colors cursor-pointer"
              aria-expanded={!isCollapsed}
            >
              <div className="text-left min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-black text-slate-900">{category.title}</h3>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-500">
                    {category.links.length}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 font-medium truncate">{category.blurb}</p>
              </div>
              <ChevronDown
                size={18}
                className={`shrink-0 text-slate-400 transition-transform ${isCollapsed ? '-rotate-90' : ''}`}
              />
            </button>

            {!isCollapsed ? (
              <div className="border-t border-slate-100 divide-y divide-slate-100">
                {category.links.map((link) => (
                  <button
                    key={link.id}
                    onClick={() => (link.section ? onSection(link.section) : link.href ? onNavigate(link.href) : undefined)}
                    className="w-full px-5 py-3 flex items-center justify-between gap-3 hover:bg-slate-50 transition-colors text-left group cursor-pointer"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={iconBox}>{link.icon}</div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-bold text-slate-900 group-hover:text-blue-700 transition-colors truncate">
                            {link.label}
                          </span>
                          {link.badge ? (
                            <span className="rounded-full bg-blue-50 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider text-blue-600">
                              {link.badge}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-[11px] text-slate-500 truncate">{link.hint}</p>
                      </div>
                    </div>
                    <span className="text-[11px] font-bold text-slate-300 group-hover:text-blue-600 transition-colors shrink-0">
                      Open
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
