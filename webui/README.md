# Web UI

A local web page for the eleven tools. It runs the same scripts you would run
by hand and draws what they write to `trader/`: the scan as a sortable table,
the exit plan as a price ladder, the Time Machine as a fan chart and a
histogram, the order as a ticket with its risk verdict.

Standard-library Python and plain JavaScript. Nothing to install, no build
step, no outside requests from the page.

```bash
python3 webui/server.py                       # opens http://127.0.0.1:8765
python3 webui/server.py --workdir ~/trading   # keep trader/ somewhere else
python3 webui/server.py --port 9000 --no-browser
```

Your files land in `~/day-trader/trader/` unless you pass `--workdir` (or set
`TRADER_WORKDIR`). Open Claude Code in that same folder and the skills read
and write the same files, so you can mix the page and the chat freely.

## Live and Demo

**Live data** reads Yahoo, Nasdaq Trader, SEC EDGAR and the House Clerk now,
like the scripts do. The scanner and the entry timer need market hours.

**Demo** replays the README's trade (TSLA, Monday October 19 2026) from the
test fixtures: same numbers as the README, no network. It keeps its own folder
(`<workdir>/.demo/trader/`), so it never touches your files. Open the
Overview and press "Run the chain".

## What it will not do

**It never places an order.** The broker tab only renders the tickets
(`ticket.py show`). There is no route that can approve, place, fill or flatten
anything. Placing a READY ticket still goes through `/trader-broker` in
Claude, your typed yes for that one order, and Claude's own Allow once / Deny
card.

## Safety notes

- It listens on 127.0.0.1 only and refuses any other Host header, so a web
  page elsewhere cannot reach it through DNS rebinding.
- Every write request needs an `X-Trader-UI` header and a same-origin
  `Origin`; a cross-site form or fetch cannot send that.
- It runs only the commands in its `ACTIONS` table, with no shell, and checks
  every argument (tickers, prices, HH:MM times, stop and target rules) before
  it builds the command line.
- The page writes text from the tools with `textContent`, never as HTML, under
  a strict Content-Security-Policy.

## Tabs

| tab | runs | shows |
| --- | --- | --- |
| Overview | entry, exit, Time Machine, budget, risk, ticket in one go | where each step stands |
| Scanner | `scan.py orb`, `daily`, `universe` | `watchlist.json`, sortable; "Use" picks a ticker |
| News | `news.py --json` | today's move, headlines and filings |
| Entry timer | `entry.py check --write`, `watch` (Stop button) | `entry.json` |
| Exit plan | `exit.py plan --write` | `plan.json` and a price ladder |
| Time Machine | `timemachine.py run --write` | odds, fan chart, histogram, the history |
| Budget | `size.py --write` | `orders.json` |
| Risk check | `check.py` | `state/risk.json`, PASS or BLOCK with the reasons |
| Broker ticket | `ticket.py show --json` | the ticket in plain words, READY or not |
| Alerts | `alerts.py add`, `check --json` | the rules; auto-check every minute with a sound |
| Earnings analyst | `facts.py --json` | quarters, growth, margins |
| Pelosi tracker | `ptr.py index --json` | filings with links to the PDFs |
| Settings | | edits `trader/config.json` (your limits; paper on by default) |

Tests: `python3 -m unittest discover -s tests -p test_webui.py`.

Not financial advice.
