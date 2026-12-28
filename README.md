# Narrative World State Tracker
### A SillyTavern Extension

> **Status: Beta / Active Development** — Core systems are implemented and under beta testing. Back up important chat data before testing new builds.

---


## What Is This?

Narrative World State Tracker (NWST) is a SillyTavern extension that maintains a **living world state** for ongoing roleplays. Instead of manually tracking what day it is, what the weather looks like, what events are coming up, or what political tensions are simmering in the background, NWST handles all of it automatically — and injects the relevant context into your main prompt so your AI always knows what world it's writing in.

It runs quietly in the background on a configurable message cadence, updating as your story evolves. Everything it generates is editable. Nothing is permanent until you say so.

---

## Features

### 🗓 Day & Date Tracking
- Tracks the current in-game date with a rich display using three general calendar modes: **Gregorian**, **Lunisolar**, and **Custom**.
- **Gregorian** uses the normal real-world month/week structure and automatic Gregorian leap years. **Custom** unlocks editable month names, month lengths, weekday names, and optional era labels. **Lunisolar** keeps 12 configurable base month names while NWST supplies year-specific 29/30-day month layouts and inserts intercalary months when needed. Special Days remain attached to their base month rather than shifting when an intercalary month appears.
- Optional **Nager.Date real-world holidays** for Gregorian-compatible chats — including custom calendars that only rename months/weekdays while keeping the standard 12-month day structure; choose a country, optional subdivision, and holiday types; nationwide/regional holidays stay separate from Special Days and Events, are cached locally once per country/year, can appear beneath the Home date, and can enter prompt context beginning 7 days before their scheduled date by default (the window is adjustable). Failed fetches do not block NWST and retry on the next story-day advance until a cache is obtained.
- Prev/Next Day navigation with full state snapshots — going back to a previous day restores exactly what was there, no data loss
- **Time Skip** — enter a natural language description ("Three weeks later, end of harvest season") and the extension performs a full narrative overhaul across all components automatically
- Manual date editing for typo corrections — does not trigger API calls
- **Separate calendar position and story duration** — the annual `dayCount` now wraps with the configured calendar while `elapsedStoryDays` tracks how much canonical story time has actually passed. Event aging, compaction, cooldowns, and other duration logic no longer break at New Year.
- **Starting Date catch-up** — adding a Starting Date to an existing chat can parse the current configured-calendar date, calculate the elapsed distance, and rebase duration markers without resetting your world state.
- **Immediate Starting Date initialization** — on a fresh or cleared chat, saving the Starting Date immediately establishes the annual calendar position and configured season. A default placeholder day count no longer makes NWST incorrectly treat an uninitialized chat as already tracking time.
- **Era-line cleanup** — the secondary date line is limited to era/calendar context. Accidental city, country, region, or general setting labels are removed before storage so they cannot become stale when the story changes location.
- Custom month names, configured weekday cycles, leap years, year rollover, and cross-year Special Day ranges are handled by the calendar engine rather than assuming a fixed 365-day/7-day calendar.

