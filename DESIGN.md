---
name: Streetlight
description: Calm, map-first church outreach administration that carries light to every street.
colors:
  paper: "#f6f1e5"
  paper-bright: "#fffdf7"
  ink: "#101a29"
  muted: "#596675"
  night: "#030914"
  amber: "#e7ad50"
  outreach-orange: "#c96b3b"
  overdue-red: "#ad5547"
  packet-blue: "#2767e9"
  map-marker-blue: "#123464"
  success-green: "#43785c"
  line: "#d8cfbf"
typography:
  display:
    fontFamily: "Georgia, serif"
    fontSize: "clamp(74px, 10vw, 154px)"
    fontWeight: 400
    lineHeight: 0.82
    letterSpacing: "-0.04em"
  title:
    fontFamily: "Trebuchet MS, Arial, sans-serif"
    fontSize: "1.4rem"
    fontWeight: 800
    lineHeight: 1.08
  body:
    fontFamily: "Trebuchet MS, Arial, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "Trebuchet MS, Arial, sans-serif"
    fontSize: "0.74rem"
    fontWeight: 900
    letterSpacing: "0.18em"
rounded:
  control: "8px"
  panel: "12px"
  pill: "999px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "16px"
  lg: "24px"
  xl: "36px"
operational:
  selected: "{colors.packet-blue}"
  focusRing: "{colors.packet-blue}"
  selectedSurface: "#eef4ff"
  quietHover: "#f0eadf"
  warningSurface: "#fff8e8"
  errorSurface: "#fff4f1"
  floatingElevation: "0 14px 30px rgba(48, 45, 40, 0.16)"
  recoveryElevation: "0 12px 30px rgb(16 26 41 / 18%)"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    padding: "0.65rem 0.9rem"
    height: "44px"
  button-secondary:
    backgroundColor: "{colors.paper-bright}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "0.65rem 0.9rem"
    height: "44px"
  input:
    backgroundColor: "{colors.paper-bright}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "0.5rem 0.6rem"
    height: "44px"
  panel:
    backgroundColor: "{colors.paper-bright}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
    padding: "24px"
  map-marker:
    backgroundColor: "{colors.map-marker-blue}"
    outlineColor: "#ffffff"
    outlineWidth: "2.4px"
    pinCanvas: "44px"
    apartmentRadius: "12px"
---

# Design System: Streetlight

## Overview

**Creative North Star: "Carry the Light"**

Streetlight moves from cinematic darkness into warm daylight: a literal expression of the church
bringing light to streets that may otherwise be forgotten. The public experience may be atmospheric
and editorial, while the administrator workspace remains calm, map-first, and operational. Both
surfaces share the same navy, cream, amber, logo, and deliberate restraint.

The interface should feel made for a church office rather than a generic SaaS dashboard. Brand
character comes from the lamp mark, warm paper surfaces, precise typography, and truthful map data.
Operational screens favor scanability and native expectations; decoration never competes with the
map or the administrator's next action.

The public site is in its church-onboarding stage: Home and How it works, with Admin login and
Request access. Why Streetlight and Pricing stay behind the release flag and return 404.

**Key Characteristics:**

- Warm cream paper against deep navy ink.
- Restrained amber light, with map colors reserved for real coverage meaning.
- Editorial Georgia display type paired with sturdy Trebuchet interface type.
- Map-first layouts, compact controls, and clear recovery states.
- Gentle depth and motion that clarify layers without making the tool feel glossy.

## Colors

The palette moves between midnight navy and warm paper, with amber as literal lamplight and the
remaining colors carrying factual map state.

### Primary

- **Lamp Navy:** Primary text, controls, navigation, and the dark atmospheric field.
- **Lamplight Amber:** Rare emphasis, spiritual warmth, small labels on dark surfaces, and the
  presentation timeline. It is not an action color.

### Secondary

- **Packet Blue:** Selection, keyboard focus, active sub-views, and the proposed-packet key on Home.
- **Map Marker Blue:** Map pins, the region boundary, and quiet workspace links.
- **Outreach Orange:** The warm brand orange. Live maps use the coverage values below.
- **Overdue Red:** Destructive actions, field errors, and the waiting-streets key on Home.
- **Success Green:** Success messages and completed status text.

### Neutral

- **Church Paper:** Main page background.
- **Bright Paper:** Fields, sidebars, floating controls, and raised working surfaces.
- **Slate Text:** Supporting copy and secondary labels.
- **Parchment Line:** Borders, separators, and control outlines.
- **Midnight:** The Home night scene, the progress section on How it works, and the church onboarding
  gradient. The workspace uses paper, except the Lamp Navy presentation panel.

### Map values

