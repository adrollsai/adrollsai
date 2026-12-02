'use client'

import { LayoutGrid, Grid3X3, User, Zap, Users, Share2, Rss, Shield, Globe, MessageCircle, BarChart2, Layers, Bot, Sparkles } from 'lucide-react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { createClient } from '@/utils/supabase/client'

export default function BottomNav() {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const supabase = createClient()

  const [showDistribute, setShowDistribute] = useState(false)
  const [role, setRole] = useState<'super_admin' | 'agency' | 'client' | 'admin' | 'agent' | null>(null)
  const [clientFeatures, setClientFeatures] = useState<string[] | null>(null)
  const [isKeyboardOpen, setIsKeyboardOpen] = useState(false)

  useEffect(() => {
    const checkIsInputActive = () => {
      if (typeof document === 'undefined') return
      const active = document.activeElement as HTMLElement | null
      let isInput = false
      if (active) {
        const tag = active.tagName ? active.tagName.toLowerCase() : ''
        isInput = active.isContentEditable || tag === 'textarea' || (tag === 'input' && !['checkbox', 'radio', 'button', 'submit', 'range', 'color'].includes((active as HTMLInputElement).type || ''))
      }
      const isViewportShrunk = (typeof window !== 'undefined' && window.visualViewport) ? window.visualViewport.height < window.innerHeight * 0.85 : false
      setIsKeyboardOpen(isInput || isViewportShrunk)
    }

    const interval = setInterval(checkIsInputActive, 200)
    window.addEventListener('focusin', checkIsInputActive)
    window.addEventListener('focusout', checkIsInputActive)
    window.addEventListener('resize', checkIsInputActive)
    if (typeof window !== 'undefined' && window.visualViewport) {
      window.visualViewport.addEventListener('resize', checkIsInputActive)
      window.visualViewport.addEventListener('scroll', checkIsInputActive)
    }

    return () => {
      clearInterval(interval)
      window.removeEventListener('focusin', checkIsInputActive)
      window.removeEventListener('focusout', checkIsInputActive)
      window.removeEventListener('resize', checkIsInputActive)
      if (typeof window !== 'undefined' && window.visualViewport) {
        window.visualViewport.removeEventListener('resize', checkIsInputActive)
        window.visualViewport.removeEventListener('scroll', checkIsInputActive)
      }
    }
  }, [])

  const rawImp = searchParams.get('impersonate')
  const impersonateId = rawImp ? rawImp.trim().replace(/\s+/g, '-') : null
  useEffect(() => {
    let isMounted = true;

    const checkProfile = async () => {
      const { data: { session } } = await supabase.auth.getSession()

      if (!session?.user) return;

      const { data, error } = await supabase
        .from('profiles')
        .select('enable_distribution, role, client_features')
        .eq('id', session.user.id)
        .single()

      if (!isMounted) return;

      if (error) {
        setRole('admin')
        return;
      }

      const fetchedRole = data?.role?.toLowerCase() as any

      setRole(fetchedRole || 'admin')
      if (data?.client_features) {
        setClientFeatures(data.client_features)
      }

      if (data?.enable_distribution) {
        setShowDistribute(true)
      }
    }

    checkProfile()

    const { data: authListener } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
        checkProfile()
      } else if (event === 'SIGNED_OUT') {
        if (isMounted) {
          setRole(null)
        }
      }
    })

    return () => {
      isMounted = false;
      authListener.subscription.unsubscribe()
    }
  }, [supabase])

  // The agent is a full-screen surface with its own composer pinned to the bottom
  // edge. The nav bar sits above it in z-order, so on a phone it covered the send
  // button — the one control that must never be obscured.
  const isFullScreenSurface = pathname.startsWith('/dashboard/flows') || pathname.startsWith('/dashboard/agent')

  if (!role || isKeyboardOpen || isFullScreenSurface) return null;

  const allNavItems = [
    { name: 'Analytics', icon: BarChart2, path: '/dashboard/analytics' },
    { name: 'Nobo AI', icon: Bot, path: '/dashboard/agent' },
    // The CEO tab is gone from the navigation at the owner's request (2 Dec): the business-level
    // view of the same work did not earn a permanent slot next to the agent, and on a phone-width
    // bar it pushed Ads and Creation further out of reach. The route (/dashboard/ceo) and its
    // loaders still exist and still work — they are simply not advertised in the bar, the same
    // treatment the GBP Suite and GBP Audit tabs already get.
    { name: 'Catalog', icon: LayoutGrid, path: '/dashboard' },
    // { name: 'Feed', icon: Rss, path: '/dashboard/feed' },
    // Creation is its own tab again, at the owner's request: the pipeline view is where they work,
    // and the agent remains the place creatives are produced conversationally. Both surfaces stay;
    // the agent is additive, not a replacement.
    { name: 'Creation', icon: Sparkles, path: '/dashboard/creation' },
    { name: 'Ads', icon: Zap, path: '/dashboard/ads' },
    { name: 'CRM', icon: Users, path: '/dashboard/crm' },
    { name: 'WhatsApp', icon: MessageCircle, path: '/dashboard/whatsapp' },
    // The GBP Suite / GBP Audit tabs were removed from the navigation: the feature
    // is not in use. Their routes (/dashboard/gbp, /dashboard/gbp-audit) still
    // exist and still work — they are simply not advertised in the bar.
    ...(showDistribute ? [{ name: 'Distribute', icon: Share2, path: '/dashboard/distribute' }] : []),
    { name: 'Assets', icon: Grid3X3, path: '/dashboard/assets' },
    { name: 'Profile', icon: User, path: '/dashboard/profile' },
  ]

  const navItems = allNavItems.filter(item => {
    // The agent and the CEO tab are for EVERY account, not just the platform owner.
    //
    // They used to be hidden behind `role === 'super_admin' || email === 'rchopra489@…'`.
    // Nothing on the server agreed with that: /dashboard/agent and /dashboard/ceo need only a
    // signed-in user, /api/agent/v2/* gives every authenticated caller their own harness and
    // E2B workspace, and the CEO loaders read the caller's own business. So the gate hid a
    // working surface from the customers it was built for, and the only people who could find
    // it were the ones who already knew the URL. Both are now shown to all roles.
    //
    // The paywall is untouched and still applies to every dashboard page: this is about which
    // signed-in accounts see the tab, not about who has paid.

    // Hide Accounts from non-admin/non-agency
    if (item.name === 'Accounts') {
      return ['super_admin', 'agency'].includes(role)
    }

    // Hide Pages from non-agency/non-super_admin
    if (item.name === 'Pages') {
      return ['super_admin', 'agency'].includes(role)
    }

    // Hide Distribute from admin accounts
    if (item.name === 'Distribute') {
      return ['super_admin', 'agency'].includes(role)
    }

    // Team visibility
    if (item.name === 'Team') {
      return ['super_admin', 'agency', 'admin', 'client'].includes(role)
    }

    if (role === 'agent') {
      // A restricted staff role: the people who actually work the leads. It deliberately does NOT
      // get the agent console or the CEO view — those are the owner's business-level surfaces
      // (what the business is spending, what it should do next), not a telecaller's tool. Giving
      // them to this role exposed the whole account's strategy to staff.
      //
      // Creation is gone too: it is the owner's production pipeline (briefs, styles, credits), and a
      // member of staff has no use for it. Their creatives arrive through CRM/WhatsApp/Assets.
      return ['Analytics', 'Catalog', 'Inventory', 'CRM', 'Assets', 'Profile', 'WhatsApp'].includes(
        item.name,
      )
    }

    if (role === 'client' && Array.isArray(clientFeatures)) {
      const featureKeyMap: Record<string, string> = {
        'Analytics': 'analytics',
        'Catalog': 'inventory',
        'Inventory': 'inventory',
        'Creation': 'creation',
        'Ads': 'ads',
        'CRM': 'crm',
        'WhatsApp': 'whatsapp',
      }
      const reqKey = featureKeyMap[item.name]
      if (reqKey && !clientFeatures.includes(reqKey)) {
        return false
      }
    }

    return true
  })

  return (
    <div className="nobo-layer-nav fixed bottom-0 left-0 right-0 flex justify-center pointer-events-none bg-white/95 sm:bg-transparent backdrop-blur-2xl sm:backdrop-blur-none border-t sm:border-t-0 border-slate-200/80 shadow-[0_-4px_25px_rgba(0,0,0,0.06)] sm:shadow-none pb-[env(safe-area-inset-bottom)]">
      <div className="bg-transparent sm:bg-white/95 sm:backdrop-blur-2xl sm:border border-slate-200/60 sm:shadow-2xl w-full sm:w-auto sm:max-w-[95%] sm:mb-6 sm:rounded-[2.5rem] px-2 sm:px-6 py-1.5 sm:py-3 pointer-events-auto transition-all">
        <div className="flex items-center justify-start sm:justify-center gap-1 sm:gap-2 overflow-x-auto scrollbar-hide px-3 sm:px-0">

          {navItems.map((item) => {
            const isActive = item.path === '/dashboard'
              ? pathname === '/dashboard'
              : pathname === item.path || pathname.startsWith(`${item.path}/`)

            const href = impersonateId ? `${item.path}?impersonate=${impersonateId}` : item.path

            return (
              <Link
                key={item.name}
                href={href}
                prefetch={true}
                className="flex flex-col items-center gap-1.5 min-w-[64px] xs:min-w-[72px] sm:min-w-[84px] group pt-2 pb-1 shrink-0"
              >
                <div className={`
                  px-4 xs:px-5 py-1.5 rounded-full transition-all duration-300 ease-out flex items-center justify-center relative
                  ${isActive ? 'bg-blue-100 shadow-inner scale-105' : 'bg-transparent group-hover:bg-slate-100'}
                `}>
                  <item.icon
                    size={20}
                    strokeWidth={isActive ? 2.5 : 2}
                    className={`transition-colors duration-300 ${isActive ? 'text-blue-700 animate-in zoom-in' : 'text-slate-500 group-hover:text-slate-700'}`}
                  />
                  {/* The agent is the newest and least-settled surface in the product, and the owner should
                      be able to see that at a glance rather than discover it from a surprise. */}
                  {item.name === 'Nobo AI' && (
                    <span
                      title="Alpha — the agent is new and still changing"
                      className="absolute -top-1 -right-1 px-1 py-[1px] rounded-full bg-amber-400 text-slate-950 text-[7px] xs:text-[8px] font-black uppercase leading-none tracking-wider shadow-sm"
                    >
                      Alpha
                    </span>
                  )}
                </div>

                <span className={`text-[9px] xs:text-[10px] sm:text-xs font-bold transition-all duration-300 ${isActive ? 'text-blue-700' : 'text-slate-500 group-hover:text-slate-700'}`}>
                  {item.name}
                </span>
              </Link>
            )
          })}

        </div>
      </div>
    </div>
  )
}