### 🌤 Weather & Moon Phases
- 7-day forecast with weather icons, descriptions, hi/lo temperatures in both °F and °C, and precipitation chance
- 7-day moon phase strip alongside the forecast
- **Per-chat moon configuration** — each roleplay can keep its own moon count, moon names, cycle lengths, and phenomenon settings instead of sharing one global lunar setup.
- **Expanded moon phenomena** — calendar-detected Blue Moons, solar/lunar eclipse subtypes, Earthshine, Moonbows, lunar halos/coronas, Moondogs, Moon Pillars, occultations, and other rare orbital/atmospheric effects.
- **Manual phenomenon overrides** — assign a phenomenon or custom anomaly to a specific calendar date/range without altering the underlying mathematical moon cycle.
- Regenerate the forecast at any time without rerolling severe weather
- **Saved Setting Context profiles (per chat).** Keep multiple foundational world/arc contexts and switch them manually. A profile switch never rewrites stored state automatically: NWST offers an optional, granular refresh for the Current Day environment/7-day forecast, World Conditions, and active LLM-generated world events. Notebook, Secrets, Communities, NPC events, detected/story-grounded events, Special Days, calendar/date state, and resolved event history are preserved. The same refresh dialog can be opened later from **Refresh Setting State…**, which is useful when the Weather Profile also needs to be switched first. Legacy single-context chats migrate transparently into a Default Setting profile.
- **Saved Weather Profiles (per chat).** Climate, terrain, local characteristics, frequency, overrides, active severe-weather state, and recent history are stored per region/profile and selected manually. Setting Context and Weather Profile remain intentionally independent; changing Setting Context only reminds you to review the Weather Profile.
- **Context/Profile snapshot history.** Manual Setting Context and Weather Profile changes get their own labeled undo snapshots in Debug, completely separate from Previous Day/day-boundary rewind history. Profile switches save lightweight pre-change profile state; an approved Setting Context regeneration saves a richer pre-refresh snapshot containing only the environment/forecast, World Conditions, and/or generated-event state selected for regeneration. Restore, delete, and clear controls are available without affecting chronological story snapshots.
- **Severe Weather Version 2.** On legitimate story-day advancement, deterministic RNG first decides whether a severe system forms, then weights eligible systems by current season + active profile climate/terrain/characteristics + **Regional Hazards**. The atmospheric pool includes Severe Thunderstorms, Torrential Rain, Prolonged Heavy Rain, Windstorms, Tropical Cyclones/Typhoons, Heavy Snow, Blizzards, Snow Squalls, Ice Storms/Freezing Rain, Cold Waves, Heat Waves, Dust/Sandstorms, and Dense/Hazardous Fog. Incompatible systems are strongly suppressed or impossible, while transitional-season events remain possible where appropriate.
- **Regional Hazards** now cover atmospheric, geological, and environmental hazards. Local assessments determine eligible risks and can be edited manually or updated for the active Weather Profile. Geological and environmental formation have independent controls, and eligible incidents can produce secondary hazards through parent/child cascades. Forecasts describe supported weather signals rather than predicting future earthquakes.
- **Upgrading an existing Weather Profile:** use **"Backfill Regional Hazards"** at the bottom of the Debug button list to reconcile missing or outdated assessments while retaining valid assessments and manual locks. A one-time notification explains the update.
- Severe systems store **severity, start timing, active duration, recovery/aftermath, and derived hazards**. Major systems can be scheduled several days ahead so the forecast LLM foreshadows their arrival; short events can begin morning/afternoon/evening/overnight. The forecast LLM receives the result as a hard constraint — it describes the weather but does not choose or reroll it.
- **Profile-specific Weather Overrides** can deliberately force an event and bypass season/climate restrictions, including custom supernatural weather. Recent severe weather applies a short cooldown so the RNG does not repeatedly chain disasters without reason.
- Climate-aware generation — Setting Context plus the active Weather Profile ground ordinary weather so the forecast stays appropriate to real, historical, fantasy, or abstract worlds.

### 📋 Event Horizon
Five visible event tiers — **Immediate**, **This Week**, **This Month**, **Narratively Timed**, and **Persistent**. Narratively Timed retains the internal `undetermined` value for backward compatibility and is reserved for events whose timing should remain story-driven. **Persistent** is a separate capped pool (up to three active events) for durable pressures/states that must not age into Missed merely because time advances. Persistent events require an explicit narrative resolution condition and scanner-detected resolutions are evidence-gated for review. Dated events beyond the current calendar month are held in an internal **Future Scheduled** queue and automatically surface when they enter a visible horizon.

Events come from two sources:
- **Detected** — the extension reads your chat and picks up explicit plans, arrangements, and scheduled happenings mentioned in text
- **Generated** — the planning LLM extrapolates plausible events from your world context, setting details, and current conditions

Events are further divided into:
- **NPC Events** — character-driven, orbit the player (meetings, hangouts, plans made between characters, birthdays)
- **World Events** — setting-driven, exist independently of player involvement (seasonal observances, political movements, cultural happenings, environmental cycles)