| Meaning | Color |
| --- | --- |
| 0–89 days, or completed in reconciliation | `#3e8b65` |
| 90–179 days | `#d2a128` |
| 180–364 days | `#d66b2d` |
| 365+ days or never | `#b4473d` |
| Excluded coverage, or discarded in reconciliation | `#77736c` |
| Active packet in reconciliation | `#1769ff` |
| Selection and proposal halo | `#78a9ff` |
| Completed progress; other region streets | `#d79b2b`; `#8f9b94` |
| Included, excluded, and hidden Setup roads | `#596675`, `#aaa7a0`, `#6f8794` |
| Printed packet route | `#ef6c3c` |

The day ranges are the defaults; administrators can change them in Map settings.

**The Factual Color Rule.** On maps, blue, green, amber, orange, red, and gray retain their
established data meanings. Decorative styling must not borrow those colors in ways that confuse
coverage state.

**The Rare Light Rule.** Amber is most effective when scarce. Use it for atmosphere and emphasis,
not every button or heading.

Operational selection and keyboard focus share Packet Blue. Selected rows and detail panels add a
pale blue surface. Public pages use a lighter focus blue (`#5e8eff`), except the request drawer, which
uses Packet Blue. Quiet hover uses a warm neutral surface; warning and error surfaces use pale paper
tints with a non-color cue and explicit language.

## Typography

**Display Font:** Georgia (with serif fallback)

**Body Font:** Trebuchet MS (with Arial and sans-serif fallback)

**Character:** Georgia supplies a warm editorial and quietly ecclesial voice. Trebuchet keeps tools
direct, readable, and familiar without collapsing into generic system-dashboard styling.

### Hierarchy

- **Display** (400, fluid 74–154px, 0.82): The desktop Home statement. The phone version is 55–76px;
  church onboarding and presentation titles use Georgia at 40–88px.
- **Headline** (400): Home section statements run 44–114px at 0.9–0.95. How it works is quieter, at
  about 1.8–3rem and 1.1.
- **Title** (800, 1.4rem, 1.08): Selected-street details. Other panel titles are about 1.35rem, and
  account page titles are 1.75rem.
- **Body** (400, 0.9375rem, 1.55): Account page descriptions, capped at 65ch. Workspace supporting
  copy is mostly 0.8125rem at 1.4–1.5. Selected-street fact values and reconciliation choices are also
  0.8125rem; field labels, fact labels, and legends are 0.75rem.
  Public copy is 15–18px at 1.55–1.7.
- **Label** (900, 0.74rem, 0.18em tracked uppercase): The wordmark. Sidebar section labels are 0.75rem
  at 0.08em; Home eyebrows are 10–11px at 0.13–0.18em.

**The Two-Voice Rule.** Georgia speaks the mission; Trebuchet runs the work. Do not introduce a
third font or use display type for dense controls.

The Map settings title and packet-footer preview are small Georgia moments in the workspace. Map
labels use Noto Sans, and packet PDFs use Helvetica with a Times italic church message.

## Layout

The administrator workspace is a persistent map with one changing tool sidebar.

- **Desktop:** A 64px header sits above the map and a right sidebar of 27vw, at least 390px wide. The
  48px tool switcher, up to 540px wide, is centered on the map and straddles the header's lower edge.
  The sidebar scrolls by itself, with any current action fixed at the bottom. From 1025px to 1400px,
  the legend sits 32px from the map's top edge instead of 15px, so the switcher does not cover it.
- **Tablet (1024px and below):** The header becomes two rows, 119px in all: the 64px brand and account
  row, then the 44px switcher, up to 720px wide. Initial setup has no switcher and keeps the 64px
  header. The map (56dvh, at least 460px) stacks above a full-width panel, and the page scrolls. All
  four tools remain visible.
- **Phone (600px and below):** The map is 54dvh, at least 420px. "Outreach progress" shortens to
  "Progress", the account shrinks to its avatar, and the legend moves to the map's upper left.

Account and founder pages use the same 64px header above one centered column, up to 62rem wide, with a
Back to workspace link. Their grids collapse where the content needs it: 700px for Access requests,
760px for church accounts, and 600px for church access.

Public pages have their own breakpoints. The 76px header becomes a 112px two-row header at 900px, with
page links on the second row. At 760px, Home replaces its scroll-driven scene with a stacked story,
including a proposal map with a Streets waiting and Proposed packet key, and the request drawer fills
the screen. How it works becomes one column at 900px. Its printed packet (step 4) and reconciliation
screen (step 5) each have their own row; at 600px, the step 5 image uses the full column width.
Addresses in public product images use the placeholder `EXAMPLE CITY 00000`.

Use a restrained 6/10/16/24/36px rhythm. Dense operational groups may use the smaller steps;
public storytelling earns larger gaps. Avoid nested dashboards, competing sidebars, and horizontal
scrolling.

