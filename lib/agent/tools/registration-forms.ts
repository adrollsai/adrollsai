/**
 * REGISTRATION FORMS AS A TOOL — so a landing page or website the agent builds can use one.
 *
 * The forms an owner creates in Settings live in `profiles.business_info.lead_forms`. Without a way to
 * read them, the agent building a landing page has no idea a registration form exists and will invent a
 * "contact us" section instead — and the whole point of the funnel is that the page collects the people
 * the webinar needs.
 *
 * Read-only and free: it returns each form's slug, its public link, its embeddable URL and the questions
 * it asks, which is everything needed to wire a CTA or an iframe into a page. Nothing here writes or
 * spends.
 */
import { tool } from 'ai';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readForms } from '@/lib/forms/lead-forms';

export function createRegistrationFormTools(supabase: SupabaseClient, userId: string) {
  return {
    list_registration_forms: tool({
      description:
        'The registration forms this business has built (Settings → Forms & Registrations), each with its public ' +
        'link, its embeddable URL and the questions it asks. Use it BEFORE building any landing page, website ' +
        'section or CTA that is meant to collect sign-ups: it tells you which form to point at instead of ' +
        'inventing a contact form. Read-only.',
      inputSchema: z.object({
        includeInactive: z.boolean().optional().describe('Include forms that have been switched off'),
      }),
      execute: async ({ includeInactive }: any = {}) => {
        try {
          const { data: profile } = await (supabase as any)
            .from('profiles')
            .select('business_info, custom_domain')
            .eq('id', userId)
            .maybeSingle();

          const all = readForms(profile?.business_info);
          const forms = includeInactive ? all : all.filter((f) => f.isActive);

          if (!forms.length) {
            return {
              count: 0,
              note:
                'This business has no registration forms yet. Do not invent a contact form and do not claim one ' +
                'exists: say that a form can be created in Settings → Forms & Registrations, and offer to build ' +
                'the page without one for now.',
            };
          }

          const domain = String(profile?.custom_domain || '').trim();
          const host = domain ? `https://${domain.replace(/^https?:\/\//, '')}` : '';

          return {
            count: forms.length,
            forms: forms.map((f) => ({
              title: f.title,
              slug: f.slug,
              /** Send people here. This is the link to put behind a CTA. */
              link: `/register/${f.slug}`,
              /** Drop this in when the form should sit INSIDE the page rather than behind a button. */
              embedUrl: `/register/${f.slug}?embed=1`,
              /** How to attach the height listener, when you are authoring the page HTML yourself. */
              embedNote:
                'The embedded form posts {type:"nobogent-form-height", slug, height} to the parent window; set the ' +
                'iframe height from it so the form never hides its own submit button.',
              questions: f.fields.map((field) => ({ label: field.label, type: field.type, required: field.required })),
              ...(host ? { absoluteLink: `${host}/register/${f.slug}` } : {}),
            })),
            guidance:
              'Point the page CTA at the form that matches its offer, and say which form you used. Never describe a ' +
              'page as collecting registrations unless it actually links or embeds one of these.',
          };
        } catch (err: any) {
          return { error: String(err?.message || err) };
        }
      },
    }),
  };
}
