# Flake — DECISIONS (v1.0, 2026-11-06)

These are locked decisions for the v1 build, made on Flip's instruction ("you make all the calls"). Each one has a rationale and sources. Tags: **[V]** a verified fact from a cited source; **[J]** a judgment call; **[T]** check against the provider's current docs during integration.

## D0. Existing code: start fresh in `216LABS/flake`
- GitHub has `216LABS/flake`: private, **empty** (size 0, created 2026-10-22, one push, no language). Code search of 216LABS and Lake-Effect-Labs for "plow" and "snow plow" returned nothing. There is no Flake code on the box. Only `insight/FIVE.md` mentions "the weather and AI from Flake" as an idea. **[V]**
- **Decision:** build fresh in the existing empty repo `216LABS/flake`. There's nothing to reuse. **[J]**

## D1. Name, brand, URL
- Name: **Flake by 216LABS**. Marketing path for now: `216labs.dev/flake`; the app runs on `flake.216labs.dev` (a Vercel subdomain). Buy a standalone domain later, once 3+ paying tenants make it worth it. **[J]**

## D2. Stack (matches Flip's Clipppy handoff)
- TypeScript strict, Next.js App Router, pnpm + Turborepo, Tailwind + shadcn/ui, Supabase (Postgres, Auth, Storage, RLS multi-tenant), Drizzle for types and migrations, Vercel (web + Cron), Stripe Connect, Twilio. There's no Python because Flake has no ML or media workers. **[J]**
- Background work uses a Postgres jobs table (`FOR UPDATE SKIP LOCKED`), drained by Vercel Cron hitting `/api/cron/*` every minute. Vercel Cron's per-minute schedule works on Pro plans **[T]**; Supabase pg_cron + `pg_net` is the fallback. **[J]**
- PDFs: `@react-pdf/renderer` on the server, no headless Chrome, so it runs fine on Vercel functions. **[J]**
- Maps: MapLibre GL + OSM raster or vector tiles for the dashboard. Satellite imagery for drawing lot polygons uses a Mapbox Satellite **or** Esri World Imagery basemap, behind a `TileProvider` interface with a mock. **[J][T: confirm the free-tier ToS of the chosen basemap before launch]**