**The Map Owns the Room Rule.** Tool chrome explains and edits the map; it never visually
outweighs it.

## Elevation & Depth

Operational surfaces are flat by default and separated with warm borders. Soft ambient shadows
identify floating map controls, menus, and modal recovery states. The landing page uses wider
glows and deeper shadows around the lamp, map, and printed packet to create cinematic depth.

### Shadow Vocabulary

- **Workspace lift** (`0 8px 28px rgb(16 26 41 / 5%)`): Header separation.
- **Floating control** (`0 14px 30px rgba(48, 45, 40, 0.16)`): Desktop tool switcher, account menu,
  and global status messages.
- **Map control** (`0 3px 12px rgb(48 45 40 / 15%)`): Map legends. Layers uses a similar tight shadow.
- **Recovery layer** (`0 12px 30px rgb(16 26 41 / 18%)`): Prompts requiring an explicit choice.
- **Cinematic object** (`0 22px 70px rgba(20, 30, 38, 0.14)`): The Home story map. Other public
  maps, the packet, and the projector use related wide shadows.

**The Flat-by-Default Rule.** A shadow signals a real layer or state. Static cards use borders and
surface color instead.

## Shapes

Workspace controls use gently rounded 8px corners; substantial panels use 12px. Pills are reserved
for compact status, counts, and the coverage distribution bar. Public buttons, drawer fields, and the
onboarding Sign out link are square-cornered beside circular light and map forms. Borders stay thin
and warm.

## Components

### Buttons

- **Shape:** Compact and confident, with 8px workspace corners and a 44px minimum height.
- **Primary:** Lamp Navy with white 0.78rem, 800-weight text.
- **Secondary:** Bright Paper with Lamp Navy text and a Parchment Line border.
- **Danger:** Bright Paper with Overdue Red text and a pale red border. Hover uses the pale error surface
  and dark red text.
- **Hover / Focus:** Primary lightens to `#263650`; secondary takes the quiet warm surface. Both change
  over 160ms. Workspace focus is a 3px Packet Blue outline, inset on sub-view tabs and
  packet cards, and inset at 2px inside disclosures.
- **Disabled:** The label stays visible at 42% opacity.
- **Public:** Square, 44px high, and 13px. Outline and solid versions invert on hover, over 220ms on
  Home and immediately on How it works. The solid action is white on the Home night scene and Lamp
  Navy in daylight.

### Cards / Containers

- **Corner Style:** 12px for account panels, request cards, lists, and selected details; packet cards
  use 7px.
- **Background:** Bright Paper over Church Paper.
- **Shadow Strategy:** Flat at rest; shadow only when floating above the map or blocking progress.
- **Border:** One-pixel Parchment Line. A selected proposal gains a 2px Packet Blue edge; selected road
  details use the pale blue surface.
- **Internal Padding:** Usually 12–16px in the workspace and 24px on account pages.

Founding and sponsored access use a plain bordered band above a Bright Paper Administrators panel.
Standard access is one quiet line under the church name. Founder pages use
expandable request cards and a church table with filter buttons and inline details. Status words keep
their text and add only a color.

### Inputs / Fields

- **Style:** Bright Paper, one-pixel Parchment Line, 8px corners, 44px minimum height.
- **Focus:** The same blue external ring; never rely on color change alone.
- **Select:** A full-width 44px trigger and a 12px-radius menu. The checked item has a check mark, bold
  text, and the pale blue surface.
- **Error / Disabled:** Plain-language message near the field; disabled controls retain labels. A failed
  address check returns focus to the address field.
- **Small controls:** The region-distance number field and slider are 44px high. Checkboxes are 20px
  within a 44px label.
- **Onboarding:** Translucent cream fields, 52px high, with a cream primary button on the night
  gradient.

### Navigation

The Streetlight mark stays left and the account stays right. Coverage, Packets, Outreach progress, and
Setup share one Bright Paper switcher; a Lamp Navy block slides to the active tool over 220ms. It floats
over the map on desktop and sits in the header with a thin Parchment Line edge at 1024px and below.
Packets splits into Generate and Reconcile, and Setup into Region and Printouts, using two 56px tabs
with a 3px Packet Blue underline. Switching views by keyboard moves focus to the selected tab in the
new view. If unsaved changes interrupt the switch, focus moves there only after the administrator leaves.

The account menu is a list of 44px links in normal Tab order: Account, then Access requests and Church
accounts for the founder, then Sign out. A white-on-rust badge (`#a64e27`) counts pending requests. The
menu closes on Escape, an outside press, or when focus leaves.

Public header and footer links have 44px targets. Header links underline on hover, focus, and for the
current page. The Home header changes from white on
night to navy on paper as the scene brightens, but stays dark at 760px and below. How it works uses
a solid paper header.

### Request Access Drawer