Scanner-detected and generated event proposals require your approval before being committed. Narratively Timed events are not produced by fixed-horizon regeneration, and Persistent generation is intentionally sparse. Pending proposals can also be approved or dismissed in bulk from Home.

Each event has a status: **Pending**, **In Progress**, **Resolved**, or **Missed**. Resolved and missed events are automatically excluded from prompt injection.

- Dated event placement is resolved structurally from the configured calendar, while tier age and compaction use elapsed story duration.
- Event validity review now distinguishes **Keep Event**, **Mark Resolved**, and **Mark Missed** instead of treating every expired premise as the same outcome.
- Time skips can re-tier surviving events, and existing events that are not explicitly changed by the LLM are preserved rather than silently auto-resolved.
- Concluded events promoted into Secrets are cleaned out of the active horizon after their history is preserved.

### 🌍 World State Conditions
Four condition tracks — **Political**, **Social**, **Spiritual/Supernatural**, and **Environmental** — each individually toggleable. Toggle a condition off and the extension stops tracking it, stops spending tokens on it, and stops injecting it. Useful for slice-of-life settings where political tracking would only poison the tone.

The Spiritual/Supernatural condition also controls whether a **Spiritual Climate** field appears in the current day block.

- Cadence updates now require **world-scale evidence** for grounded changes, with category-specific validation that rejects scene-level contamination, unsupported scale inflation, and ordinary character interactions masquerading as global state.
- Manual condition regeneration uses a restrained **ambient world** pass designed to rebuild durable background context without mining the active plot; invalid responses preserve the existing condition.

### 📓 Notebook
NWST's internal working surface. Never injected into your main prompt. Four collapsible sections. Manual edits have an explicit **Save edits** control and also autosave when you click away from an edited field:

**Core**
- Unresolved details
- Promises / threats / deadlines
- Offscreen pressure
- Do not forget

**Mystery & Continuity**
- Established facts — do not contradict
- Planted details — not yet resolved
- Character whereabouts (offscreen)
- Inconsistencies flagged
- Current tone / atmosphere

**Hidden Intentions** — compact, evidence-grounded private NPC agency organized as Objectives, Active Plans, Commitments, Ongoing Priorities, Contingencies, and Emerging Interests:
- Tracks strategy, nearest intended action, triggers, constraints, confidence, commitment, evidence ranges, related events/communities, lifecycle state, and progress state.
- Uses a five-record **current working set per actor**, not a lifetime quota. Stronger later generated intentions may park weaker eligible generated records; manual, locked, and pending-review records are protected.
- **Generate** creates missing grounded records from recent visible narrative. **Reconcile** only maintains existing records and can run on dirty cadence, day advancement, Time Skip, or manually.
- The Notebook now shows Hidden Intentions cadence/lifecycle status at a glance: the last successful reconciliation, the next automatic reconciliation threshold, pending dirty actor/world signals, and whether automatic reconciliation is currently waiting or eligible.
- **Debug Backfill** migrates older chats chronologically with resumable checkpoints and pause support; local Audit & Repair has an undo backup and does not make LLM calls.
- Hidden Intentions are never direct RP-prompt evidence and never count as proof that an NPC actually performed an action.

**Secrets & Hidden Knowledge** — structured entries with:
- Secret text
- Who Knows (green) / Who Does NOT Know (red)
- Evidence already shown
- Pressure / risk
- Reveal conditions
- Type: Character secret / User-PC secret / World secret / Dramatic irony / Unconfirmed suspicion

The **who knows / who does not know** split is the most critical feature of the secrets system. The Narrative Consistency profile actively monitors to ensure characters never act on knowledge they shouldn't have.

- Cadence scans can retire stale or superseded Notebook state when a deadline resolves, a planted detail pays off, a pressure is replaced, or an inconsistency is fixed, while preserving durable historical facts.
- Secret knowledge lists now receive alias-aware integrity repair so short/full-name variants and reversed name order do not leave the same character duplicated across knowledge states.

### 🤝 Community Summaries
The extension detects recurring character clusters and generates community summaries — macro-level context about factions, social circles, and group dynamics. These inform event generation and world state updates but are never injected into the main prompt.

