# Dashboard design

This document describes the visual system of the TypeScript dashboard in `frontend/stock-dashboard/`: color, type, layout, components, charts, wording, and accessibility. It is for people and coding agents who change that interface. The Streamlit app in `dashboard/` is secondary and does not follow this guide.

Each section says what the code does **today** and gives the **rule** for new work. Where they differ, the difference is listed under [Known gaps](#known-gaps). For system structure, see the [architecture](docs/concepts/architecture.md). For what each state means, see [dashboard operational states](docs/operations/dashboard_operations.md).

## Principles

1. **Show risk and trust as two separate answers.** Risk is how likely a drawdown is. Trust is how far to rely on that number. They are computed independently ([ADR 0002](docs/decisions/0002-trust-independent-of-risk.md)), so the screen must not suggest that one causes the other.
1. **`abstain` is a valid result.** It means the system chose not to give a confident warning. It is not a failure, and the user did nothing wrong.
1. **Keep limits in view.** Data date, freshness, uncertainty, and limitations belong next to the result.
1. **Do not push toward a trade.** No buy or sell wording, no rising or falling price colors, no celebration of a low-risk result. Buying or selling is the reader's decision.

## Color

**Today.** The dashboard has a light theme only. Named colors are Tailwind theme tokens in `frontend/stock-dashboard/src/styles.css`.

| Token   | Value     | Meaning                                | On white | On `paper` |
| ------- | --------- | -------------------------------------- | -------- | ---------- |
| `ink`   | `#172026` | Main text, dark buttons                | 16.5:1   | 15.5:1     |
| `paper` | `#f7f8f5` | Page background                        |          |            |
| `line`  | `#d9ded7` | Borders and dividers                   |          |            |
| `risk`  | `#c2410c` | Risk values                            | 5.2:1    | 4.9:1      |
| `watch` | `#b45309` | Watch level, also used for uncertainty | 5.0:1    | 4.7:1      |
| `trust` | `#166534` | Trust values                           | 7.1:1    | 6.7:1      |
| `data`  | `#0369a1` | Links, focus rings, data, information  | 5.9:1    | 5.6:1      |

Secondary text is Tailwind `slate-500`, at 4.8:1 on white. State boxes use a pale fill, a light border, and dark text from one Tailwind color family. Their text has at least 6.8:1 contrast.

### Warning levels

| Level      | Color family | Meaning                                            |
| ---------- | ------------ | -------------------------------------------------- |
| `alert`    | red          | At or above the alert threshold, with enough trust |
| `watch`    | amber        | At or above the watch threshold                    |
| `abstain`  | sky          | No confident decision                              |
| `no_alert` | emerald      | Below the watch threshold                          |

These come from `levelStyles` in `frontend/stock-dashboard/src/App.tsx`.

### Operational states

| Tone    | States                                                        |
| ------- | ------------------------------------------------------------- |
| emerald | fresh, trusted, healthy, available, completed                 |
| amber   | stale, limited, degraded, partial, queued, running            |
| red     | unusable, unavailable, failed, cancelled, and today `abstain` |
| slate   | unknown or anything else                                      |

These come from `operationalTone` in the same file.

**Rules**

- Show `abstain` as a neutral or informational state everywhere: sky, or slate if sky already means something else nearby. Never use red or an error icon for it.
- Keep red for an alert level or for something that failed or cannot be used.
- Do not color a risk number by its trust score, or a trust number by its risk.
- Every colored state has a text label. `risk` and `watch` look almost the same to many people, so color can never be the only difference between them.
- Use a token or one of the four state families. Do not add a new hex value inside a component.
- There is no dark theme. Adding one needs new contrast checks for every state, so treat it as its own project.

## Type

**Today.** The font list starts with Inter, but no font file is bundled, so many users see their system font. Most text is `text-sm` or `text-xs`. Panel titles are `text-lg`, and the main risk number is `text-3xl`. Codes and feature contributions use a monospace font.

**Rules**

- Use the existing Tailwind sizes. Do not go below `text-xs`.
- Show percentages with one decimal place through `formatPercent`, and show missing values as "n/a", not as zero.
- Do not rely on capitals to mark a label. They have no effect in Chinese.

## Layout and components

- The page is at most `max-w-7xl` wide. Most panels sit side by side from the `xl` breakpoint (1280px) and stack below it. The smallest supported width is 320px, and wide tables scroll inside their own panel.
- A panel is white with a `line` border, `rounded-lg`, `shadow-panel`, and `p-5`. It opens with a title, a short line of context, and one icon.
- Buttons, inputs, and level badges use `rounded-md`. Small controls inside a panel use `rounded-sm`.
- The order on the page is summary, operational status, ticker risk beside trust and model, timeline, watchlist beside latest warnings, then reason codes. Keep trust next to risk, in its own panel.
- Loading, empty, and error states each need their own wording. An empty watchlist is not an error.

## Charts

**Today.** Charts use Recharts. The bar chart and the timeline draw raw risk, calibrated risk, trust, and uncertainty on one 0–100% axis. Their colors are hex values typed into `App.tsx` that repeat the tokens.

**Rules**

- Give each measure the same color in every chart, and take it from the tokens.
- Raw and calibrated risk may share an axis. Give trust and uncertainty their own chart or a clear separation, so a high trust bar does not read as high risk.
- Label lines directly or vary their style. Do not depend on hue alone.
- Show the exact numbers in text or a table near the chart, as the dashboard does now.

## Wording and languages

- Every state needs text in both English and 正體中文. The API returns stable codes, and the dashboard translates them ([ADR 0006](docs/decisions/0006-dashboard-localizes-api-codes.md)). A new state needs a Go code, an OpenAPI enum value, and an entry in both dictionaries in `frontend/stock-dashboard/src/lib/i18n.ts`.
- Check both languages at 1280px and at phone width. English labels are often longer.
- Say what happened and what it means. Avoid words that promise accuracy or safety.

## Accessibility

- Text needs at least 4.5:1 contrast. Icons, focus rings, and chart marks need at least 3:1.
- Every control needs a visible focus style. Use the existing `focus:ring-2 focus:ring-data`.
- Every icon-only button needs a translated `aria-label`. Decorative icons use `aria-hidden="true"`.
- The dashboard has almost no motion. Any new animation must respect `prefers-reduced-motion`.

## Known gaps

These are true today. Fix them in their own change.

- **`abstain` is red in one place.** It is sky as a warning level, but `operationalTone` groups it with failed states, so the trust status card turns red.
- **`risk` and `watch` are too close.** Their color difference (CIEDE2000) is 6.9 with typical color vision and about 0.2 under simulated deuteranopia. In the charts they are raw risk and uncertainty, which many users cannot tell apart.
- **One color, two meanings.** Green marks both a `no_alert` level and good trust. Amber marks both the watch level and uncertainty. Feature contributions use the risk and trust colors for "raises risk" and "lowers risk".
- **Fixed colors that ignore the state.** The main risk number is always orange, even at `no_alert`. The trust summary box is always green, even when trust is limited.
- **Repeated hex values.** Chart colors do not follow the tokens if the tokens change.
- **Untranslated reason codes.** The `calibration_drift_*` reason codes have no entry in the reason-code dictionary, so the Chinese page shows the API's English text for them.
- **Language tag.** `<html lang>` stays `en` when the page is in Chinese, which affects screen readers and font choice.
- **Focus.** The ticker search field removes its outline and has no replacement ring.
- **Small or faint text.** The freshness code is 11px. Placeholders are `slate-400`, at 2.6:1.
- **Filter wording.** The "show all" choice in the watchlist filters reads "Unknown".

## Open questions

- Which color should uncertainty have, once it no longer shares one with the watch level?
- Should the main risk number take the color of its warning level, or stay in plain `ink`?
