/**
 * What a campaign actually earned.
 *
 * THE HOLE THIS FILLS
 * -------------------
 * The CEO engine counts leads and spend, so a campaign that produced 400 enquiries and one paying
 * customer looks identical to one that produced 400 enquiries and twenty. That is the difference
 * between a business and a busy queue, and it is the single reason a growth loop cannot be automated
 * from the numbers we had: you cannot cut the campaign that sells nothing if every campaign reports
 * the same thing.
 *
 * Attribution here is deliberately humble and explicit:
 *   - a lead is tied to a campaign by the fields Meta actually gives us (campaign_id, ad name, source);
 *   - a paying account is tied to a lead by phone tail or email, because that is the only join we have
 *     between the CRM and billing;
 *   - when one account matches several leads, the EARLIEST lead wins. That is the enquiry that
 *     actually acquired the customer, and it stops a later re-import from stealing credit;
 *   - anything unmatched is reported as unmatched, never quietly dropped.
 *
 * Pure: no database, no clock. The caller supplies what it read.
 */

export interface AttributionLead {
  id: string;
  phone?: string | null;
  email?: string | null;
  campaignId?: string | null;
  adName?: string | null;
  source?: string | null;
  /** ISO. Used to pick the acquiring lead when one account matches several. */
  createdAt?: string | null;
}

export interface AttributionAccount {
  id: string;
  email?: string | null;
  phone?: string | null;
  /** True when this account is actually on a paid plan right now. */
  paying: boolean;
  /** Monthly value in paise. Defaults to 0 when unknown — never guessed. */
  mrrPaise?: number;
}

export interface CampaignAttribution {
  /** Stable key: the campaign id when we have one, otherwise the ad name, otherwise the source. */
  key: string;
  label: string;
  leads: number;
  payers: number;
  mrrPaise: number;
  spendPaise: number;
  /** Spend ÷ payers. Null when nothing was spent or nobody converted — not zero, which would read as free. */
  cacPaise: number | null;
}

export interface AttributionResult {
  campaigns: CampaignAttribution[];
  /** Paying accounts that matched no lead at all: organic, referral, a manual close. */
  unattributedPayers: number;
  /** Leads that matched no account — the ones still to convert. */
  unconvertedLeads: number;
}

/** The last 10 digits: what survives +91, spaces, dashes and a leading zero. */
export function phoneTail(raw: string | null | undefined): string {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function emailKey(raw: string | null | undefined): string {
  return String(raw || '').trim().toLowerCase();
}

function campaignKeyOf(lead: AttributionLead): { key: string; label: string } {
  const id = String(lead.campaignId || '').trim();
  if (id) return { key: `campaign:${id}`, label: String(lead.adName || id) };
  const ad = String(lead.adName || '').trim();
  if (ad) return { key: `ad:${ad.toLowerCase()}`, label: ad };
  const source = String(lead.source || '').trim();
  if (source) return { key: `source:${source.toLowerCase()}`, label: source };
  return { key: 'source:unknown', label: 'no campaign recorded' };
}

/**
 * Join leads to paying accounts and roll the money up per campaign.
 *
 * `spendPaiseByCampaign` is keyed the way the caller reads it from Meta — campaign id or name. Both
 * are tried, because the two systems name campaigns differently and refusing to join on that would
 * mean reporting zero cost for every campaign.
 */
export function attributePayingCustomers(
  leads: readonly AttributionLead[],
  accounts: readonly AttributionAccount[],
  spendPaiseByCampaign: Record<string, number> = {},
): AttributionResult {
  // Index the leads by every key that can identify a person, keeping the EARLIEST per key.
  const byPhone = new Map<string, AttributionLead>();
  const byEmail = new Map<string, AttributionLead>();
  const keepEarliest = (map: Map<string, AttributionLead>, key: string, lead: AttributionLead) => {
    if (!key) return;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, lead);
      return;
    }
    const a = String(lead.createdAt || '');
    const b = String(existing.createdAt || '');
    if (a && b ? a < b : Boolean(a)) map.set(key, lead);
  };

  for (const lead of leads) {
    keepEarliest(byPhone, phoneTail(lead.phone), lead);
    keepEarliest(byEmail, emailKey(lead.email), lead);
  }

  const perCampaign = new Map<string, CampaignAttribution>();
  const bucket = (key: string, label: string): CampaignAttribution => {
    const existing = perCampaign.get(key);
    if (existing) return existing;
    const spend = Number(
      spendPaiseByCampaign[key.replace(/^(campaign|ad|source):/, '')] ??
        spendPaiseByCampaign[label] ??
        0,
    );
    const fresh: CampaignAttribution = {
      key,
      label,
      leads: 0,
      payers: 0,
      mrrPaise: 0,
      spendPaise: Number.isFinite(spend) ? spend : 0,
      cacPaise: null,
    };
    perCampaign.set(key, fresh);
    return fresh;
  };

  // Every lead contributes its volume to its campaign, converted or not.
  for (const lead of leads) {
    const { key, label } = campaignKeyOf(lead);
    bucket(key, label).leads += 1;
  }

  const matchedLeadIds = new Set<string>();
  let unattributedPayers = 0;
  for (const account of accounts) {
    if (!account.paying) continue;
    const lead = byPhone.get(phoneTail(account.phone)) || byEmail.get(emailKey(account.email));
    if (!lead) {
      unattributedPayers += 1;
      continue;
    }
    matchedLeadIds.add(lead.id);
    const { key, label } = campaignKeyOf(lead);
    const row = bucket(key, label);
    row.payers += 1;
    row.mrrPaise += Number(account.mrrPaise ?? 0) || 0;
  }

  const campaigns = [...perCampaign.values()]
    .map((row) => ({
      ...row,
      cacPaise: row.payers > 0 && row.spendPaise > 0 ? Math.round(row.spendPaise / row.payers) : null,
    }))
    .sort((a, b) => b.mrrPaise - a.mrrPaise || b.payers - a.payers);

  return {
    campaigns,
    unattributedPayers,
    unconvertedLeads: leads.length - matchedLeadIds.size,
  };
}

/** One line an owner can act on: the campaign to feed, and the one to cut. */
export function describeAttribution(result: AttributionResult): string {
  if (!result.campaigns.length) return 'No campaign has produced a lead yet, so there is nothing to attribute.';
  const earning = result.campaigns.filter((c) => c.payers > 0);
  const burning = result.campaigns.filter((c) => c.payers === 0 && c.spendPaise > 0);
  const lines: string[] = [];
  if (earning.length) {
    const best = earning[0];
    lines.push(
      `${best.label} brought ${best.payers} paying customer${best.payers === 1 ? '' : 's'}` +
        (best.cacPaise !== null ? ` at about ₹${Math.round(best.cacPaise / 100).toLocaleString('en-IN')} each` : '') +
        '.',
    );
  } else {
    lines.push('No campaign has produced a paying customer yet — every rupee so far has bought enquiries, not customers.');
  }
  if (burning.length) {
    const worst = burning[0];
    lines.push(
      `${worst.label} has spent ₹${Math.round(worst.spendPaise / 100).toLocaleString('en-IN')} and produced nobody who pays.`,
    );
  }
  if (result.unattributedPayers) {
    lines.push(`${result.unattributedPayers} paying customer${result.unattributedPayers === 1 ? '' : 's'} came from outside the ads (referral, organic or a manual close).`);
  }
  return lines.join(' ');
}
