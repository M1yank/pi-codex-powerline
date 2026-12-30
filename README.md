# Pi Codex Powerline

A Pi package that shows Codex quota and the full current session ID in the [Powerline Footer](https://github.com/nicobailon/pi-powerline-footer). It publishes two Pi statuses rather than taking over the footer.

```text
Codex · 5h 59% ↻43m │ Week 93% ↻6d
Session · 01234567-89ab-4cde-8f01-23456789abcd
```

## Install

Use Pi 1.12 or newer with Node.js 24. If you already have `pi-chatgpt-limit` installed, remove or disable its Pi package entry first so there is only one `/chatgpt-limit` command and one usage fetcher.

```sh
pi install npm:pi-powerline-footer
git clone https://github.com/M1yank/pi-codex-powerline.git
cd pi-codex-powerline
pi install "$PWD"
```

Merge these entries into `powerline.customItems` in `~/.pi/agent/settings.json` (keep any existing items), then run `/reload`:

```json
{
  "powerline": {
    "customItems": [
      { "id": "chatgpt-limit", "position": "right", "prefix": "Codex", "selfColorize": true },
      { "id": "session-id", "position": "secondary", "prefix": "Session" }
    ],
    "secondaryOverflow": "wrap"
  }
}
```

## Usage

Use an OAuth-authenticated `openai-codex` model. Run `/chatgpt-limit` to select the display mode and time windows. Choose **Both 5-hour and weekly** and **Remaining percent with reset** for the view above. The session ID updates on new, resumed, and forked sessions and is independent of the chosen model.

- Countdown updates are local. The meter fetches on session start, model change, turn completion, and when you open usage details—not on every countdown tick.
- `fast +Npp` means usage is at least five percentage points above the share of the weekly window that has elapsed. It's a pacing estimate, not a quota rule.
- `stale` marks a last-known snapshot after a same-account refresh failure or when a reported reset time has passed.
- **Show current usage details** lists local reset times, estimated starts, weekly pace, and reported extras such as credit balance, reset credits, and model availability when provided. The API reports reset timestamps and duration, so an estimated start is reset minus duration, not your first-use time.

The extension uses Pi's existing Codex OAuth credentials for a read-only request to ChatGPT's usage endpoint. It does not spend credits or trigger a quota reset. Usage snapshots are kept in memory. Display preferences are stored separately in `~/.pi/agent/chatgpt-limit.json`.

## Development

```sh
npm test
```

The Codex meter is adapted from [patlux/pi-chatgpt-limit](https://github.com/patlux/pi-chatgpt-limit) v0.3.1. See [LICENSE](LICENSE) for its MIT license and copyright notice.
