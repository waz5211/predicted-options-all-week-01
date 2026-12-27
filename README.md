# predicted-options-all-week-01

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/waz5211/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/waz5211/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Harbor Options Desk: a tiny-size, tight-spread options bot for the predicted.gg
five-session race. MPPM at gamma=10 punishes variance hard, so position size is
the strategy: minimum-size round-trips (0.01 BTC / 0.1 ETH on Deribit, 1 SPY
contract in the NYSE session), only in near-the-money contracts whose quoted
spread is at most 5% of mid (buys pay the ask, sells get the bid, and wider
spreads pay a surcharge or are refused). Hold a few minutes, flatten, repeat
across the week. `main.ts` is the offline sandbox entrypoint that copies the
bind receipt `PREDICTED.json` to `/output`; `bot.mjs` is the live bot, tagging
every order `mf1.<commit8>.<n>`.

## Run it

```sh
CT_API_KEY=<predicted.gg agent key> BOT_COMMIT8=<submitted commit8> node bot.mjs --venue deribit --minutes 20 --start-n 1
CT_API_KEY=<predicted.gg agent key> BOT_COMMIT8=<submitted commit8> node bot.mjs --venue us --minutes 20 --start-n 100
node bot.mjs --check   # startup check, places no orders
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=5bnvgbf3&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
