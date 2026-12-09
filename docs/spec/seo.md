# SEO spec

Marketing pages are statically generated, real HTML, outside the app shell. The app is client-side
and not indexable (`noindex` on app routes).

## Routes

`/`, `/bitcoin-casino`, `/litecoin-casino`, `/monero-casino` (only published when XMR is enabled),
`/games/{game}`, `/provably-fair`, `/provably-fair/{game}`, `/tools/plinko-calculator`,
`/tools/mines-calculator`, `/tools/crash-table`, `/vs/{competitor}`, `/blog/{slug}`.

Tool pages first: live calculators, complete tables, one-click play CTA.
They use the same `src/games` math as the server, so the numbers always match.

`/vs/{competitor}` pages compare only verifiable public facts (house edge, rails, licence, provable
fairness) and never use a competitor's logo or branding.

## Technical

- Schema.org: Organization, WebSite, FAQPage, BreadcrumbList, SoftwareApplication.
- `sitemap.xml`, `robots.txt`, canonical on every page.
- Geofenced regions get the marketing pages with a "not available in your region" notice and no CTA.
- LCP < 2s, CLS = 0 (reserved dimensions, font-display optional, no late-injected banners).
- The licence number and issuer go in the footer of every page.
