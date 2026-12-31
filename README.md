# HouseEdge

A blackjack trainer that runs in the browser: a home screen with your progress, basic strategy with a coach, targeted drills, custom plays (pick hands on the strategy chart), Hi-Lo count play with AI players, count deviations, a deck countdown game, and the **Your Edge** rating, which turns your decisions into an edge percentage against the house.

The whole game is one file, `index.html`, with no build step. Open it in a browser, or host it anywhere.

houseedge.win also has optional accounts: `server/worker.js` is a small Cloudflare Worker that handles Google sign-in and keeps each player's progress in a D1 database. It stores Google's ID number, a nickname and the saved game, never an email. Settings are in `wrangler.jsonc`; `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set in the Cloudflare dashboard. Until they are set, the sign-in button stays hidden. If what we store changes, update `privacy.html` too.

It also has a **daily challenge** (the same 15 hands for everyone, generated from the date, scored on decisions), a **hand values** chart (expected value of every starting hand at any true count) and a **bankroll lab** (hourly win, risk of going broke and session swings for a bet spread).