Community maintenance now emphasizes durable collective structure, hierarchy, loyalties, fractures, and shared pressures instead of scene recap. Membership updates preserve absent members unless the story actually establishes a change, and alias-aware merging reduces duplicate communities/characters.

### 🗣 Rumor Mill
An optional, per-chat system for circulating information, speculation, and misinformation in the world. Rumors can exist independently of a named community; they may be setting-wide, associated with a demographic or social cohort, linked to communities, or standalone.

- Generates rumors from eligible stored Setting Context, world conditions, community summaries, Notebook information, observed events, and approved observable Ambient Risk Tracker evidence — not directly from raw chat history.
- **Heat** measures how widely or actively a rumor circulates; **Credibility** measures how believable it is. They are independent of each other and of the rumor's truth status (unknown, partial, accurate, false, or debunked).
- Rumors can spread, change, cool down, become dormant, or be archived. Generate manually, seed through Batch Scan, or allow automatic maintenance after story-day advancement and Time Skip.
- Separate controls let eligible rumors influence **Events** and **Hidden Intentions** without requiring direct prompt injection. Direct injection is off by default and, when enabled, is limited to eligible setting-wide background talk. Rumors are never treated as established facts or proof a character knows something.
- Secrets are protected by default: explicit, setting-specific permission is required before an approved sanitized hint can be used. **Generate Interpretation** can draft a hint using its own selected connection (never the Planner); review and approve the draft before it becomes eligible.
- Manage, filter, edit, suppress, or archive rumors from the World State tab. Rumor records belong to their Setting Context profile.

### 🎲 Ambient Risk Tracker (ART)
An optional, per-chat system that simulates incidental adverse events and background pressures independently of the active narrative. ART evaluates risk on story-day advancement using deterministic RNG and the configured risk profile, rather than asking an LLM to decide what happens in the current scene.

- Built-in Modern / Slice of Life, Fantasy, Urban Fantasy, and Science Fiction presets; create setting-specific AI-generated risk profiles or customize categories and event variants.
- Configure overall occurrence chance, category weights, eligible scopes, severity, exclusions, and temporary risk fluctuations. Incidents may involve unnamed background individuals, named NPCs, player proximity, or organizations when eligible.
- Character Library risk permissions and individual susceptibility affect eligibility; irreversible outcomes for named characters require approval. Background casualties are separately configurable.
- Persistent threat templates can establish longer-lived background pressures after qualifying incidents, with self-limiting or resolution-dependent lifecycles.
- Optional LLM narration can frame incidents using a dedicated connection override or the Planning profile. It does not decide the RNG result. Narrator-only prompt context distinguishes opportunities from confirmed outcomes and never assumes character awareness or forces relocation, success, or harm.
- Observable incidents can supply sanitized evidence to Rumor Mill. Automatic observability assessments are editable through persistent manual overrides.
- View active incidents, pending decisions, persistent threats, and history in the World State tab. ART is off by default; disabling it retains saved records and protections.

### 🔍 Narrative Consistency Monitoring
A dedicated lightweight LLM profile monitors secrets on the same cadence as the message scanner. It checks whether any character acted on knowledge they shouldn't have, whether reveal conditions have been met, and whether anything feels inconsistent with established facts. Flags are written to a **Consistency Flags** field in the notebook for your review — the LLM flags, you decide.

A separate **Secrets Sidecar** profile performs lightweight scene-presence and pressure analysis so secret relevance can distinguish characters who are actually present from characters merely mentioned in narration, documents, memories, or offscreen discussion.

Secrets are injected **selectively**: only when a character from the "Who Knows" list is detected as present in the current scene. Secrets whose characters aren't in the scene stay silent. Short/full-name variants are reconciled when knowledge changes are applied.