## D3. Weather: NWS gridpoints for forecasts, NOHRSC for observed, archive everything
- **Forecast:** api.weather.gov. `/points/{lat},{lon}` → `forecastGridData` → the `snowfallAmount` layer (an ISO-8601 interval time series, layer-level `uom`, usually mm) on a ~2.5 km grid. It's free open data and requires a descriptive `User-Agent` with contact info. The rate limit isn't published; retry after about 5 s. Supports `Last-Modified`/`If-Modified-Since` → 304. The grid mapping can change, so refresh `/points` periodically. **[V]** Sources: https://weather-gov.github.io/api/gridpoints, https://www.weather.gov/documentation/services-web-API, https://github.com/weather-gov/api/discussions/872
- **Alerts:** `api.weather.gov/alerts/active?point=lat,lon` (Winter Storm Warning, Lake Effect Snow Warning, etc.). **[V/T]**
- **Observed:** the NOHRSC National Gridded Snowfall Analysis. It has 6, 24, 48 and 72 h accumulations, is issued every 12 h, gets reprocessed for 5 days, and is available as GRIB2/NetCDF/GeoTIFF. It's the only CONUS-wide gridded snowfall product that blends in observations. **[V]** Sources: https://www.nohrsc.noaa.gov/snowfall/, https://www.nohrsc.noaa.gov/technology/pdf/PDD_National_Gridded_Snowfall_Analysis.pdf. Because it only comes out every 12 h, it's used for the **evidence record and billing reconciliation**, not live dispatch.
- **Near-real-time "has it hit trigger":** add up NWS forecast `snowfallAmount` for the elapsed intervals since storm start, and combine it with **driver-reported depth at the first site** (a one-tap depth picker in the driver app), plus optional NWS station observations (`/stations/{id}/observations`) for temperature and conditions. A trigger alert fires when forecast-elapsed OR driver-reported depth ≥ the site's trigger. The owner always confirms before dispatch, so there's never fully automatic dispatch in v1. **[J]** Rationale: there's no free, real-time, observed per-site snowfall feed. MRMS gives precip rate, not depth, and needs GRIB decoding, so it's deferred. Plow operators already verify depth themselves before rolling (r/Snowplow and PlowSite trigger threads).
- **Rejected for v1:** the Open-Meteo free tier (non-commercial only, and commercial plans are paid; https://open-meteo.com/en/pricing). Tomorrow.io and Visual Crossing are paid and unnecessary for one metro. They can be added as an optional second source behind the `WeatherProvider` interface. **[V/J]**
- **Evidence archive:** every poll stores the raw JSON response (gzip) in Supabase Storage `weather-archive/{office}/{gridX},{gridY}/{fetched_at}.json.gz`, with a sha256 hash, `Last-Modified`, the request URL, and a `weather_snapshot` row. The proof packet cites the snapshot ids and hashes. This follows SIMA's advice to keep the forecasts you relied on. **[J]**
- **Polling:** each site is mapped to its NWS grid cell, and sites are deduped per cell (Cleveland metro ≈ tens of cells). Poll every 60 min normally, and every 15 min when an alert is active or forecast snowfall in the next 24 h exceeds 0. Always send conditional requests. **[J]**

## D4. Lot sizing for automatic quotes: parcel + footprint estimate, then the owner draws to confirm
- **Parcels (open data):** Cuyahoga (ArcGIS REST `CCFO/Current_Year_Appraisal_Parcels/MapServer`), Summit (FeatureServer `Summit_County_Parcels_for_EAM`, GeoJSON, max 2,000 records/query), Lorain (Auditor open-data hub, GeoJSON/API), Lake (GIS Hub open-data downloads), Medina (Auditor open-data "Medina Parcel Layer v2"). **[V]** Geauga: availability not verified **[T]**.
- **Buildings:** Overture Maps Buildings, which includes Microsoft US footprints (ODbL). **[V]** https://docs.overturemaps.org/attribution/
- **Paved hint:** OSM `amenity=parking` polygons (ODbL). **[V]**
- **Algorithm:** estimated plowable area = OSM parking polygons inside the parcel if any exist, otherwise (parcel area − building footprints) × a land-use paved ratio (residential driveway default 0.12, commercial default 0.55; owner-tunable). The result is shown as an **estimate** with a satellite map, and the owner draws or edits the polygon(s) to confirm. The confirmed polygon area is what's used for pricing. **[J]** Rationale: a parcel alone over-counts lawns, and an ML paved-area model is out of scope for v1. Drawing takes under a minute and also creates the site map that drivers see.
- **Implementation:** one `ParcelProvider` per county behind an interface, queried live by point (no bulk download in v1), with a 30-day cache. Attribution is shown wherever ODbL data is displayed.

## D5. Payments: Stripe Connect, direct charges, a 1% application fee
- **Account type:** Connect accounts where **the connected account pays Stripe fees and Stripe owns loss liability**, with the Stripe-hosted dashboard. This matches "Standard"/`type=standard` behavior. Under the "Stripe handles pricing" model there's no $2/active-account fee and no 0.25% + 25¢ payout fee. Those fees only apply when the platform handles pricing, as with Express/Custom. **[V]** https://stripe.com/connect/pricing, https://docs.stripe.com/connect/direct-charges-fee-payer-behavior
- **Charges:** **direct charges** on the connected account, with `application_fee_amount` = Flake's fee only (Stripe deducts its own processing fee separately). **[V]**
- **Card on file:** collect a PaymentMethod via a SetupIntent at contract signing (`usage=off_session`). After a storm closes and the owner approves billing, create off-session PaymentIntents. 3DS/declines → send a hosted pay link. **[J]**
- **Net-30 commercial:** Stripe Invoicing on the connected account (`collection_method=send_invoice`, `days_until_due=30`) with `application_fee_amount`. Invoicing adds **0.4% per paid invoice** (Starter). **[V]** https://stripe.com/invoicing/pricing, https://docs.stripe.com/connect/invoices
- **Fees the plow company pays to Stripe:** card 2.9% + 30¢; ACH Direct Debit 0.8% capped at $5. **[V]** https://stripe.com/pricing. Flake shows ACH as the default for commercial invoices, since it's cheaper for large invoices.
- **Flake pricing [J]**, compared against competitors.md (Yeti $66.50–95/mo, Plowdesk free / $95, Icey free to 10 sites, Jobber $29–49+, Service Autopilot $49+, LMN $297):
  - **Free:** up to 25 sites, every core feature, **1.0% application fee** on payments run through Flake (min $0.50, max $25 per payment).
  - **Pro: $79/mo** (or $790/yr): unlimited sites, subcontractor pay statements, QuickBooks Online export, custom SMS sender, and an application fee of **0.5%**.
  - **Free first season** for early testers through April 30, 2027: no Pro charge, and the application fee is still 1% (that's the business model). Owners can turn off online payments entirely and use Flake free with up to 25 sites.
  - Rationale: priced under Yeti and Plowdesk paid tiers, matching the "free + payments cut" model Flip wants. A 1% fee on a $3,000 storm-billing night is $30.

## D6. SMS: Twilio, one toll-free number per tenant, verified in that tenant's name
- Flake is an **ISV**. Twilio requires each customer to have its own subaccount, Secondary Customer Profile and registration in the customer's name, not the ISV's. **[V]** https://www.twilio.com/en-us/blog/developers/best-practices/direct-customer-to-isv-rearchitecture-guide
- A2P 10DLC costs: brand $4.50 (Standard brand with vetting $46), campaign vetting $15, Standard campaign $10/mo, a typical 7 business days, and rejections are common. **[V]** https://help.twilio.com/articles/1260803965530
- Toll-free verification: 3–5 business days. Since Feb 17, 2026 it needs a business registration number (except sole proprietors), and it doesn't carry over between subaccounts. **[V]** https://www.twilio.com/en-us/changelog/business-registration-numbers-required-for-toll-free-messaging-p
- **Decision:** v1 uses a **Twilio subaccount per tenant + one toll-free number, verified with the tenant's EIN and business details**, submitted during onboarding through the API. That's faster, with no TCR brand or campaign monthly fees. While verification is pending, Flake sends driver links by **email and on-screen QR / copy-link**, and customer notices by email. SMS turns on automatically once Twilio reports `TWILIO_APPROVED`. 10DLC is a later upgrade for local-number branding. **[J]**
- Message classes: (a) crew messages (route links, call-outs) to employees and subs who opted in at invite time; (b) transactional customer notices (on the way, done + photo, invoice) for customers who opted in on the contract or quote page. No marketing SMS in v1. STOP/HELP handled through Twilio Advanced Opt-Out, mirrored in the `sms_consent` table. **[J]**
- Alternatives considered: Telnyx and Plivo have similar ISV registration burdens, and Flip's 216LABS already works with Twilio. **[J]**

## D7. Driver app: a no-install PWA with an offline queue; native app later
- iOS home-screen and Safari web apps **don't support Background Sync, Periodic Sync, Background Fetch, or background geolocation**. Geolocation works only in the foreground. IndexedDB works but can be evicted under storage pressure. Installed home-screen apps aren't subject to the 7-day ITP cap. **[V]** https://progressivewebapps.com/background/, https://webkit.org/blog/14403/updates-to-storage-policy/
- **Decision:**
  - Every action (arrive, photo, salt, depth, done, problem) is written first to an IndexedDB outbox with a client UUID and device timestamp.
  - It's flushed on `online`, `visibilitychange` and app open, and every 15 s while the page is open.
  - The server is idempotent on client UUID.
  - The UI shows saved / sending / synced status per stop.
  - Photos are captured with `<input type="file" accept="image/*" capture="environment">`, keeping the **original** file (no client-side compression below 2560 px on the long edge, JPEG q≥0.85), and stored in the outbox as a Blob.
  - "Arrive" is one big button that captures foreground GPS. **Geofence auto-arrive happens only while the page is open** (`watchPosition` while a route is active). True background geofencing needs the native app, which is planned for v2 (Expo).
  - `navigator.storage.persist()` is requested.
  - The server records `device_time`, `received_time` and GPS accuracy. Edits after the fact are append-only corrections. **[J]**

## D8. Timeline
- The NWS Cleveland climatology average date for the first measurable snow (≥0.1") is **Nov 10**. **[V]** https://www.weather.gov/cle/CLE_SnowClimo. Real plowing storms usually come in December. **[J]**
- **Build target:** a usable v1 for 1–3 Lakewood/west-side test operators by **Dec 1, 2026**, with the free season running through Apr 30, 2027. **[J]**

## D9. Things deliberately NOT decided by research (only real plow customers can answer)
See PLAN.md §9 "Open questions for prospects."

## D10. Billing and quoting calls made Nov 13, 2026 (issues 101, 112)
Made by the engineering agent at Sam's request ("make all the decisions"). Each is easy to change if a pilot says otherwise. **[J]**
- **One quote per customer and season.** A lot quoted while another of the customer's quotes for that season is waiting joins its link. One signature accepts every lot; each lot still gets its own contract and signed PDF.
- **A re-sign mid-season** bills what is left of the new total over the installments left, so the season adds up to the price signed. A re-sign below what was already billed bills nothing more.
- **A lot with no contract for the storm's season** is priced from last season's contract, with an info note on the draft. A seasonal lot with no contract this season needs a decision (new quote, or waive to plow it free).
- **Payments not connected:** approved bills wait with what to do next, seasonal installments are recorded monthly as "Bill it yourself", and the office records checks and cash with Mark paid. The customer's records page shows those bills as due with "pay by check or phone".
- **New quotes from April to June** default to next winter's season. Seasons are written like 2026-27.
- **The installment job runs daily** (it bills at most one installment per lot per local month), so the first installment goes out the day after signing.

## D11. Calls made Nov 14, 2026 (issues 119 to 124)
Same basis as D10. **[J]**
- **A visit the office records** (no visit came from the phone) carries one info note, "recorded by the office", instead of location and photo flags. Recording it is the office's sign-off; the correction log keeps who and why for proof packets.
- **Seasonal quotes state the plan**: the season total, the monthly amount, and when the first installment is billed (the month signed, or July for a season signed ahead). The payment line follows how each lot is billed.
- **Records page**: a $0.00 bill shows "No charge" and is never due. Seasonal installments are listed, and unpaid ones count in what's owed.
- **How customers pay you** (Settings, Payments) is free text the company writes once: checks to, mail to, Zelle. It replaces the generic "pay by check or over the phone" on the records page.
- **Storms list**: Live and Ready to bill storms always show, plus the 5 newest billed ones; older billed storms sit behind Show older. Every storm stays reachable in the billing picker, grouped by status.
- **Late alerts** only show while a storm is live, once per lot across passes.
- **Crew join links** are used up when the driver joins: the link can't change their email afterwards. A new link from the office is a fresh invite. (No expiry date yet; that needs a column.)
- **New quotes** are for this season or next only, picked from a list. Contracts already signed keep whatever season they have.
- **Viewers can make proof packets** (read-only copies an insurer asks for), up to ten a minute each. Write buttons are hidden for viewers, not just greyed out.
- **The same customer sent twice within two minutes** is refused as a duplicate. Two customers can still share a name on purpose after that.
- **Tables turn into cards whenever their box is narrow**, by the box's own width, so a tablet beside the sidebar gets cards instead of a cut-off table.
- **Retiring a lot, or archiving its customer, withdraws its unsigned quotes.** The link then can't sign a contract for a lot that's out of service. Restoring the lot means sending a new quote.
- **The dashboard counts only active customers and lots** for the first-run card, Start a storm, the setup list and waiting quotes.

## D12. Calls made Nov 15, 2026 (issues 140 to 159)
Same basis as D10. **[J]**
- **Driver work that syncs after the close** (a Done, an Undo, a skip after arriving) remakes the drafts still in review half a minute later, the same as a late after photo. An approved or charged bill is never changed: Billing names the lot whose visit was undone so the office can credit it.
- **Reopening a storm keeps voided bills voided.** Closing again drafts everyone else; a voided bill comes back only with Unvoid, which remakes it from the visits.
- **A visit stamped more than 6 hours before the storm started or 12 hours after it closed** is held with a "phone clock looks wrong" flag. The phone's time is still what's recorded.
- **Payroll counts a whole shift in the period it started.** Two back-to-back reports add up to the hours worked. Times within an hour of a clock change carry EST or EDT.
- **A mid-season seasonal re-sign** says what is left to bill, on the quote, the signed PDF and the lot page. If the new price is above what was billed and every installment is used up, the rest is billed as one more installment.
- **Swapping a run's driver** leaves a visit the first driver started with them: they finish it from their link. A phone opening its own link fresh picks up its own open visit.
- **Driver actions keep only real services and salt units.** Salt over a plausible amount per visit is held for the office as "salt missing". Photos must be JPEG, PNG, WebP, HEIC, AVIF or GIF.
- **Restoring an archived customer brings back the lots archiving retired**, onto the routes they were on. A lot retired on its own before stays retired. Restoring a single lot also puts it back on its routes.
- **Customer saves send only the fields changed**, with what they were. If someone else changed that field since, the save is refused with "Reload to see their changes".
- **Each wizard step is a browser history entry**, and leaving with unsaved entries asks first.
- **Sign-in returns to the page that asked for it.** The magic link carries it in a short-lived cookie, since the emailed link can't carry a query. Only local paths are allowed.
- **Running late** needs a time, picked with a time picker that starts an hour from now. **A Done with no photo** says "cleared at" without a link.
- **The lot page and customer page show the agreement in force this winter**: a renewal for next winter doesn't count, and last winter's carries over with a note until this winter's is signed. Storms from an earlier winter show their year.
- **Texts and email are included on both plans.** Flake sets up and pays for each company's verified toll-free number and the texts it sends. The pricing page says so, with Stripe's fees as a footnote under the plans.
- **Crew messages go in the driver's language**: the route link, call-out, invite and route-changed messages have Spanish versions, and a call-out answered "Sí" counts as yes. Customer messages stay in English for now.
- **The mailing address and legal name live on Settings, Company**, and the dashboard's setup list asks for the address. The toll-free form shares the same fields.
- **Rate card depth tiers are editable**: 2 to 8 tiers, each deeper than the last, as a multiple of the push price.
- **Invoices print**: every bill past review has an invoice PDF (number FL- plus 8 characters, lines, total, terms, how to pay), for the office and on the customer's records page.
- **The customer list shows 100 at a time**, with Newest, Name A to Z and Most sites. Newest stays the default.

## D13. Weather for a nationwide product (Nov 15, 2026)
Sam: Flake will be sold nationwide, not only in NE Ohio. **[J]**
- **A tier price's depth comes from evidence, never the forecast**: the depth the crew measured at the lot, else NOAA's observed snowfall (NOHRSC) at the lot, else the deepest a crew measured at a lot within 10 miles in the same storm. The line says which ("measured on site", "NOAA observed", "measured at a lot nearby"). With none of them, the bill is held as depth missing.
- **Driver and NOAA more than 1.5" apart** holds a tier bill for review; it still uses the driver's depth, which was measured at the lot.
- **The forecast drives alerts and the dashboard only.**
- **A lot outside NWS coverage** (Canada, offshore, a misplaced pin) is marked checked with no forecast area and says so on the dashboard; it no longer counts toward the weather breaker that pauses weather for every company.
- **Refreeze alerts** are their own alert, for lots with a salt contract: freezing rain or drizzle within 12 hours, or snow still down (snow in the forecast's last 48 hours, or a storm in the last 3 days) that melts above 32 F and freezes again within 18 hours. One per lot per day, saying when and how cold.
- **Alert list** adds Freezing Fog Advisory and Blizzard Watch.

## D14. Site walk and equipment (Nov 15, 2026)
Sam picked these; the details are mine. **[J]**
- **Site walk** lives on each lot's page, by season (the quoting season by default): a kind (damage already there, where piles go, hazard, drain, note), a note, and an optional photo. Photos are re-encoded, hashed and dated from the photo itself. Proof packets print the walk for the seasons they cover.
- **Trucks** are listed in Settings, Equipment, for owners and dispatchers. A truck is retired, never deleted, so its log and past storms stay. Truck names are unique among trucks in service.
- **A route's default truck** goes onto each storm's run and the next pass; the board can change it. Proof packets name the truck at each visit. Truck is optional everywhere, so a one-truck company never sees it until it adds one.
- **The equipment log** takes fuel (gallons, optional cost), meter hours, maintenance (what was done, optional cost) and notes, optionally against a storm. Reports shows per truck: storm routes, fuel, fuel cost, maintenance cost and the latest meter reading.
- **Maintenance reminders** (every N hours or days) are built (Nov 19): hours from the meter, or storm-run hours when no reading exists; due soon at 90%, overdue past it; on the dashboard only, no messages.

## D15. Sub pay and incident packets (Nov 16, 2026; issues 160 and 163)
STAR asked open questions on both; these are the answers. **[J]**
- **Sub pay across storms** is a Reports section for owners and dispatchers on Pro: per sub, storms, visits, hours, bags and total, priced exactly like each storm's Sub pay page, with a CSV for 1099 bookkeeping. Viewers don't see pay.
- **Crew hours are for payroll**, so they list employees only; "Show subs too" adds subcontractors.
- **Flat sub pay**: per storm is one line per storm worked; per season is paid in five equal months, November through March, while the sub is on the crew. A sub who leaves stops getting later months.
- **Per-lot sub rates, sub companies and a sub login** wait for a later round (they need tables and a new role).
- **Incident packet** is a third proof mode: pick the lot and the moment, and it covers 72 hours before to 24 after. It opens with a plain summary (last service before, next after, hours between, freezes after the last service, precipitation, what the contract covers), and adds the crew's problem reports and every hourly observation from the lot's airport station.
- **Observed station weather** comes from the Iowa Environmental Mesonet's archive of NWS/FAA airport reports, which keeps decades; the NWS's own feed keeps about a week, too short for a claim. It's saved as evidence with its request URL and hash, and reused for the same window so a packet made again hashes the same.
- **Proof packet headings** no longer overlap the line under them.

## D16. Text, not email (Nov 16, 2026)
Sam: "i dont want to email drivers ever, i want all the communication to be text." **[S]**
- **Drivers are never emailed.** Route links, route changes and call-outs go by text, only to a driver who said yes to texts. Until a company's texting is set up, the storm board's QR code and "send from my phone" link are how a driver gets the route, and the board says so.
- **Crew invites** aren't emailed either: the office gets the join link with "Text it from my phone", which opens its own phone's messages. The join page asks for the driver's mobile and their yes to texts; there is no email field, and the crew form has none.
- **Customers and office alerts** move to text next, then owner sign-in by a code sent by text, so Flake needs no email service.
- **Texting's limits stay**: a person must opt in before a company texts them, and texting needs Twilio and a verified number per company.

## D17. Plan all routes and QuickBooks (Nov 19, 2026; issues 68 and 162)
Sam: "just make all the descions yourself." **[J]**
- **Plan all routes** splits lots across the routes picked, one truck each, balancing each truck's minutes, not its stop count. Lots stay on the route that already had them where it costs little. Nothing saves until Save all routes, and a route edited since the plan was made blocks the save.
- **QuickBooks Online only** for the pilot. Desktop, Xero and FreshBooks wait for someone to ask.
- **A bill goes to QuickBooks when it is approved**, and a seasonal installment when it is billed. Card customers get an invoice plus a payment, not a sales receipt, so every customer looks the same in the books.
- **Flake owns invoices, QuickBooks owns payments.** A payment recorded in QuickBooks marks the Flake bill paid (part paid says what's left). A card payment through Flake is posted to QuickBooks. A bill the office marks paid by hand is not posted: the bookkeeper records that money where it landed. Stripe fees are not posted yet.
- **Never overwrite, never void silently.** An invoice edited or deleted in QuickBooks, a bill voided in Flake after it went over, and a bill paid in QuickBooks while its emailed invoice or card charge is still open here all show under Settings, Accounting, Needs a look.
- **A private Intuit app** is enough for the pilot. Keys: `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`, `QBO_WEBHOOK_VERIFIER`, and `QBO_ENV=production` once the app is approved (sandbox until then). Redirect URI `https://flake.216labs.dev/api/integrations/qbo/callback`, webhook `https://flake.216labs.dev/api/webhooks/qbo`. Without keys, Settings says QuickBooks isn't set up and the CSV export still works.

## D18. Business tools (Nov 19, 2026; issues 165 to 170)
Sam: "just make all the descions yourself." Text only (D16) holds throughout: nothing here emails anyone. **[J]**
- **Receivables (168).** Net-30 storm bills are due 30 days after the storm closed, others that day, installments 30 days after billing; the office can set any bill's due date. Installments age and get reminders like storm bills. Office-recorded payments are a ledger: part payments leave the rest open, paying the rest marks the bill paid, voiding a payment reopens it. Overdue reminders are texts the office sends one at a time (or from its own phone without consent); nothing goes out by itself. Statements print, save as PDF or download as CSV.
- **Payroll (170).** Weekly by default, workweek from Sunday, overtime past 40 per workweek at 1.5x unless set, a shift counts in the week it started. Holidays are a list the owner types; none are preloaded. Storm rate covers every hour on a run. Gusto and ADP files, matched by name or the payroll id on the crew form. Subs never appear.
- **Salt yards (169).** Average cost of priced deliveries. Every company has at least one yard; more can be added. Application units don't change the pile. Reorder alerts on the dashboard only.
- **Profit (167).** Billed revenue by default, "Collected only" as an option. Seasonal installments count in the lot's season. Flag below $0 by default; an optional margin threshold. Drive time isn't costed yet.
- **Insurance and claims (165).** One current certificate of insurance per sub; any coverage counts. Alerts 30 days ahead. Missing or ended cover warns, never blocks. Certificates are downloaded, never emailed. Claims hold status and incident packets; nothing is sent.
- **Bids and renewals (166).** Renewal reminders from August 1 (or the company's date; July 1 at the latest). A declined quote shows on the bid; the office marks it lost. One list for residential, HOA and commercial. A renewal is a draft copy for next season, never sent or accepted by itself.

## D19. Ready for a first real company (Nov 19, 2026; issues 171 to 180)
Sam: "just make all the descions yourself." **[J]**
- **Sending is off for every company until 216LABS turns it on (171).** The switch is per company, on Settings, System, 216LABS, "Which companies Flake sends for" (`/admin/sending`), for the people in `ADMIN_EMAILS` only. It covers every email and text Flake sends for a company, including salt orders and the text to the company phone. Since D25 (issue 244), office alert emails to the company's own signed-in team are the one exception. A stopped send is logged as "Not sent: sending is not on yet" and never fails the storm or bill around it; pressing Send again after the switch goes out. Texts still need the company's verified number and each person's yes. Feedback to 216LABS and login codes are not company sends. D16 still holds: sending being on doesn't bring back driver email.
- **Terms and Privacy at signup (172).** Linked under sign-in and setup; setup has a required box, and the server refuses a company without it. The company row keeps who agreed, when, and the policies' "last updated" dates (`lib/legal.ts`, which the pages also show). Companies made before this aren't asked again.
- **Setup path (173).** The dashboard checklist is the one place: business name and address, prices, first customer (or import), drivers (or import), routes, then Stripe and the text number only when the platform has their keys, then an optional logo. "Check your prices" counts once the rate card is saved, even unchanged. EIN stays asked at texting submit and only its last 4 are kept. The logo is a PNG or JPEG up to 1 MB, shown on quotes, the records page and PDF bills.
- **Crew import (174)** matches the customer import: name needed, phone, kind and language optional, nobody contacted or opted in. Someone already on the crew, by mobile or by name when there's no mobile, is left out.
- **No keys, no dead buttons (175).** Without Stripe keys, Connect Stripe and Go Pro are replaced by a note; without Twilio keys, the texting submit is. They come back by themselves once the keys are set.
- **Rate limits are shared (176)** through a Postgres counter per key and minute, after a quick per-instance check. Driver links keep the per-instance check only: drivers' phones call them all night and the links can't be guessed. If the counter can't be reached, the request goes through.
- **Sentry (180)** is allowed in the CSP for the DSN's own host only.

## D20. No public prices this season (Nov 19, 2026; issues 181 and 182)
Flip is reworking pricing for next season. **[J]**
- **/pricing redirects (308) to /free-season**: free for the 2026-27 season, every feature, unlimited sites, no card, next season's pricing announced before it starts and nobody charged without agreeing. Nav, footer, home page and sitemap no longer list Pricing. /compare shows "Free for the 2026-27 season" for Flake and keeps competitors' published prices.
- **In the app, a company inside its free season sees no plans, prices or upgrade buttons** on Settings, Plan. After the season (or for a company without one) the old Plan panel comes back unchanged. Billing logic, plans and the site cap are unchanged.
- **The Flake fee on payments through Flake is still charged (D5), so it isn't hidden**: the free-season page, Plan and Terms say there is a small Flake fee on card and bank payments, and billing review shows its amount on each bill before it is sent. No percentage is published while pricing is reworked. Stripe isn't connected on production, so nobody pays it yet.
- **Terms** no longer point to a pricing page: the fee's amount is shown in billing review before a bill is sent, and any later charge or fee change is shown and agreed before it applies. Terms date moved to Nov 19, 2026.

## D21. Customers get their links by text from the office's phone (Nov 21, 2026)
Follows D16 (text, not email). **[J]**
- **Every customer link has "Text it from my phone"** next to its copy button: a new quote, a quote on the site page, a resent quote, the records page, and each bill in billing review. It opens the office phone's Messages with the customer's mobile and a short message with the company name and the link. Flake sends nothing, so it needs no consent, no Twilio and no sending switch. Overdue reminders already worked this way (D18).
- **Email stays where it already was** (a company with sending on, a customer with an email, Stripe's own invoices). Nothing new emails anyone.
- **Owner sign-in is still an emailed code.** Moving it to a text code needs Twilio in Supabase (or custom SMTP for the email code); see the launch list.

## D22. Beta-season operations (Nov 22, 2026; issues 212-239)
Sam: "test everything ... then fix them all." **[J]**
- **A declined quote keeps a lot off storms (218).** A lot with a declined quote and nothing signed stays off new storms and Plan all; a lot never quoted still goes, flagged.
- **No-shows (234).** A run's driver is Confirmed, Declined, No reply, Opened link or Not opened. An office alert goes out 30 minutes (company setting) before a run's first open-by if it's still unanswered. Standby drivers are chosen per storm; "Offer to standbys" texts them and the first YES gets the run, with the others told it's taken. A hand-off is the existing driver change (done visits keep their driver), logged for the after-storm crew report. Stored as settings: no schema change.
- **Long shifts (235).** Hours come from the same phone events as payroll (a 2-hour gap ends a shift). Defaults: warn at 14 h on, 8 h rest. One alert per driver per shift and threshold; the driver sees a note, never a block. Not a DOT/CDL hours-of-service check.
- **Salt (232).** A surcharge (per ton, per 50 lb bag or per salting, with dates) adds its own line to drafts made from then on, priced from recorded salt; approved bills never change and nobody is told automatically. Rationing is company-wide or per storm; each lot marks priority areas; drivers see "priority areas only, about half"; proof packets record the policy.
- **Contract terms (233).** Per inch can name NOAA observed snowfall (NOHRSC) instead of driver depth. A named airport station is **not** offered: airport stations often don't report snowfall, so it would fail exactly when a bill is disputed. Seasonal can include N pushes with an overage price, counted across the season (finished, non-voided plow visits). Per push can have a season minimum; its shortfall is a true-up drafted only when the owner presses it, held as a review-only installment until approved.
- **Imports (239).** Jobber and Service Autopilot exports are recognized by their headers and mapped automatically, with any field re-pointed by hand. The header lists come from what is publicly known about those exports, not yet a real customer file; the manual mapping covers differences.
- **Trust (231).** A public status page from live checks and the uptime monitor's outage history; a security page and an answer bank that state only what is built (backups, SOC 2 and an incident plan are listed as not done).
- **Share links (236).** A proof packet or the insurance renewal pack can be shared by an expiring link (7, 30 or 90 days) that the office can turn off. The page shows that one document only, logs every open (hashed IP and browser) and is never indexed. Flake sends nothing: the office copies or texts the link. The renewal pack counts the same visits proof packets list (finished, not voided) for storms that started in the dates.

## D23. Big companies (Nov 22, 2026; issues 226, 227, 228)
Flip asked what giant plow companies need. **[J]**
- **Sub companies (226)** are a company with drivers, not a login. Their portal is a private link like a customer's records page (made and copied by the office, turned off by making a new one or archiving the sub). It reads with the server connection and filters by the sub on every query, so it shows only that sub's drivers' visits, photos and pay, with lot names and addresses so they can find the work, and never customer names, contacts, prices or other crews. Tests cover what the portal returns. A login per sub can come later if a pilot asks.
- **A driver in a sub company is paid as a sub**, and the company statement is the sum of its drivers' Sub pay lines (#160), so the two always agree. The sub's "Looks right" or dispute is kept per period, and a later answer replaces an earlier one.
- **Lots given to a sub company go on that sub's own run** at Start storm, driven by its first active driver (the office can swap), unless the route's own driver already works for that sub.
- **The insurance block is a company setting, off by default.** On, Start storm, Move to and swapping drivers refuse a sub whose certificates have all ended or who has none. A certificate filed under any driver of the same sub company covers the company. Off, the dashboard warns as before.
- **Branches (227).** A company without branches sees no branch UI except one line offering to add a second yard. Adding the first branch creates "Main" holding everything that exists, so nothing moves until the owner moves it. A row in no branch is visible to every member; a branch manager's or field lead's new lots, routes and drivers land in their first branch. A storm belongs to the branch its routes share; a storm across branches belongs to none, so every branch's managers see it. Alerts go to owners and dispatchers as before, plus branch managers and field leads for the alert's branch (every manager when it has none).
- **Roles (227).** Branch manager: dispatcher powers inside their branches, enforced by restrictive database policies on lots, routes, crew, salt yards, storms, visits and bills. Billing: reads everything, changes only billing, receivables, exports, customers, proof and insurance. Field lead: the storm board, routes, alerts and help only, and no money anywhere. The app checks these by path on every page and API, so a route added later is closed to these roles until it is listed. SSO came sooner: see D24.
- **Branch totals add up.** Profit per lot and Reports filter by branch; every lot, storm and driver is in at most one branch, and "No branch" covers the rest, so the branches sum to the company.

## D24. Sign in with Microsoft or Google (Nov 22, 2026; issue 242)
Kevin filed it; Sam said build it. **[J]**
- **Supabase does the OAuth.** Authorization Code with PKCE, state and nonce, and the ID token checks happen in Supabase Auth. Client secrets live in the Supabase dashboard, never in Vercel or the repo, and Flake never sees a provider token. No new package.
- **A button shows only when its provider is on** in the Supabase project (read from its public settings, cached 5 minutes), so a site without the apps registered shows exactly what it showed before.
- **One person, one account.** Supabase links a provider sign-in to the existing user with the same verified email, which covers everyone an owner added in Team. Someone whose work account has a different email, or whose Microsoft email isn't verified, connects it under Account while signed in with the email code. If a provider sign-in still makes a second, empty account for an email the office added, onboarding says so and offers to sign out instead of offering a new company.
- **The email code stays** and works for everyone. **A password is optional**, set under Account, for someone with neither Microsoft nor Google who doesn't want to wait for an email. There is no emailed password reset: the email code signs them in, and they set a new one.
- **Not yet:** SAML, and an owner forcing SSO for their whole company. Adding another provider is a dashboard switch plus one entry in `lib/sso.ts` (docs/SSO_SETUP.md).


## D25. First-storm readiness (Nov 30, 2026; issues 244 to 249)
STAR filed these from the Nov 30 production readiness check; Sam handed them over in priority order. **[J]**
- **Office alerts reach the company's own team with sending off (244).** D19's switch still holds everything that goes to anyone else: customers, drivers, quotes, bills, suppliers, and the text to the company phone. The one exception is the `owner_alert` email to a member of that same company with an alert role (owner, dispatcher, branch manager, field lead). Membership is checked when the email goes, not when it was queued, so a person removed in between gets nothing, and a staff-marked email to anyone else is held like any other. The dashboard says so when no owner or dispatcher has phone alerts on, and the setup step reads as needed.
- **`/admin/companies` (245)** is read-only, for `ADMIN_EMAILS` (the same gate as the sending switch, so it stays closed in test runs that set the list). One query with a subselect per count. The detail page shows message kinds and statuses, never bodies, links or anyone's address but the owner's, and job errors with addresses, numbers and links taken out. "No phone alerts" replaces "Can't get alerts" once email is configured, since 244 means the owner's inbox still hears.
- **Mark signed (paper or verbal) (246)** is for owners. It covers every lot waiting on the same quote link, as one online signature does (101). The date agreed can't be in the future or more than about a year back; today means now, an earlier day means noon local. The contract keeps the PDF snapshot, worded "Agreement recorded by the office (paper) on <date> by <member>. Not signed online." The signed page (photo shrunk to JPEG, or PDF, checked by its bytes) is stored with the contracts and goes in the proof packet with its hash. There is no general activity log in Flake, so the contract row itself is the record: who, how, when it was recorded, and the file. Other quotes waiting for the lot and season are withdrawn, and an online signature now does the same (113).
- **The weather drill (247)** runs on the mock fixtures in CI and locally (`pnpm drill:weather`), not on a Vercel preview: it writes test companies and sets the dev weather clock, and a preview writes to whatever database its variables name. The production canary is a read-only query on the demo company, in docs/DEPLOY.md.
- **Driver links shared by hand (248).** With texting off for a driver, their column offers "Text from my phone" (or Copy link when there's no number) and QR. Pressing either stamps the run as shared by hand: not a publish, no message logged. Send routes with every driver unreachable shows that list instead of a confirm that would send nothing; a run with no driver keeps the usual dialog, which says to pick one.
- **Storms nobody worked (249).** 12 h with no visit, no link opened and no driver tap: a card on the dashboard and the board, Close it or Keep it open (24 h). At 48 h Flake closes it with a note, no drafts, nothing to customers, one office alert. Keep it open also holds off the automatic close for that day. A late-lot alert now needs the driver to have the route: opened, shared by hand, or a Flake text that actually went; the board still shows the lot late. Start storm offers to close any running storm with no visits first, ticked. Starting from an alert leaves busy lots out, as before, without the offer.

## D26. The Admin tab: every company, read-only (Nov 30, 2026; issue 250)
Flip asked for a real "all eyes" support view, a tab in the app rather than a URL. It builds on 245. **[J]**
- **Who:** `ADMIN_EMAILS`, the same gate as 245 and the sending switch, not `isPlatformAdmin`. `isPlatformAdmin` lets anyone in on a laptop or in a test run, so a test could never show the tab absent for an owner. With the list set (production, and e2e, where it is the demo owner) only those people see the tab, and every other person gets a 404 on every page. The Admin item is rendered by the server only for them, in the sidebar and as a fifth tab in the phone's bottom bar (next to More, so it's one tap).
- **Pick a company, then a section** (Sam, Nov 30): a Company dropdown at the top of the list and of every company page; picking one keeps the section you were on. On a phone the section is a second dropdown on the same row (with counts), not wrapped tabs, so the header is one line; on a desk the sections are one row of tabs.
- **Sections** on `/admin/companies/<id>` (`?tab=`): Overview (the 245 page), Customers, Lots, Drivers, Routes, Storms, Visits, Bills, Messages, each with its row count, and a "Platform admin view, read only" banner. Each tab loads only its own rows; long lists show the latest few hundred and say so.
- **What shows (Sam, Nov 30: "I want to be able to see everything"):** full addresses, customer and driver phones and emails, contract services and prices, bill lines and review flags, every message with its recipient and text, and visit photos. **Still never in the page:** a link that works as a key (a driver's route link, a quote, records or pay link: each reads "[link]", also inside message text and bill lines), a Stripe id, or a photo's storage path. Photos load through `/api/admin/photos/<id>`, ADMIN_EMAILS only, which redirects to a fresh short-lived URL. No forms, buttons or actions.
- **Search** on `/admin/companies` is by company name, a plain GET form, kept with the QA/demo toggle.
- **Audit:** `admin_view_log` keeps who (admin email), which company, which tab, and when. Server-only (no office access, like `app_setting`), and no row data from the company. Writing it can't break the page: if it fails it is logged and the page still loads.


## D27. STAR's Dec 1 QA of 249 and 250 (issues 251 to 254)
- **One late check (251).** The 5-minute cron and the `storm.late_check` job both call `lateCheckAll()`: idle storms close first, then late lots, no-shows and long shifts. The cron had only ever called the late-lot step, so the 48-hour close, the no-show alerts (234) and the fatigue alerts had never run in production; they start with this deploy. One step failing doesn't stop the others.
- **Throwing away a storm nobody worked drafts nothing (252).** The idle card's Close it and Start storm's "close it first" send `discard`, and then a storm with no visit at all makes no drafts, so no $0 "missing visit" bill per customer. A plain Close on the storm board still drafts: a storm plowed with the phones left home has no visits either, and its not-plowed card is how the office records those lots. Generate drafts on the billing page still works. A route handed out by hand counts as work, so that storm isn't idle. Start storm still offers every untouched running storm, but only ticks the ones 12 hours or older.
- **The admin view log can't hold up a page (253).** On production its insert stalled mid-query behind the pooler, held a pooled connection until the 300 s timeout, and wedged other pages. It now runs in `after()` (the page is already sent), on its own one-connection client, gives up after 3 seconds, and always closes that connection. The cause of the stall itself wasn't reproduced locally (no pooler in the local stack).
- **Admins don't need a company (254).** A person on `ADMIN_EMAILS` with no company gets the admin pages in a small shell (Admin, Set up a company, Sign out), and the setup screen links to Admin. Everyone else with no company still gets setup, and a 404 on admin pages. Looking around never creates a company.

## D28. Background work that can't wedge, can't fail quietly, and doesn't pull for nobody (Dec 1, 2026; issues 255 to 257)
- **Keep polling (Sam asked, Dec 1).** pg_cron calling five routes on a timer stays. Weather and the late check are about time passing and about NOAA data nobody pushes, so there is no event to subscribe to. Urgent jobs (texts) already run right after the request that queued them; the 2-minute sweep is the safety net.
- **Time limits (255).** Office transactions set `statement_timeout` 15 s and twice that for an idle transaction, per transaction, because Supabase's transaction pooler drops connection-level settings (`DB_STATEMENT_TIMEOUT_MS` overrides). The pool closes idle connections after 20 s, replaces each after 30 min, and gives up connecting after 10 s. A migration sets a 60 s statement limit and a 120 s idle-transaction limit on the database for everything else (jobs, driver links, cron, scripts); roles that set their own keep theirs, and a migration that needs longer starts with `set statement_timeout = 0`. The code doesn't depend on the migration.
- **Every scheduled route reports (256).** Each records its last success and failure in `app_setting` (`cron.<route>`). Late means no success for three intervals plus 2 minutes, counted from watching's start for a route never seen. `/api/health` lists route names and states only and stays 200 for them; the uptime workflow files a separate `cron` issue, not `outage`, because outage issues are the public status page's downtime. The admin Companies page shows each route with its error text.
- **Weather only for companies someone is using (257).** Companies named "QA ..." or "Test Co..." get no forecast, alert or model pulls unless they have a running storm or a sign-in in the last 48 hours. Real companies and the demo always do. No migration: the name rule is the one the admin list already used. A 403 or 429 from NOAA leaves that source alone for 3 hours; NOAA outages are warnings and a file not written yet is info, since the NWS grid covers for all of them.
