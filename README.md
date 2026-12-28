# Chargebacks Manager

A tool for the team that handles card disputes at a card issuer: import the day's disputes, file chargebacks, read what the merchant answers, and decide whether to fight or let it go.

![The dispute queue](docs/queue.png)

I'd built a disputes tool for a card processor before, so I knew the domain. For this one I wanted to see how far a coding agent gets with a good spec. I wrote four files (`SPEC.md`, `BUSINESS_RULES.md`, `DESIGN.md`, `AGENTS.md`), sent [Devin](https://devin.ai) one Slack message, and it opened 12 pull requests in 46 minutes. I reviewed them, sent a second message with fixes, and merged all 13. The whole story, including what went wrong, is in the [build log](BUILD_LOG.md).

[Watch the demo](https://www.loom.com/share/cecd79c4ceea45ae9c5394263639de05) · [Architecture](ARCHITECTURE.md) · [Features in detail](docs/features.md)

## The interesting parts

- **Nobody approves their own decision.** Anything of $500 or more needs a second person, and the server enforces it, not the screen.
- **History can't be edited.** Every change and every refused attempt is a row, and database triggers block updates and deletes.
- **Fight or accept.** Enter your odds of winning and it compares what you'd recover with what fighting costs.
- **No full card numbers, anywhere.** A test pushes card numbers through every input and then searches every table, file and export for them.
- **Safe retries.** Messages to the card network go through an outbox, so a timeout never files the same chargeback twice.

![One case, with its timeline and history](docs/case.png)

## Run it

Node 22. It also runs on Node 25, with an npm engine warning. No Docker, no accounts.

```bash
npm run setup   # installs, creates the database and fills it with demo data
npm run dev     # http://localhost:3000
npm test
npm run reset   # start over with fresh demo data
```

Deadlines are set relative to when you ran setup, so reset if you come back days later.

Use the "Act as" switcher at the top to change person: Ana and Ben are analysts, Carla and Eve can approve, Dan can only read.

### Try it

1. As Ana, open **Import** and choose `samples/disputes-today.csv` (setup creates it), then confirm. 12 rows go in and 2 are refused: one has a full card number, one has no amount.
2. Still as Ana, open CB-1042 and type 30 in **P(win)**, then 60. The recommendation flips from accept to fight.
3. As Carla, open CB-1088 in **Disputes** and click **Approve**. It's refused, because she proposed it.
4. As Eve, approve the same case. It goes through. Carla's refused attempt is in **History**.
5. Play the network and rule on it:
   ```bash
   npm run ruling -- CB-1088 WON
   ```
6. As Ana, open CB-1005 and click **File chargeback**. Then play the merchant:
   ```bash
   npm run representment -- CB-1005 "We shipped it, here is the receipt"
   ```

Refresh the case page after a command; it doesn't update by itself.

## Simulated vs real

| Part | Here | In production |
|---|---|---|
| Sign-in | Dev user switcher setting a signed cookie; disabled when `NODE_ENV=production` | A real identity provider behind `getCurrentUser()` |
| Card network | "Network A (simulated)" in `src/server/network.ts`: records each message once per idempotency key and returns a fake reference. Fees: $15 pre-arbitration, $650 arbitration (illustrative) | The network's API |
| Merchant responses and rulings | `npm run representment` / `npm run ruling` | Network webhooks or files |
| Database | SQLite file `prisma/dev.db` | Postgres (schema avoids SQLite-only types) |

All fees, windows and thresholds are illustrative and must be confirmed with compliance before production.