### 🔄 Cadence Scanner
- Cadence scanning is split into a **detailed continuity pass** (Notebook, Secrets, detected future plans, active Event status) and a **World/Community pass** for macro-scale persistent state. Both responses are validated before either pass is applied, preventing half-applied scan windows.
- Scan windows are bounded and backlog-aware so older unscanned messages are processed in order instead of being skipped when a backlog develops.
- A Home-tab health indicator reports warmup progress, active scanning, backlog, the last successful scan, failures, and when the next cadence pass is due.
- Long-running forecast, day-advancement, and time-skip responses are discarded if the active chat changes before completion, preventing stale results from being written into another chat.
- Explicit completion-token budgets are used across NWST's structured LLM calls to reduce reasoning-heavy models exhausting their response allowance before returning valid JSON.

### ⚡ Batch Scan
Install mid-campaign? Run the batch scan. The extension reads your full chat history and generates an initial world state across the main world-state components — current day, forecast, events, world conditions, notebook fields, and community groupings — then seeds grounded Hidden Intentions for prioritized NPCs. Non-compounding: it does not intentionally overwrite data you already entered.

---

## How It Works

NWST supports **five core LLM connection roles**, each suited to a different kind of task:

| Profile | Job | Recommended Tier |
|---|---|---|
| **Planning LLM** | Continuity scanning, world/community maintenance, event generation, time skips, notebook, batch scan | Frontier/capable model |
| **Day Advancement LLM** | Date, forecast, moon phase generation | Lighter model |
| **Narrative Consistency LLM** | Secrets knowledge reconciliation, reveal tracking, and consistency checks | Capable mid-size or local model |
| **Secrets Sidecar LLM** | Lightweight scene presence and pressure analysis used for secret relevance scoring | Small, fast local or hosted model |
| **Hidden Intentions LLM** | Grounded NPC-agency generation plus separate lifecycle reconciliation | EQ-capable model; may inherit the Planning profile |

Optional task-specific connections are also available for ART narration (Planning inheritance supported) and Rumor Mill secret interpretation (explicit connection; never routed through Planning).

All profiles use **connection profiles you have already set up in SillyTavern**. No separate API keys required.

---

## Prompt Injection

The following is injected into your main prompt on every message:
- Current day block (date, season, weather, flora/fauna, spiritual climate if enabled)
- 7-day forecast and moon phases
- Active upcoming events (pending and in-progress only)
- Active world conditions (enabled conditions only)
- Active secret blocks (selectively, when relevant characters are present)

When enabled and eligible, Rumor Mill can inject a small selection of unverified setting-wide rumors, while ART can deliver narrator-only incident opportunities and active risk context. Each has its own controls and eligibility rules.

**Output Density is temporarily disabled and fixed to Combined** while its revamp is underway.

The following is **never** injected directly:
- Ordinary Notebook fields
- Hidden Intentions
- Community summaries
- Archived/inactive secrets

Secrets can still be selectively injected when their own relevance rules trigger. Injection placement is configurable as **Before Main Prompt / Story String**, **After Main Prompt / Story String**, or **Inject at Depth** (0–999) with System / User / Assistant role selection. NWST maintains one named runtime entry rather than mutating prompt presets.

---


## Starting Date, Calendar Cycles & Elapsed Story Days

NWST keeps **calendar position** and **story duration** as separate concepts. Saving a Starting Date never resets your current world state, events, notebook, secrets, or calendar.

