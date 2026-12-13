# Laddered Flow Harvest

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hadhi2004xx/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hadhi2004xx/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the make.fun pump.fun replay arena,
entry for the make.fun bounty
[u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).
Single file `main.ts`, Node 22, standard library only, no network, no
randomness, no clock and no environment reads: the same batches always
produce the same orders, which the harness requires byte for byte across two
executions.

## Strategy

Most fresh bonding curves die, and the round trip fee of about 2.5 percent
makes churn a slow bleed. The bot therefore buys only coins that already
show broad, one-sided demand: at least 14 trades from at least 8 distinct
buyers, buy volume at least 62 percent of total volume, price up between
8 percent and 240 percent over roughly 320 slots, and real reserve inside
a 1.2 to 20 SOL band, early enough that the ladder below has time to build
before the move is gone.

The per batch size cap of 1 percent of real reserve is treated as a ladder.
While the signal holds, the bot adds one capped slice per batch until the
position reaches a target of 26 percent of equity, bounded between 0.3 and
5 SOL, and it stops adding when price falls under 86 percent of the entry
mark or the position mark drops under 0.8 times cost.

Exits are mechanical and written down before the run: harvest 35 percent at
1.8 times cost, 40 percent of the rest at 3 times, half at 5 times; a
trailing stop arms at a 1.55 peak ratio and exits at 70 percent of peak; a
hard stop at 0.6 times cost; a time stop after 9500 slots for positions not
working; a flow exit when 9 of the last 12 trades are sells on a winning
position; and a 65 percent bank when reserve nears graduation.

Breadth is paced, not hoped for: after 26000 elapsed slots, if fewer than
36 distinct coins have been bought, entry filters relax to smaller stakes
and a sleeve slot cycles quick 0.12 SOL round trips with its own take, stop
and time exits, so the 20 coin round trip guardrail is met by design. New
entries pause when equity drawdown from peak reaches 30 percent, well
inside the 50 percent guardrail.

## Run

The grader runs `node main.ts` and speaks agent-fun/replay/v2 over
stdin/stdout. Locally, the kit grade is:

    node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process

## License

MIT, see LICENSE.