A 500px Church Paper drawer enters from the right over 380ms with a midnight backdrop. It opens
immediately on How it works. The heading is Georgia; square 48px fields form two columns, then one at
760px. Errors stay in the form, and success replaces it with a green check and confirmation.

### Workspace Status and Recovery

- **Operation status:** Bordered, 8px corners, with an icon, headline, detail, and optional action. Busy
  uses the warm surface and a spinner, error uses the pale red surface and an exclamation mark, and
  success uses a green check. At 1024px and below, a global status sits above the map and stays in view
  while the page scrolls.
- **Unsaved changes:** A 12px modal over a dark, lightly blurred backdrop offers Stay, Discard changes,
  and Save and continue. Save progress and failures appear inside it, and closing it returns focus to
  the control that opened it.
- **Map settings:** A 16px-corner modal over the whole page, opened from the coverage legend. Focus
  starts in the first range field and stays in the dialog. Close, Cancel, Escape, or a backdrop press
  dismisses it, except during a save, and focus returns to the settings button.
- **Packet warnings:** A warm bordered note leads with a bold headline and the next step. The import
  reasons follow in quieter text.
- **Packet actions:** One filled button marks the next step: generate, finalize, or download the
  finalized batch. Other downloads are secondary.
- **Reconciliation outcome:** Still here, Taken, and Discarded form one joined control. Taken and Still
  here select in navy; Discarded selects in dark red. A sentence states what will happen.
- **Reconciliation review:** Ruled rows count packets Recorded as completed, Remaining active, and
  Permanently discarded, with the addresses listed below. When packets will be discarded, "Discarding
  cannot be undone." sits above the actions and the confirm button states the count.

### Outreach Progress

The administrator view uses calendar-year or past-year selects, ruled metric rows, and a play button
with a date slider. Present full screen hides the header and Layers and adds a Lamp Navy panel with a
Georgia title, large numbers, and an amber timeline. The map is dimmed except around completed streets.
Exit presentation fades after a few seconds and returns on hover or focus. Print uses the same
composition on a Bright Paper panel in landscape.

### Motion

With reduced motion, Home uses its stacked story, switcher and drawer transitions are removed or near
instant, and Exit presentation stays visible.

### Map Controls

Map controls float in Bright Paper with soft depth. The coverage legend stays factual and vertical and
includes the Map settings button; the shorter Setup legend runs in a row on phones. Layers is an
illustrated button at the lower right, 116 by 86px or 104 by 44px on phones, that opens Map and
Satellite previews. Keyboard opening moves focus to the current choice; choosing or pressing Escape
returns it to Layers. The Region view adds Select roads at the lower left when a mouse or trackpad is
available. On touch-only devices, administrators tap a road or search by street name instead. At phone
width, these controls sit above the map credits.

### Map Styles

The standard map is white and pale, with blue-gray roads, light green parks, and gray building shapes
at close zoom. Coverage streets are rounded, slightly translucent lines drawn below street labels. The
region boundary is a thin dashed line. Selected streets and packet proposals keep their coverage color
and gain a wide light-blue halo. Satellite keeps the same overlays.

### Map Markers

Church and packet-start pins share Map Marker Blue, a white outline, a fixed 44-pixel canvas, one
silhouette, and no shadow, and are anchored by the tip. The church uses a clear, vertically
proportioned white cross; a packet start uses a plain white dot. A start pin appears only for the
selected packet.

Apartments are deferred. Setup shows one quiet `Apartments: Coming later` row, and live maps show no
apartment markers. The retained design uses a 12-pixel radius and a 2-pixel white outline, with warm
gray for ungrouped evidence and Map Marker Blue for confirmed sites. A selected marker grows to 15
pixels and turns Packet Blue, and its footprints and boundary receive a restrained gold highlight. An
inner `A` or count distinguishes meaning. Apartment sheets finalized before the deferral can still
appear in reconciliation with a small `A` marker.

## Do's and Don'ts

### Do:

- **Do** keep the map visible while administrators move through Coverage, Packets, Outreach progress,
  and Setup.
- **Do** use church-specific language such as tracts and outreach.
- **Do** keep all interactive targets at least 44px and preserve visible keyboard focus.
- **Do** make failures recoverable and keep the last valid territory or batch visible.
- **Do** use the landing-page lamp, paper, navy, and amber details to make operational screens feel
  related without importing its cinematic density.

### Don't:

- **Don't** add generic SaaS gradients, glass cards, oversized metric dashboards, or decorative
  charts.
- **Don't** use map-state colors as decoration.
- **Don't** hide the normal workflow behind a wizard, hamburger menu, or AI-style recommendation.
- **Don't** fill empty space with explanatory copy the administrator does not need.
- **Don't** add religious ornament merely for atmosphere; the lamp, language, and purpose carry the
  church identity.