- **`dayCount` is cyclical.** It is the 1-based position inside the current configured calendar year and wraps back to 1 at New Year. Its maximum comes from that year's configured month lengths, so custom calendars can be shorter or longer than 365 days. Seasons and recurring Special Days use this annual position.
- **`elapsedStoryDays` is duration only.** The Starting Date is elapsed day 0. It increases as canonical story days pass and is used for event tier age, resolution age, compaction, and review cooldowns. It does not drive seasons, Special Days, or weekday progression.
- **Weekdays use the configured weekday cycle.** Weekday progression continues through New Year independently of the cyclical annual day count.
- **One-time Starting Date entry.** Enter the story's actual first canonical date. Standard Gregorian forms and configured custom month names are supported. Confirmation shows how the date was interpreted before the field locks.
- **Late setup catches up immediately.** If NWST already has a Current Day when you enter the Starting Date, it parses the current LLM-written date using that chat's Calendar Config, calculates the configured-calendar distance from Starting Date to Current Day, and rebases duration markers by the same offset.
- **Custom LLM-written dates are supported.** Current-date parsing matches configured month names longest-first, including punctuation/commas, and can read an absolute year from the secondary date line. Formats such as `Sixthday, Frostwane 19` + `Regnal Year 6 • 2024` or `Frostwane, the Eleventh Month · Seventh Day` + `Imperial Era · 1125 CE` are supported.
- **Day advances are calendar-built.** The canonical date advances through configured month lengths and year rollover directly; `elapsedStoryDays` increments separately and the annual `dayCount` is recalculated from the resulting date.
- **International format** reads ambiguous numeric dates day-first when enabled. **Leap years** apply to Gregorian-compatible 12-month calendars when enabled, including renamed Earth-calendar month sets. In **Lunisolar** mode, Gregorian leap-day handling is replaced by dynamic 29/30-day months and intercalary-month insertion for each calendar year. In **Custom** mode, configured fixed month lengths are authoritative.
- **Eras.** Custom calendars use the **Era name** field (write `{year}` for the computed year). Real-world era labels may remain LLM-written or player-pinned while the absolute year is used for calendar arithmetic.

## Data Storage

All narrative data is stored **per chat**. Your high fantasy roleplay has its own world state, events, notebook, Setting Context profile library, and Weather Profile library. Your modern city roleplay has its own. Opening a different chat loads that chat's data entirely. There is no crossover.

Narrative-state snapshots are saved at day advancement boundaries. Previous Day restores the saved world state, events, notebook, active Setting Context selection, and severe-weather simulation state for that boundary. Batch-scan and pre-time-skip landmark snapshots are protected from retention pruning, so the stored total can exceed the configured snapshot target when necessary.

**Clear All** preserves user-authored Setting Context profiles, Weather Profiles, Season Configuration, and Calendar Configuration while removing generated state. It now resets scanner warmup/cadence, clears phantom empty-state markers left by older builds, and refreshes every tab immediately so a cleared chat behaves like a genuinely fresh one.

---

## UI Overview

Five tabs:

- **Home** — current day journal view, day navigation, time skip, 7-day forecast, moon phases, upcoming events digest
- **Events** — full event horizon management across all four tiers
- **World State** — condition tracks with visibility toggles, community summaries, Rumor Mill, Ambient Risk Tracker
- **Notebook** — accordion sections for core notes, mystery & continuity, Hidden Intentions, and secrets
- **Settings** — connection profiles, scan frequency, setting context, injection placement, planner prompt, batch scan, import/export

All editable fields support a **⛶ popout editor** for comfortable editing in a larger modal — especially useful on mobile.

---

## Requirements

- [SillyTavern](https://github.com/SillyTavern/SillyTavern) (1.18.0 or higher)
- At least one configured API connection in SillyTavern
- A second connection profile recommended for Day Advancement (lighter model)
- A third connection profile recommended for Narrative Consistency (mid-size or local model)
- A fourth lightweight connection profile recommended for the Secrets Sidecar
- A fifth EQ-capable profile is optional for Hidden Intentions; it can inherit Planning by default

---

## Installation

> Installation instructions will be added when the extension reaches a stable release.

---

## Compatibility

Built to use SillyTavern's native structures throughout — prompt injection API, connection profile system, extension panel, chat storage, and message visibility. Does not require any other extensions to function. Optional compatibility with Kaldigo-style day trackers is planned for a future update.

---

## Roadmap

- [ ] Multi-Cultural Support
- [ ] UI Clean Up
- [ ] UI Translation Settings (at some point in Beta)
- [x] Severe Weather V2 Update
- [ ] Output Density/Token Budgeter Revamp
- [ ] Diagnostics Logging

---

## Credits

Designed and directed by [ExtensionMuncher](https://github.com/ExtensionMuncher). Built with [Zoo Code](https://github.com/Zoo-Code-Org/Zoo-Code/) in VS Code.

---

> *This extension was designed for complex, long-running narrative roleplays where world continuity matters. If your story has multiple characters, mysteries, factions, seasonal rhythms, and characters with secrets — this was built for you.*
